import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { launch, locateRun } from "../src/application.ts";
import { restartReplay } from "../src/run-reference.ts";
import type { RunHandle } from "../src/run.ts";
import { cancelRun, inspectRun, readStatus } from "../src/storage/runs.ts";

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

export default function chungus(pi: ExtensionAPI): void {
  let active: RunHandle | undefined;
  let recent: RunHandle | undefined;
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
      const checkpoint = result.state === "budget_exhausted" && result.summary && typeof result.summary === "object" &&
        "verifiedCandidate" in result.summary;
      const message = checkpoint ? `Chungus reached its tool limit. Patch with passing public checks at ${
        join(result.directory, "attempts", "initial", "candidate", "change.patch")}`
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
    try { ctx.ui.notify(JSON.stringify(await work()), "info"); }
    catch (error) { ctx.ui.notify(error instanceof Error ? error.message : "Chungus failed", "error"); }
  }

  pi.registerCommand("chungus", {
    description: "Start a Chungus repository or reference run",
    async handler(raw, ctx) {
      if (active || starting) { ctx.ui.notify("A Chungus run is already active", "warning"); return; }
      if (!raw.trim()) { ctx.ui.notify("Use /chungus --config FILE --live --allow-private-repo -- TASK, or add --mode single --replay FILE", "info"); return; }
      const projectConfig = join(ctx.cwd, ".chungus.json");
      starting = true;
      try {
        const { args, task } = argumentsOf(raw);
        const handle = await launch(args, { cwd: ctx.cwd, task, defaultMode: "pi-gvs5h",
          defaultConfig: process.env.CHUNGUS_CONFIG ?? (existsSync(projectConfig) ? projectConfig : undefined),
          pi: ctx.model ? { model: ctx.model, thinkingLevel: ctx.thinkingLevel ?? pi.getThinkingLevel(),
            stream: ctx.modelRegistry.streamSimple.bind(ctx.modelRegistry) } : undefined });
        if (shutdown) handle.cancel();
        else attach(handle, ctx);
      } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : "Chungus failed to start", "error"); }
      finally { starting = false; }
    },
  });
  pi.registerCommand("chungus-status", { description: "Show Chungus progress", handler: (raw, ctx) => display(ctx, async () => {
    const { id, output } = await resolveRun(raw, ctx);
    return readStatus(output, id);
  }) });
  pi.registerCommand("chungus-inspect", { description: "Show Chungus ledger and outcome", handler: (raw, ctx) => display(ctx, async () => {
    const { id, output } = await resolveRun(raw, ctx);
    return inspectRun(output, id);
  }) });
  pi.registerCommand("chungus-cancel", { description: "Cancel a Chungus run", handler: (raw, ctx) => display(ctx, async () => {
    const { id, output } = await resolveRun(raw, ctx);
    if (active?.id === id && active.output === output) active.cancel();
    return cancelRun(output, id);
  }) });
  pi.registerCommand("chungus-resume", {
    description: "Restart an interrupted offline replay from its pinned fixture",
    async handler(raw, ctx) {
      if (active || starting) { ctx.ui.notify("A Chungus run is already active", "warning"); return; }
      starting = true;
      try {
        const { id, output } = await resolveRun(raw, ctx);
        const handle = await restartReplay(output, id);
        if (shutdown) handle.cancel();
        else attach(handle, ctx);
      } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : "Chungus could not resume", "error"); }
      finally { starting = false; }
    },
  });
  pi.on("session_shutdown", async () => {
    shutdown = true;
    const handle = active;
    handle?.cancel();
    await handle?.result.catch(() => {});
  });
}
