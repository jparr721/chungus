import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { thinkingLevels } from "../src/config.ts";
import { launch, locateRun } from "../src/application.ts";
import type { RunHandle } from "../src/run.ts";
import { createPiSession } from "../src/pi/session.ts";
import { cancelRun, inspectRun, readStatus } from "../src/storage/runs.ts";
import { inspectSweRebenchInventory, startNativeSmokeBenchmark, startSweRebenchControls, startNativeHarborDiagnostic, startNativeHarborBenchmark, resumeNativeHarborBenchmark, HARBOR_BENCHMARK, HARBOR_DIAGNOSTIC, isVersionLabel, LCB_SMOKE } from "./native-benchmark.ts";
import type { NativeBenchmarkHandle, SweRebenchControlHandle, HarborDiagnosticHandle, HarborSystemControlOptions } from "./native-benchmark.ts";
import { candidateFilename } from "../src/benchmark.ts";
import type { BenchmarkProgress } from "../src/benchmark.ts";
import { readActiveBenchmarkUsage } from "../src/benchmark-telemetry.ts";
import type { LiveRunUsage } from "../src/benchmark-telemetry.ts";
import { clearBenchmarkView, renderBenchmarkFinal, renderBenchmarkView, showBenchmarkView } from "./benchmark-view.ts";
import { builderKey, modelParts } from "../src/system-control/paths.ts";
import { startMapCommand } from "./system-control.ts";
import { reviewSweRebenchDirectory } from "../research/round2/benchmark/swe-rebench-review.ts";

function wordsOf(input: string): string[] {
  const pattern = /(?:[^\s"'\\]+|\\.|"[^"]*"|'[^']*')+/g;
  if (input.replace(pattern, "").trim()) throw new Error("Unclosed quote or escape in command arguments");
  return (input.match(pattern) ?? []).map((word) =>
    word.replace(/"([^"]*)"|'([^']*)'|\\(.)/g, (_token, double?: string, single?: string, escaped?: string) =>
      double ?? single ?? escaped ?? ""));
}

function argumentsOf(input: string): { args: string[]; task?: string } {
  const text = input.trim();
  if (!text.startsWith("--")) return { args: [], ...(text ? { task: text } : {}) };
  const separator = text.indexOf(" -- ");
  const flags = separator < 0 ? text : text.slice(0, separator);
  return { args: wordsOf(flags), ...(separator < 0 ? {} : { task: text.slice(separator + 4) }) };
}

export default function chungus(pi: ExtensionAPI, dependencies: { startBenchmark?: typeof startNativeSmokeBenchmark;
  inspectSweRebench?: typeof inspectSweRebenchInventory;
  startControls?: typeof startSweRebenchControls;
  startDiagnostic?: typeof startNativeHarborDiagnostic;
  startBenchmarkFull?: typeof startNativeHarborBenchmark;
  startBenchmarkResume?: typeof resumeNativeHarborBenchmark;
  reviewSweRebench?: typeof reviewSweRebenchDirectory } = {}): void {
  const beginBenchmark = dependencies.startBenchmark ?? startNativeSmokeBenchmark;
  let active: RunHandle | undefined;
  let recent: RunHandle | undefined;
  let activeBenchmark: NativeBenchmarkHandle | undefined;
  let activeControls: SweRebenchControlHandle | undefined;
  let activeDiagnostic: HarborDiagnosticHandle | undefined;
  let recentDiagnostic: { directory: string; stage: string; report?: string } | undefined;
  let recentControls: { directory: string; stage: string } | undefined;
  let recentBenchmark: { directory: string; stage: string; startedAt: number; progressAt?: number;
    progress?: BenchmarkProgress; live?: LiveRunUsage | null } | undefined;
  let starting = false;
  let shutdown = false;

  function attach(handle: RunHandle, ctx: ExtensionCommandContext) {
    active = handle;
    recent = handle;
    ctx.ui.setStatus("chungus", `Chungus ${handle.id.slice(0, 8)} running`);
    ctx.ui.notify(`Started Chungus ${handle.id}`, "info");
    void handle.result.then((result) => {
      if (shutdown) return;
      pi.appendEntry("chungus-result", { id: result.id, mode: result.mode, state: result.state, artifacts: result.directory });
      const summary = result.summary && typeof result.summary === "object" ? result.summary as Record<string, unknown> : {};
      const checkpoint = result.state === "budget_exhausted" && typeof summary.candidateSha256 === "string";
      const message = checkpoint ? `Chungus exhausted its budget. Frozen candidate at ${
        join(result.directory, "attempts", "initial", "candidate", candidateFilename(result.mode))}`
        : `Chungus ${result.state}. Artifacts at ${result.directory}`;
      const artifact = summary.mapPath ?? summary.reportPath;
      ctx.ui.notify(result.state === "completed" && typeof artifact === "string" ? `System Control finished. Artifact: ${artifact}` : message,
        result.state === "completed" ? "info" : "warning");
    }, (error: unknown) => {
      if (!shutdown) ctx.ui.notify(error instanceof Error ? error.message : "Chungus failed", "error");
    }).finally(() => {
      if (active === handle) active = undefined;
      if (!shutdown) ctx.ui.setStatus("chungus", undefined);
    }).catch(() => {});
  }

  async function resolveRun(raw: string, ctx: ExtensionCommandContext) {
    const { values, positionals } = parseArgs({ args: wordsOf(raw), options: { output: { type: "string" } }, allowPositionals: true });
    if (positionals.length > 1 || (values.output !== undefined && (!positionals[0] || !values.output))) {
      throw new Error("Use RUN_ID [--output DIR]");
    }
    const id = positionals[0] ?? recent?.id;
    if (!id) throw new Error("No recent Chungus run");
    if (values.output === undefined && id === recent?.id) return { id, output: recent.output };
    return { id, output: await locateRun(ctx.cwd, id, values.output) };
  }

  async function display(ctx: ExtensionCommandContext, work: () => Promise<unknown>) {
    try { const result = await work(); ctx.ui.notify(typeof result === "string" ? result : JSON.stringify(result), "info"); }
    catch (error) { ctx.ui.notify(error instanceof Error ? error.message : "Chungus failed", "error"); }
  }

  /** Every SWE-rebench comparison is pinned to GPT-6 Luna at medium thinking. */
  function lunaSelected(ctx: ExtensionCommandContext, run: string, subject: string): boolean {
    if (!ctx.hasUI || !ctx.model) { ctx.ui.notify(`Start ${run} from interactive Pi with a selected model.`, "warning"); return false; }
    const thinking = ctx.thinkingLevel ?? pi.getThinkingLevel();
    if (ctx.model.provider !== HARBOR_DIAGNOSTIC.provider || ctx.model.id !== HARBOR_DIAGNOSTIC.model || thinking !== HARBOR_DIAGNOSTIC.thinking) {
      ctx.ui.notify(`${subject} uses openai/gpt-6-luna at medium thinking. Select that model and effort first.`, "warning");
      return false;
    }
    return true;
  }

  /** Blocks other starts while `work` launches a run; a launch failure is reported once, not as a run. */
  async function launching(ctx: ExtensionCommandContext, failure: string, work: () => Promise<void>) {
    starting = true;
    try { await work(); }
    catch (error) {
      if (!shutdown) {
        clearBenchmarkView(ctx.ui);
        ctx.ui.notify(error instanceof Error ? error.message : failure, "error");
      }
    }
    finally { starting = false; }
  }

  /** Shows a Harbor run's progress in Pi, records how it ended, and makes it cancellable. */
  async function trackHarborRun(ctx: ExtensionCommandContext, view: { stage: string; status: string; hint: string; kind: string;
    finished: (report: string) => string; failed: string }, start: (onStage: (line: string) => void) => Promise<HarborDiagnosticHandle>) {
    clearBenchmarkView(ctx.ui);
    recent = undefined; recentBenchmark = undefined; recentControls = undefined;
    const state: NonNullable<typeof recentDiagnostic> = { directory: "", stage: view.stage };
    recentDiagnostic = state;
    const refresh = () => {
      if (shutdown || recentDiagnostic !== state) return;
      ctx.ui.setStatus("chungus-benchmark", view.status);
      ctx.ui.setWidget("chungus-benchmark", [state.stage, view.hint]);
    };
    refresh();
    const handle = await start(line => { state.stage = line; refresh(); });
    activeDiagnostic = handle;
    state.directory = handle.directory;
    void handle.result.then(({ report }) => {
      state.stage = "Finished"; state.report = report;
      if (!shutdown) {
        pi.appendEntry("chungus-benchmark-result", { output: handle.directory, report, kind: view.kind });
        ctx.ui.notify(view.finished(report), "info");
      }
    }, error => {
      state.stage = error instanceof Error ? error.message : view.failed;
      if (!shutdown) ctx.ui.notify(`${state.stage}\nArtifacts: ${handle.directory}`, "warning");
    }).finally(() => {
      if (activeDiagnostic === handle) activeDiagnostic = undefined;
      if (!shutdown) clearBenchmarkView(ctx.ui);
    }).catch(() => {});
  }

  function defaultVersion() { return "chungus-" + new Date().toISOString().replace(/[:.]/g, "-"); }

  /** Every reviewed task × standalone Pi and every Chungus configuration × attempts. */
  async function startFullBenchmark(args: string, ctx: ExtensionCommandContext) {
    if (!lunaSelected(ctx, "the full benchmark", "The benchmark")) return;
    const usage = `Use /chungus benchmark swe-rebench full [--attempts N] [--parallel N] [--version LABEL] [--map-builder provider/model|none [--handoff-tokens N] [--all-conditions]] (defaults: ${HARBOR_BENCHMARK.attempts} attempts, ${HARBOR_BENCHMARK.parallel} at a time)`;
    await launching(ctx, "Harbor benchmark failed to start", async () => {
      let values: { attempts?: string; parallel?: string; version?: string; "map-builder"?: string; "map-variant"?: string;
        "map-maintainer"?: string; "map-maintainer-thinking"?: string;
        "handoff-tokens"?: string; "all-conditions"?: boolean };
      try {
        ({ values } = parseArgs({ args: wordsOf(args),
          options: { attempts: { type: "string" }, parallel: { type: "string" }, version: { type: "string" },
            "map-builder": { type: "string" }, "map-variant": { type: "string" }, "map-maintainer": { type: "string" },
            "map-maintainer-thinking": { type: "string" },
            "handoff-tokens": { type: "string" }, "all-conditions": { type: "boolean" } }, strict: true }));
      } catch { ctx.ui.notify(usage, "warning"); return; }
      const attempts = values.attempts === undefined ? HARBOR_BENCHMARK.attempts : Number(values.attempts);
      const parallel = values.parallel === undefined ? HARBOR_BENCHMARK.parallel : Number(values.parallel);
      const version = values.version ?? defaultVersion();
      if (!Number.isSafeInteger(attempts) || attempts < 1 || !Number.isSafeInteger(parallel) || parallel < 1 || !isVersionLabel(version)) {
        ctx.ui.notify(usage, "warning"); return;
      }
      const builder = values["map-builder"], variant = values["map-variant"], maintainer = values["map-maintainer"];
      const effort = values["map-maintainer-thinking"];
      const handoff = values["handoff-tokens"], allConditions = values["all-conditions"];
      if (!builder && [variant, maintainer, effort, handoff, allConditions].some(value => value !== undefined))
        throw new Error("Map options require --map-builder");
      const handoffTokens = handoff === undefined ? undefined : Number(handoff);
      if (handoff !== undefined && (!/^\d+$/.test(handoff) || !Number.isSafeInteger(handoffTokens)))
        throw new Error("Use a nonnegative integer for --handoff-tokens");
      if (variant !== undefined && variant !== "plain" && variant !== "criticality")
        throw new Error("Use --map-variant plain or criticality");
      const thinkingLevel = thinkingLevels.find(level => level === effort);
      if (effort !== undefined && (!maintainer || !thinkingLevel))
        throw new Error("Use a supported thinking level with --map-maintainer");
      let systemControl: HarborSystemControlOptions | undefined;
      if (builder !== undefined) {
        builderKey(builder);
        const maintain = maintainer === undefined ? undefined : modelParts(maintainer);
        if (maintain && maintain[0] !== "openai") throw new Error("Harbor map maintenance uses an OpenAI model");
        systemControl = { builder, ...(variant === undefined ? {} : { variant }),
          ...(maintain === undefined ? {} : { maintain: { provider: maintain[0], id: maintain[1], ...(thinkingLevel ? { thinkingLevel } : {}) } }),
          ...(handoffTokens === undefined ? {} : { handoffTokens }), ...(allConditions ? { allConditions } : {}) };
      }
      // Both keys come from Pi's own logins (/login and /login typesafe); they reach only the paid phase.
      const apiKey = await ctx.modelRegistry.getApiKeyForProvider(HARBOR_DIAGNOSTIC.provider);
      const decisionKey = await ctx.modelRegistry.getApiKeyForProvider("typesafe");
      if (!apiKey?.trim() || !decisionKey?.trim()) {
        ctx.ui.notify("Log in to OpenAI (/login) and TypeSafe (/login typesafe) in Pi first. Nothing started.", "warning"); return;
      }
      await trackHarborRun(ctx, { stage: "Preparing the full benchmark (no model calls)", status: `Chungus · SWE-rebench benchmark ${version}`,
        hint: "Every configuration vs standalone Pi · use /chungus-cancel to stop.", kind: "swe-rebench-benchmark",
        finished: report => `Benchmark finished. Report: ${report}`, failed: "Harbor benchmark failed" },
      async onStage => (dependencies.startBenchmarkFull ?? startNativeHarborBenchmark)({ version, attempts, parallel, apiKey, decisionKey, onStage,
        ...(systemControl ? { systemControl } : {}),
        confirm: async plan => !shutdown && await ctx.ui.confirm("Run the full SWE-rebench benchmark?",
          `Model: openai/gpt-6-luna · medium · decision model typesafe/jev-latest\nVersion: ${version}\n` +
          (systemControl ? `In-trial map builder: ${systemControl.builder} · ${systemControl.variant ?? "plain"} variant. Up to ${plan.mapBuilds} repository maps.\n` : "") +
          `${plan.tasks} reviewed tasks × ${plan.conditions} configurations × ` +
          `${plan.attempts} attempts = ${plan.trials} trials, ${parallel} at a time.\n` +
          "The official no-model controls run first; tasks that fail them are left out, so the paid count can only be lower. " +
          "There is no turn, time or dollar limit; each trial runs until it finishes. Proceed only with provider spending approval.") }));
    });
  }

  async function resumeFullBenchmark(args: string, ctx: ExtensionCommandContext, retryErrors = false) {
    if (!lunaSelected(ctx, "the benchmark", "The benchmark")) return;
    await launching(ctx, "Harbor benchmark failed to resume", async () => {
      const { values, positionals } = parseArgs({ args: wordsOf(args), options: { parallel: { type: "string" } },
        strict: true, allowPositionals: true });
      const parallel = values.parallel === undefined ? undefined : Number(values.parallel);
      if (positionals.length > 1 || (parallel !== undefined && (!Number.isSafeInteger(parallel) || parallel < 1)))
        throw new Error(`Use /chungus benchmark swe-rebench ${retryErrors ? "retry-errors" : "resume"} [DIR] [--parallel N]`);
      const directory = positionals[0] === undefined ? undefined : resolve(ctx.cwd, positionals[0]);
      const apiKey = await ctx.modelRegistry.getApiKeyForProvider(HARBOR_DIAGNOSTIC.provider);
      const decisionKey = await ctx.modelRegistry.getApiKeyForProvider("typesafe");
      await trackHarborRun(ctx, { stage: "Checking the benchmark for resumption (no model calls)",
        status: "Chungus · SWE-rebench benchmark", hint: "Use /chungus-cancel to stop.", kind: "swe-rebench-benchmark",
        finished: report => `Benchmark finished. Report: ${report}`, failed: "Harbor benchmark failed" },
      onStage => (dependencies.startBenchmarkResume ?? resumeNativeHarborBenchmark)({ directory, parallel, apiKey, decisionKey, onStage, retryErrors,
        confirm: async plan => !shutdown && (retryErrors || plan.selectionSha256
          ? await ctx.ui.confirm("Retry confirmed Chungus errors?", `${plan.remaining} confirmed failed attempts will run with the repaired implementation, up to ${plan.parallel} at a time. Original grades are preserved.`)
          : await ctx.ui.confirm("Resume the SWE-rebench benchmark?",
            `Version: ${plan.version}\n${plan.controlsPending ? "Finish the no-model controls, then run up to " : ""}${plan.remaining} remaining trials, ${plan.parallel} at a time. Proceed only with provider spending approval.`)) }));
    });
  }

  /** One reviewed task: standalone Pi versus plain Chungus. */
  async function startPairedDiagnostic(args: string, ctx: ExtensionCommandContext) {
    if (!lunaSelected(ctx, "the paired diagnostic", "The reviewed diagnostic")) return;
    await launching(ctx, "Harbor diagnostic failed to start", async () => {
      const { values } = parseArgs({ args: wordsOf(args), options: { version: { type: "string" }, calls: { type: "string" } }, strict: true });
      const version = values.version ?? defaultVersion();
      const calls = values.calls === undefined ? HARBOR_DIAGNOSTIC.calls : Number(values.calls);
      if (!isVersionLabel(version) || (calls !== undefined && (!Number.isSafeInteger(calls) || calls < 1)))
        throw new Error("Use an optional --version LABEL and --calls positive integer");
      if (!await ctx.ui.confirm("Run the first paired SWE-rebench diagnostic?",
        `Model: openai/gpt-6-luna · medium\nVersion: ${version}\n` +
        `One reviewed task: standalone Pi versus Chungus, ${calls === undefined ? "no model-turn limit" : `${calls} model turns per condition`}. ` +
        "The official no-model controls run first; no paid inference unless they pass. " +
        "There is no time or dollar limit; each arm runs until it finishes. Proceed only with provider spending approval.") || shutdown) return;
      await trackHarborRun(ctx, { stage: "Preparing native Harbor benchmark", status: "Chungus · SWE-rebench diagnostic",
        hint: "Standalone Pi vs Chungus · use /chungus-cancel to stop.", kind: "swe-rebench-diagnostic",
        finished: report => `Paired benchmark finished. Version report: ${report}`, failed: "Harbor diagnostic failed" },
      async onStage => {
        // Use the OpenAI key from Pi's own login, the same credential the selected model uses.
        const apiKey = await ctx.modelRegistry.getApiKeyForProvider(HARBOR_DIAGNOSTIC.provider);
        return (dependencies.startDiagnostic ?? startNativeHarborDiagnostic)({ version, calls, apiKey, onStage });
      });
    });
  }

  async function startBenchmark(raw: string, ctx: ExtensionCommandContext) {
    if (active || activeBenchmark || activeControls || activeDiagnostic || starting) { ctx.ui.notify("A Chungus run is already active", "warning"); return; }
    if (/^swe-rebench full(?:\s|$)/.test(raw.trim())) return startFullBenchmark(raw.trim().slice("swe-rebench full".length), ctx);
    if (/^swe-rebench resume(?:\s|$)/.test(raw.trim())) return resumeFullBenchmark(raw.trim().slice("swe-rebench resume".length), ctx);
    if (/^swe-rebench retry-errors(?:\s|$)/.test(raw.trim())) return resumeFullBenchmark(raw.trim().slice("swe-rebench retry-errors".length), ctx, true);
    if (/^swe-rebench run(?:\s|$)/.test(raw.trim())) return startPairedDiagnostic(raw.trim().slice("swe-rebench run".length), ctx);
    if (raw.trim() === "swe-rebench controls") {
      if (!ctx.hasUI) { ctx.ui.notify("Start Harbor controls from interactive Pi.", "warning"); return; }
      starting = true;
      try {
        if (!await ctx.ui.confirm("Validate the official SWE-rebench graders?",
          "24 reviewed ordinary engineering tasks × two official Harbor controls (untouched base and reference solution). " +
          "No paid model calls. Docker may pull the pinned task images; execution is network-disabled. " +
          "The downloaded release is unchanged. These controls are not model benchmark results.") || shutdown) return;
        clearBenchmarkView(ctx.ui);
        recent = undefined; recentBenchmark = undefined; recentDiagnostic = undefined;
        const state = { directory: "", stage: "Preparing network-disabled Harbor controls (no inference)" };
        recentControls = state;
        function refresh() {
          if (shutdown) return;
          ctx.ui.setStatus("chungus-benchmark", "Chungus · Harbor controls");
          ctx.ui.setWidget("chungus-benchmark", [state.stage, "No inference. Use /chungus-cancel to stop."]);
        }
        refresh();
        const handle = (dependencies.startControls ?? startSweRebenchControls)({ onStage(line) { state.stage = line; refresh(); } });
        state.directory = handle.directory;
        activeControls = handle;
        void handle.result.then(({ audit, cancelled, interrupted }) => {
          state.stage = `${audit.validTasks}/${audit.controlTasks} tasks passed both controls; ${audit.receipts}/48 native receipts. ` +
            (interrupted ? "Partial control run; " : "") + "No inference started.";
          if (!shutdown) ctx.ui.notify(`${state.stage}\nAudit: ${join(handle.directory, "control-audit.json")}`, cancelled || interrupted ? "warning" : "info");
        }, error => {
          state.stage = error instanceof Error ? error.message : "Harbor controls failed";
          if (!shutdown) ctx.ui.notify(`${state.stage}\nArtifacts: ${handle.directory}`, "warning");
        }).finally(() => {
          if (activeControls === handle) activeControls = undefined;
          if (!shutdown) clearBenchmarkView(ctx.ui);
        }).catch(() => {});
      } catch (error) { if (!shutdown) ctx.ui.notify(error instanceof Error ? error.message : "Harbor controls failed", "error"); }
      finally { starting = false; }
      return;
    }
    if (raw.trim() === "swe-rebench") {
      if (!ctx.hasUI || !ctx.model) { ctx.ui.notify("Select the study model in Pi first.", "warning"); return; }
      starting = true;
      const dataRoot = join(homedir(), ".cache", "chungus", "benchmarks");
      const directory = join(dataRoot, "swe-rebench-july-2026", "reviewed");
      let inspected: Awaited<ReturnType<typeof inspectSweRebenchInventory>> | undefined;
      try {
        inspected = await (dependencies.inspectSweRebench ?? inspectSweRebenchInventory)(join(dataRoot, "swe-rebench-07-2026"));
        if (shutdown) return;
        const result = await (dependencies.reviewSweRebench ?? reviewSweRebenchDirectory)(directory, {
          provider: ctx.model.provider, id: ctx.model.id, thinkingLevel: ctx.thinkingLevel ?? pi.getThinkingLevel(),
        }, inspected.bytes);
        ctx.ui.notify(`SWE-rebench ${inspected.revision}: ${result.eligible.length}/${result.publishedTasks} eligible, ${result.attempts} planned attempts, nominal ${result.nominalUsd.toFixed(2)}.\n` +
          `${inspected.workspace.metadataCompatible}/${inspected.workspace.controlCandidates} control tasks pass workspace metadata checks.\n` +
          (result.blockers.length ? result.blockers.join("\n") + "\n" : "") +
          "Readiness review only: independent evaluator integration must be verified before live execution. No paid attempts started.", "warning");
      } catch (error) {
        const reason = inspected && (error as NodeJS.ErrnoException).code === "ENOENT"
          ? `Inspected ${inspected.tasks} real tasks (${inspected.offlineDeclared} declared offline-compatible, ${inspected.dateEligible[`${ctx.model.provider}/${ctx.model.id}`] ?? "unknown"} date-eligible for this model) in ${inspected.revision}; ${inspected.workspace.metadataCompatible}/${inspected.workspace.controlCandidates} control tasks pass workspace metadata checks (${inspected.workspace.compatibleRepositories} distinct repositories). A bound cohort review and official control receipts are still missing`
          : error instanceof Error ? error.message : "Review failed";
        ctx.ui.notify(`SWE-rebench blocked: ${reason}. No paid attempts started.`, "warning");
      } finally { starting = false; }
      return;
    }
    if (raw.trim() === "livecodebench") {
      ctx.ui.notify("Real LiveCodeBench study unavailable: the pinned public v6 release ends in April 2025 and the bundled diagnostic uses only sampled hidden tests. No paid attempts started. A reviewed full-test, post-cutoff cohort is required for the primary evaluation.", "warning");
      return;
    }
    if (raw.trim() !== "livecodebench smoke") {
      ctx.ui.notify("Use /chungus benchmark swe-rebench full for the full benchmark, swe-rebench resume to continue a cancelled benchmark, swe-rebench run for the one-task paired diagnostic, swe-rebench controls for no-model controls, or swe-rebench for readiness. LiveCodeBench smoke is diagnostic only.", "info");
      return;
    }
    if (!ctx.hasUI || !ctx.model) { ctx.ui.notify("Select a model in interactive Pi before starting the benchmark.", "warning"); return; }
    const host = createPiSession(ctx.modelRegistry, ctx.model, ctx.thinkingLevel ?? pi.getThinkingLevel());
    starting = true;
    try {
      const approved = await ctx.ui.confirm("Run LiveCodeBench smoke benchmark?",
        `Model: ${host.model.provider}/${host.model.id} · reasoning: ${host.thinkingLevel}\n` +
        `${LCB_SMOKE.tasks} reviewed algorithm problems × ${LCB_SMOKE.conditions} configurations = ${LCB_SMOKE.attempts} attempts. ` +
        `All use the same selected model and reasoning level.\n` +
        `Nominal inference ceiling: $${LCB_SMOKE.nominalUsd.toFixed(2)} ($${LCB_SMOKE.maxCostUsd.toFixed(2)} per attempt). ` +
        `Limits are based on settled inference; the final in-flight request can exceed a ceiling.\n` +
        "First-time setup downloads the pinned dataset shard (~134 MB), pulls a Python Docker image, and validates the independent grader. " +
        "No model calls until the preflight passes. This smoke run samples hidden tests; it is not a full LiveCodeBench score.");
      if (!approved || shutdown) return;
      clearBenchmarkView(ctx.ui);
      const state: NonNullable<typeof recentBenchmark> = { directory: "", stage: "Preparing the pinned LiveCodeBench smoke cohort", startedAt: performance.now() };
      recentBenchmark = state;
      recentControls = undefined;
      recentDiagnostic = undefined;
      recent = undefined;
      let pollBusy = false;
      const refresh = () => {
        if (shutdown || recentBenchmark !== state) return;
        if (state.progress) {
          const progress = state.progress.phase === "finished" ? state.progress : { ...state.progress,
            elapsedMs: state.progress.elapsedMs + Math.max(0, performance.now() - (state.progressAt ?? performance.now())) };
          showBenchmarkView(ctx.ui, progress, state.live);
        }
        else {
          ctx.ui.setStatus("chungus-benchmark", "Chungus benchmark · preparing");
          ctx.ui.setWidget("chungus-benchmark", [`LiveCodeBench smoke · preparation (no inference) · ${Math.floor((performance.now() - state.startedAt) / 1000)}s`, state.stage,
            "Use /chungus-cancel to stop."]);
        }
      };
      const handle = beginBenchmark(host, {
        onStage(line) { state.stage = line; refresh(); },
        onProgress(progress) {
          if (progress.active?.runDirectory !== state.progress?.active?.runDirectory || progress.active?.id !== state.progress?.active?.id) state.live = null;
          state.progress = progress;
          state.progressAt = performance.now();
          refresh();
        },
      });
      state.directory = handle.directory;
      activeBenchmark = handle;
      refresh();
      const poll = setInterval(() => {
        if (shutdown || activeBenchmark !== handle || pollBusy) return;
        const directory = state.progress?.active?.runDirectory;
        if (!directory) { refresh(); return; }
        pollBusy = true;
        void readActiveBenchmarkUsage(directory).then(live => {
          if (activeBenchmark === handle && state.progress?.active?.runDirectory === directory) { state.live = live; refresh(); }
        }).catch(() => {}).finally(() => { pollBusy = false; });
      }, 1000).unref();
      void handle.result.then(result => {
        if (shutdown) return;
        state.stage = result.cancelled ? "Cancelled; retained partial results" : "Finished";
        pi.appendEntry("chungus-benchmark-result", { output: result.output, report: join(result.output, "report.json"),
          cancelled: result.cancelled, conditions: result.report.conditions, kind: "livecodebench-smoke" });
        if (state.progress) ctx.ui.notify(renderBenchmarkFinal(state.progress), result.cancelled ? "warning" : "info");
        else ctx.ui.notify(`${state.stage}. Report: ${join(result.output, "report.json")}`, result.cancelled ? "warning" : "info");
      }, (error: unknown) => {
        const cancelled = error instanceof Error && error.name === "AbortError";
        state.stage = cancelled ? "Benchmark cancelled before a complete report was available" : error instanceof Error ? error.message : "Benchmark failed";
        if (!shutdown) ctx.ui.notify(`${state.stage}\nArtifacts: ${state.directory}`, cancelled ? "warning" : "error");
      }).finally(() => {
        clearInterval(poll);
        if (activeBenchmark === handle) activeBenchmark = undefined;
        if (!shutdown) clearBenchmarkView(ctx.ui);
      }).catch(() => {});
    } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : "Chungus benchmark failed to start", "error"); }
    finally { starting = false; }
  }

  pi.registerCommand("chungus", {
    description: "Start a Chungus task or benchmark review",
    async handler(raw, ctx) {
      const text = raw.trim();
      if (/^benchmark(?:\s|$)/.test(text)) return startBenchmark(text.slice("benchmark".length), ctx);
      if (active || activeBenchmark || activeControls || activeDiagnostic || starting) { ctx.ui.notify("A Chungus run is already active", "warning"); return; }
      if (/^map(?:\s|$)/.test(text)) {
        await launching(ctx, "System Control failed to start", async () => {
          const handle = await startMapCommand(wordsOf(text.slice("map".length)), ctx);
          if (!handle) return;
          if (shutdown) handle.cancel();
          else {
            recentBenchmark = undefined; recentControls = undefined; recentDiagnostic = undefined;
            attach(handle, ctx);
          }
        });
        return;
      }
      if (!raw.trim()) {
        ctx.ui.notify("For the full SWE-rebench benchmark, run /chungus benchmark swe-rebench full.\n" +
          "To continue a cancelled benchmark, run /chungus benchmark swe-rebench resume [DIR].\n" +
          "To retry confirmed Chungus errors, run /chungus benchmark swe-rebench retry-errors [DIR].\n" +
          "For the one-task paired diagnostic, run /chungus benchmark swe-rebench run.\n" +
          "For the readiness review, run /chungus benchmark swe-rebench.\n" +
          "For a repository task, run /chungus TASK, or /chungus --mode MODE --config FILE -- TASK.\n" +
          "Without a settings file (--config, $CHUNGUS_CONFIG or .chungus.json) Chungus may edit any file and runs no checks.\n" +
          "For a reference task, run /chungus --mode gvs5h-v2 --task-file FILE.", "info");
        return;
      }
      const projectConfig = join(ctx.cwd, ".chungus.json");
      starting = true;
      try {
        const { args, task } = argumentsOf(raw);
        const handle = await launch(args, { cwd: ctx.cwd, task, defaultMode: "pi-gvs5h",
          defaultConfig: process.env.CHUNGUS_CONFIG ?? (existsSync(projectConfig) ? projectConfig : undefined),
          pi: ctx.model ? createPiSession(ctx.modelRegistry, ctx.model, ctx.thinkingLevel ?? pi.getThinkingLevel()) : undefined });
        if (shutdown) handle.cancel();
        else { recentBenchmark = undefined; recentControls = undefined; recentDiagnostic = undefined; attach(handle, ctx); }
      } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : "Chungus failed to start", "error"); }
      finally { starting = false; }
    },
  });
  pi.registerCommand("chungus-benchmark", { description: "Run a reviewed benchmark diagnostic or inspect readiness", handler: startBenchmark });
  pi.registerCommand("chungus-status", { description: "Show Chungus progress", handler: (raw, ctx) => display(ctx, async () => {
    if (!raw.trim() && recentDiagnostic) return recentDiagnostic;
    if (!raw.trim() && recentControls) return recentControls;
    if (!raw.trim() && recentBenchmark) return recentBenchmark.progress
      ? (!activeBenchmark && recentBenchmark.progress.phase !== "finished" ? `${recentBenchmark.stage}\n` : "") +
        renderBenchmarkView(recentBenchmark.progress, recentBenchmark.live).lines.join("\n")
      : { stage: recentBenchmark.stage, directory: recentBenchmark.directory };
    const { id, output } = await resolveRun(raw, ctx);
    return readStatus(output, id);
  }) });
  pi.registerCommand("chungus-inspect", { description: "Show Chungus ledger and outcome", handler: (raw, ctx) => display(ctx, async () => {
    if (!raw.trim() && recentDiagnostic) return recentDiagnostic;
    if (!raw.trim() && recentControls) return recentControls;
    if (!raw.trim() && recentBenchmark) return recentBenchmark.progress?.phase === "finished"
      ? renderBenchmarkFinal(recentBenchmark.progress) : { stage: recentBenchmark.stage, directory: recentBenchmark.directory };
    const { id, output } = await resolveRun(raw, ctx);
    return inspectRun(output, id);
  }) });
  pi.registerCommand("chungus-cancel", { description: "Cancel a Chungus run", handler: (raw, ctx) => display(ctx, async () => {
    if (!raw.trim() && activeDiagnostic) { activeDiagnostic.cancel(); return "Cancelling the Harbor diagnostic; settled receipts will be retained."; }
    if (!raw.trim() && activeControls) { activeControls.cancel(); return "Cancelling Harbor controls; settled receipts will be retained."; }
    if (!raw.trim() && activeBenchmark) { activeBenchmark.cancel(); return "Cancelling the active benchmark; settled results will be retained."; }
    const { id, output } = await resolveRun(raw, ctx);
    if (active?.id === id && active.output === output) active.cancel();
    return cancelRun(output, id);
  }) });
  pi.on("session_shutdown", async () => {
    shutdown = true;
    const handle = active;
    handle?.cancel();
    const benchmark = activeBenchmark;
    benchmark?.cancel();
    const controls = activeControls;
    controls?.cancel();
    const diagnostic = activeDiagnostic;
    diagnostic?.cancel();
    await Promise.all([handle?.result.catch(() => {}), benchmark?.result.catch(() => {}), controls?.result.catch(() => {}), diagnostic?.result.catch(() => {})]);
  });
}
