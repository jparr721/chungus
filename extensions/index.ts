import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { locateRun, startChungus } from "../src/application.ts";
import type { RunHandle } from "../src/run.ts";
import { createPiSession } from "../src/pi/session.ts";
import { cancelRun, inspectRun, readStatus } from "../src/storage/runs.ts";
import { BENCHMARK_SETTINGS_FILE, benchmarkSettingsFile, decisionModelsOf, describeHarborBenchmark, frozenKeys, isVersionLabel,
  resolveHarborSelection, resumeNativeHarborBenchmark, reviewHarborBenchmark, startNativeHarborBenchmark } from "./native-benchmark.ts";
import type { BenchmarkReview, HarborBenchmarkHandle } from "./native-benchmark.ts";

function wordsOf(input: string): string[] {
  const pattern = /(?:[^\s"'\\]+|\\.|"[^"]*"|'[^']*')+/g;
  if (input.replace(pattern, "").trim()) throw new Error("Unclosed quote or escape in command arguments");
  return (input.match(pattern) ?? []).map((word) =>
    word.replace(/"([^"]*)"|'([^']*)'|\\(.)/g, (_token, double?: string, single?: string, escaped?: string) =>
      double ?? single ?? escaped ?? ""));
}

/** One block: the release and its task count, the tasks published after the model's training cutoff (or why none was
 * checked) and those without a known publication date, and a prepared run's controls. */
function reviewNotice(review: BenchmarkReview): string {
  const after = review.cutoff === null ? ""
    : `; ${review.afterCutoff}/${review.tasks} published after ${review.model}'s cutoff ${review.cutoff}`;
  const unknown = review.dateUnknown.length ? `; ${review.dateUnknown.length} without a known publication date` : "";
  return [`${review.benchmark} ${review.revision}: ${review.tasks} tasks${after}${unknown}`, ...review.notes,
    ...(review.controls ? [`controls: ${review.controls.eligible}/${review.controls.tasks} pass`] : []),
    "No model calls were made."].join("\n");
}

function argumentsOf(input: string): { args: string[]; task?: string } {
  const text = input.trim();
  if (!text.startsWith("--")) return { args: [], ...(text ? { task: text } : {}) };
  const separator = text.indexOf(" -- ");
  const flags = separator < 0 ? text : text.slice(0, separator);
  return { args: wordsOf(flags), ...(separator < 0 ? {} : { task: text.slice(separator + 4) }) };
}

export default function chungus(pi: ExtensionAPI, dependencies: {
  startBenchmarkFull?: typeof startNativeHarborBenchmark;
  startBenchmarkResume?: typeof resumeNativeHarborBenchmark;
  describeBenchmark?: typeof describeHarborBenchmark;
  reviewBenchmark?: typeof reviewHarborBenchmark } = {}): void {
  const describeBenchmark = dependencies.describeBenchmark ?? describeHarborBenchmark;
  let active: RunHandle | undefined;
  let recent: RunHandle | undefined;
  let activeBenchmark: HarborBenchmarkHandle | undefined;
  let recentBenchmark: { directory: string; stage: string; report?: string } | undefined;
  let starting = false;
  let shutdown = false;

  function clearBenchmarkView(ui: ExtensionCommandContext["ui"]) {
    ui.setStatus("chungus-benchmark", undefined);
    ui.setWidget("chungus-benchmark", undefined);
  }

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
      const message = checkpoint ? `Chungus exhausted its budget. Frozen candidate in ${join(result.directory, "attempts", "initial", "candidate")}`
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

  /** The benchmark runs the model and thinking level selected in Pi, for standalone Pi and every Chungus setup. */
  function selectedModel(ctx: ExtensionCommandContext) {
    if (!ctx.hasUI || !ctx.model) { ctx.ui.notify("Start the benchmark from interactive Pi with a selected model.", "warning"); return; }
    return { model: ctx.model, thinking: ctx.thinkingLevel ?? pi.getThinkingLevel() };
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
    finished: (report: string) => string; failed: string }, start: (onStage: (line: string) => void) => Promise<HarborBenchmarkHandle>) {
    clearBenchmarkView(ctx.ui);
    recent = undefined;
    const state: NonNullable<typeof recentBenchmark> = { directory: "", stage: view.stage };
    recentBenchmark = state;
    const refresh = () => {
      if (shutdown || recentBenchmark !== state) return;
      ctx.ui.setStatus("chungus-benchmark", view.status);
      ctx.ui.setWidget("chungus-benchmark", [state.stage, view.hint]);
    };
    refresh();
    const handle = await start(line => { state.stage = line; refresh(); });
    activeBenchmark = handle;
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
      if (activeBenchmark === handle) activeBenchmark = undefined;
      if (!shutdown) clearBenchmarkView(ctx.ui);
    }).catch(() => {});
  }

  function defaultVersion() { return "chungus-" + new Date().toISOString().replace(/[:.]/g, "-"); }

  /** Every task × every setup in the benchmark settings × attempts, all with the model selected in Pi. With
   * `controlsOnly`, the run is prepared and only its no-model controls run; resume continues it with the paid trials. */
  async function startFullBenchmark(args: string, ctx: ExtensionCommandContext, { controlsOnly }: { controlsOnly?: true } = {}) {
    const chosen = selectedModel(ctx);
    if (!chosen) return;
    const usage = `Use /chungus benchmark ${controlsOnly ? "controls" : "full"} [--settings FILE] [--parallel N] [--version LABEL]. ` +
      `The benchmark settings file (default ${BENCHMARK_SETTINGS_FILE} in Pi's folder, if there is one; otherwise the runner's defaults) ` +
      "says what runs; --parallel overrides its trials at a time.";
    await launching(ctx, "Harbor benchmark failed to start", async () => {
      let values: { settings?: string; parallel?: string; version?: string };
      try {
        ({ values } = parseArgs({ args: wordsOf(args),
          options: { settings: { type: "string" }, parallel: { type: "string" }, version: { type: "string" } }, strict: true }));
      } catch { ctx.ui.notify(usage, "warning"); return; }
      const parallel = values.parallel === undefined ? undefined : /^\d+$/.test(values.parallel) ? Number(values.parallel) : NaN;
      const version = values.version ?? defaultVersion();
      if ((parallel !== undefined && (!Number.isSafeInteger(parallel) || parallel < 1)) || !isVersionLabel(version)) {
        ctx.ui.notify(usage, "warning"); return;
      }
      const settings = benchmarkSettingsFile(ctx.cwd, values.settings);
      const described = await describeBenchmark(settings);
      // Keys come from Pi's own logins for the selected provider, plus a decision model's provider only when a setup
      // uses one. They reach only the paid phase, so the controls alone fetch none.
      const selection = await resolveHarborSelection(ctx.modelRegistry, chosen.model, chosen.thinking, decisionModelsOf(described),
        { keys: !controlsOnly });
      const decisions = selection.decisionModels.length
        ? ` · decision model ${selection.decisionModels.map(model => `${model.provider}/${model.id}`).join(", ")}` : "";
      const header = `Model: ${selection.model} · ${selection.thinking}${decisions}\nVersion: ${version}\n` +
        `Settings: ${described.settings}\nRelease: ${described.release}\n`;
      await trackHarborRun(ctx, { stage: controlsOnly ? "Preparing the benchmark controls (no model calls)" : "Preparing the full benchmark (no model calls)",
        status: `Chungus · benchmark ${controlsOnly ? "controls " : ""}${version}`,
        hint: controlsOnly ? "No model calls · use /chungus-cancel to stop." : "Every setup on the same tasks · use /chungus-cancel to stop.",
        kind: controlsOnly ? "benchmark-controls" : "benchmark",
        finished: report => controlsOnly ? `Controls finished. Results: ${report}. Resume continues this run with paid trials.`
          : `Benchmark finished. Report: ${report}`,
        failed: "Harbor benchmark failed" },
      async onStage => (dependencies.startBenchmarkFull ?? startNativeHarborBenchmark)({ ...(settings === undefined ? {} : { settings }),
        runs: described.runs, version, ...(parallel === undefined ? {} : { parallel }), selection, onStage,
        ...(controlsOnly ? { controlsOnly } : {}),
        confirm: async plan => !shutdown && (controlsOnly
          ? await ctx.ui.confirm(`Run the ${described.benchmark} no-model controls?`, header +
            `${plan.controls} official no-model controls on ${plan.tasks} tasks, ${plan.parallel} at a time.\n` +
            "Resume continues this run with paid trials.")
          : await ctx.ui.confirm(`Run the full ${described.benchmark} benchmark?`, header +
            `Setups: ${described.setups.map(setup => setup.id).join(", ")}\n` +
            `${plan.tasks} tasks × ${plan.setups} setups × ${plan.attempts} attempts = ${plan.trials} trials, ${plan.parallel} at a time.\n` +
            `First, ${plan.controls} official no-model controls run (each task as given must score 0, and its reference solution, ` +
            "when it has one, must score 1); " +
            "tasks that fail them are left out, so the paid count can only be lower. " +
            "There is no turn, time or dollar limit; each trial runs until it finishes. Proceed only with provider spending approval.")) }));
    });
  }

  async function resumeFullBenchmark(args: string, ctx: ExtensionCommandContext) {
    const chosen = selectedModel(ctx);
    if (!chosen) return;
    await launching(ctx, "Harbor benchmark failed to resume", async () => {
      const { values, positionals } = parseArgs({ args: wordsOf(args), options: { parallel: { type: "string" }, settings: { type: "string" } },
        strict: true, allowPositionals: true });
      const parallel = values.parallel === undefined ? undefined : Number(values.parallel);
      if (positionals.length > 1 || (parallel !== undefined && (!Number.isSafeInteger(parallel) || parallel < 1)))
        throw new Error("Use /chungus benchmark resume [DIR | --settings FILE] [--parallel N]");
      const directory = positionals[0] === undefined ? undefined : resolve(ctx.cwd, positionals[0]);
      // Without a run folder, look for the latest run in the folder the benchmark settings create runs in.
      const runs = directory === undefined ? (await describeBenchmark(benchmarkSettingsFile(ctx.cwd, values.settings))).runs : undefined;
      await trackHarborRun(ctx, { stage: "Checking the benchmark for resumption (no model calls)",
        status: "Chungus · benchmark", hint: "Use /chungus-cancel to stop.", kind: "benchmark",
        finished: report => `Benchmark finished. Report: ${report}`, failed: "Harbor benchmark failed" },
      onStage => (dependencies.startBenchmarkResume ?? resumeNativeHarborBenchmark)({ directory, ...(runs === undefined ? {} : { runs }),
        parallel, onStage, selected: { model: `${chosen.model.provider}/${chosen.model.id}`, thinking: chosen.thinking },
        keys: plan => frozenKeys(ctx.modelRegistry, plan),
        confirm: async plan => !shutdown && await ctx.ui.confirm("Resume the benchmark?",
          `Model: ${plan.model} · ${plan.thinking}\nVersion: ${plan.version}\n${plan.controlsPending ? "Finish the no-model controls, then run up to " : ""}${plan.remaining} remaining trials, ${plan.parallel} at a time. Proceed only with provider spending approval.`) }));
    });
  }

  /** The runner's readiness review with the model selected in Pi: data only, no model calls and no keys. With DIR, it
   * also reports how that prepared run's controls graded. */
  async function reviewBenchmark(args: string, ctx: ExtensionCommandContext) {
    const chosen = selectedModel(ctx);
    if (!chosen) return;
    starting = true;
    try {
      const { values, positionals } = parseArgs({ args: wordsOf(args), options: { settings: { type: "string" } },
        strict: true, allowPositionals: true });
      if (positionals.length > 1) throw new Error("Use /chungus benchmark review [DIR] [--settings FILE]");
      const model = `${chosen.model.provider}/${chosen.model.id}`;
      const review = await (dependencies.reviewBenchmark ?? reviewHarborBenchmark)(benchmarkSettingsFile(ctx.cwd, values.settings), model,
        positionals[0] === undefined ? undefined : resolve(ctx.cwd, positionals[0]));
      if (!shutdown) ctx.ui.notify(reviewNotice(review), "info");
    } catch (error) {
      if (!shutdown) ctx.ui.notify(`${error instanceof Error ? error.message : "The benchmark review failed"}\nNo model calls were made.`, "warning");
    } finally { starting = false; }
  }

  async function startBenchmark(raw: string, ctx: ExtensionCommandContext) {
    if (active || activeBenchmark || starting) { ctx.ui.notify("A Chungus run is already active", "warning"); return; }
    const [word = "", rest = ""] = raw.trim().split(/\s+(.*)/s);
    if (word === "full") return startFullBenchmark(rest, ctx);
    if (word === "controls") return startFullBenchmark(rest, ctx, { controlsOnly: true });
    if (word === "resume") return resumeFullBenchmark(rest, ctx);
    if (word === "review") return reviewBenchmark(rest, ctx);
    ctx.ui.notify("Use /chungus benchmark full|controls|resume|review [--settings FILE]. The settings file says which benchmark runs.", "info");
  }

  pi.registerCommand("chungus", {
    description: "Start a Chungus task or benchmark review",
    async handler(raw, ctx) {
      const text = raw.trim();
      if (/^benchmark(?:\s|$)/.test(text)) return startBenchmark(text.slice("benchmark".length), ctx);
      if (active || activeBenchmark || starting) { ctx.ui.notify("A Chungus run is already active", "warning"); return; }
      if (!raw.trim()) {
        ctx.ui.notify("For a benchmark, run /chungus benchmark full [--settings FILE]; the settings file says which benchmark runs.\n" +
          "For only its no-model controls, run /chungus benchmark controls; to continue either, run /chungus benchmark resume [DIR].\n" +
          "For the readiness review (data only, no model calls), run /chungus benchmark review [DIR] [--settings FILE].\n" +
          "For a repository task, run /chungus TASK, or /chungus --mode MODE --config FILE -- TASK.\n" +
          "Without a settings file (--config, $CHUNGUS_CONFIG or .chungus.json) Chungus may edit any file and runs no checks.\n" +
          "For a programming problem, put Chungus's configs/lcb-chungus-gorilla.json settings plus output checks for the problem's " +
          "samples in .chungus.json in its Git folder, then run /chungus --task-file FILE there.", "info");
        return;
      }
      starting = true;
      try {
        const { args, task } = argumentsOf(raw);
        // Pi gives an extension no settings, so Chungus reads them as `chungus run` does: global only, since a project's
        // .pi/settings.json applies once Pi trusts the project. The roles' bash runs with their shell settings.
        const { SettingsManager, getAgentDir } = await import("@earendil-works/pi-coding-agent");
        const settings = SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: false });
        const handle = await startChungus(args, { cwd: ctx.cwd, task,
          pi: ctx.model ? createPiSession(ctx.modelRegistry, ctx.model, ctx.thinkingLevel ?? pi.getThinkingLevel(), settings) : undefined });
        if (shutdown) handle.cancel();
        else { recentBenchmark = undefined; attach(handle, ctx); }
      } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : "Chungus failed to start", "error"); }
      finally { starting = false; }
    },
  });
  pi.registerCommand("chungus-benchmark", { description: "Run, resume or review a benchmark", handler: startBenchmark });
  pi.registerCommand("chungus-status", { description: "Show Chungus progress", handler: (raw, ctx) => display(ctx, async () => {
    if (!raw.trim() && recentBenchmark) return recentBenchmark;
    const { id, output } = await resolveRun(raw, ctx);
    return readStatus(output, id);
  }) });
  pi.registerCommand("chungus-inspect", { description: "Show Chungus ledger and outcome", handler: (raw, ctx) => display(ctx, async () => {
    if (!raw.trim() && recentBenchmark) return recentBenchmark;
    const { id, output } = await resolveRun(raw, ctx);
    return inspectRun(output, id);
  }) });
  pi.registerCommand("chungus-cancel", { description: "Cancel a Chungus run", handler: (raw, ctx) => display(ctx, async () => {
    if (!raw.trim() && activeBenchmark) { activeBenchmark.cancel(); return "Cancelling the Harbor benchmark; settled receipts will be retained."; }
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
