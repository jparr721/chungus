import { existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { launch, locateRun } from "../src/application.ts";
import type { RunHandle } from "../src/run.ts";
import { createPiSession } from "../src/pi/session.ts";
import { cancelRun, inspectRun, readStatus } from "../src/storage/runs.ts";
import { inspectSweRebenchInventory, startNativeSmokeBenchmark, LCB_SMOKE } from "./native-benchmark.ts";
import type { NativeBenchmarkHandle } from "./native-benchmark.ts";
import type { BenchmarkProgress } from "../src/benchmark.ts";
import { readActiveBenchmarkUsage } from "../src/benchmark-telemetry.ts";
import type { LiveRunUsage } from "../src/benchmark-telemetry.ts";
import { clearBenchmarkView, renderBenchmarkFinal, renderBenchmarkView, showBenchmarkView } from "./benchmark-view.ts";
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
  reviewSweRebench?: typeof reviewSweRebenchDirectory } = {}): void {
  const beginBenchmark = dependencies.startBenchmark ?? startNativeSmokeBenchmark;
  let active: RunHandle | undefined;
  let recent: RunHandle | undefined;
  let activeBenchmark: NativeBenchmarkHandle | undefined;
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
        join(result.directory, "attempts", "initial", "candidate", result.mode.startsWith("pi-") ? "change.patch" : "solution.py")}`
        : `Chungus ${result.state}. Artifacts at ${result.directory}`;
      ctx.ui.notify(message, result.state === "completed" ? "info" : "warning");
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

  async function startBenchmark(raw: string, ctx: ExtensionCommandContext) {
    if (active || activeBenchmark || starting) { ctx.ui.notify("A Chungus run is already active", "warning"); return; }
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
          (result.blockers.length ? result.blockers.join("\n") + "\n" : "") +
          "Readiness review only: independent evaluator integration must be verified before live execution. No paid attempts started.", "warning");
      } catch (error) {
        const reason = inspected && (error as NodeJS.ErrnoException).code === "ENOENT"
          ? `Inspected ${inspected.tasks} real tasks (${inspected.offlineDeclared} declared offline-compatible, ${inspected.dateEligible[ctx.model.id] ?? "unknown"} date-eligible for this model) in ${inspected.revision}; reviewed issue provenance and official control receipts are still missing`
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
      ctx.ui.notify("Use /chungus benchmark swe-rebench for the July 2026 readiness review. LiveCodeBench smoke remains an explicit diagnostic only.", "info");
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
      if (active || activeBenchmark || starting) { ctx.ui.notify("A Chungus run is already active", "warning"); return; }
      if (!raw.trim()) {
        ctx.ui.notify("For SWE-rebench readiness review, run /chungus benchmark swe-rebench.\n" +
          "For a repository task, run /chungus --config FILE --live --allow-private-repo -- TASK.\n" +
          "For a reference task, run /chungus --mode gvs5h-v2 --live --task-file FILE.", "info");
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
        else { recentBenchmark = undefined; attach(handle, ctx); }
      } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : "Chungus failed to start", "error"); }
      finally { starting = false; }
    },
  });
  pi.registerCommand("chungus-benchmark", { description: "Review SWE-rebench readiness or run the explicit LiveCodeBench diagnostic", handler: startBenchmark });
  pi.registerCommand("chungus-status", { description: "Show Chungus progress", handler: (raw, ctx) => display(ctx, async () => {
    if (!raw.trim() && recentBenchmark) return recentBenchmark.progress
      ? (!activeBenchmark && recentBenchmark.progress.phase !== "finished" ? `${recentBenchmark.stage}\n` : "") +
        renderBenchmarkView(recentBenchmark.progress, recentBenchmark.live).lines.join("\n")
      : { stage: recentBenchmark.stage, directory: recentBenchmark.directory };
    const { id, output } = await resolveRun(raw, ctx);
    return readStatus(output, id);
  }) });
  pi.registerCommand("chungus-inspect", { description: "Show Chungus ledger and outcome", handler: (raw, ctx) => display(ctx, async () => {
    if (!raw.trim() && recentBenchmark) return recentBenchmark.progress?.phase === "finished"
      ? renderBenchmarkFinal(recentBenchmark.progress) : { stage: recentBenchmark.stage, directory: recentBenchmark.directory };
    const { id, output } = await resolveRun(raw, ctx);
    return inspectRun(output, id);
  }) });
  pi.registerCommand("chungus-cancel", { description: "Cancel a Chungus run", handler: (raw, ctx) => display(ctx, async () => {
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
    await Promise.all([handle?.result.catch(() => {}), benchmark?.result.catch(() => {})]);
  });
}
