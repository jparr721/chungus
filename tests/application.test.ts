import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import type { FauxResponseFactory } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import chungus from "../extensions/index.ts";
import { launch } from "../src/application.ts";
import { main, piThinkingLevel } from "../src/cli.ts";
import { createPiSession } from "../src/pi/session.ts";
import { git } from "../src/pi/workspace.ts";

async function fixture(t: TestContext) {
  t.mock.method(globalThis, "fetch", async () => { throw new Error("Network is disabled for entry fixtures"); });
  const root = await realpath(await mkdtemp(join(tmpdir(), "chungus-entry-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, "repo"), output = join(root, "runs"), taskFile = join(root, "task.md");
  await mkdir(repo);
  await writeFile(join(repo, "README.md"), "old\n");
  await git(repo, ["init", "-q"]);
  await git(repo, ["add", "."]);
  await git(repo, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture"]);
  await writeFile(taskFile, "Update the README");
  const provider = "entry-fixture";
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null,
    allowModelNetwork: false, refreshOnCreate: false });
  const faux = fauxProvider({ provider, models: [{ id: "thinker", reasoning: true }, { id: "plain" }] });
  runtime.registerNativeProvider(faux.provider);
  const registry = new ModelRegistry(runtime);
  return { root, repo, output, taskFile, faux, registry, provider, model: registry.find(provider, "thinker")! };
}

test("a repository task starts without --live or --allow-private-repo, which no longer exist", async t => {
  const { repo, output, taskFile, faux, registry, model } = await fixture(t);
  const pi = createPiSession(registry, model, "off");
  faux.setResponses([fauxAssistantMessage("Nothing to change.")]);
  const result = await (await launch(["--mode", "pi-standard", "--task-file", taskFile, "--output", output], { cwd: repo, pi })).result;
  assert.equal(result.state, "completed", JSON.stringify(result.summary));
  for (const flag of ["--live", "--allow-private-repo"])
    await assert.rejects(launch([flag, "--mode", "pi-standard", "--task-file", taskFile], { cwd: repo, pi }), new RegExp(`Unknown option '${flag}'`));
});

test("chungus run starts a repository task without consent flags", async t => {
  const { repo, output, taskFile, faux, registry, provider } = await fixture(t);
  const printed: string[] = [];
  t.mock.method(console, "log", (text: string) => { printed.push(text); });
  faux.setResponses([fauxAssistantMessage("Nothing to change.")]);
  const host = { registry };
  const args = ["run", "--provider", provider, "--model", "thinker", "--mode", "pi-standard", "--repo", repo, "--task-file", taskFile, "--output", output];
  assert.equal(await main(args, host), 0);
  assert.equal(JSON.parse(printed.at(-1)!).state, "completed");
  await assert.rejects(main([...args, "--live"], host), /Unknown option '--live'/);
});

test("run is the only CLI command; any other is refused by name", async () => {
  await assert.rejects(main(["benchmark", "--provider", "fixture", "--model", "fixture", "--manifest", "manifest.json", "--output", "runs"]),
    { message: "Unknown command 'benchmark'; see --help" });
});

test("without --thinking the CLI uses the thinking level a new Pi session would use for that model", async t => {
  const { registry, provider } = await fixture(t);
  const thinker = registry.find(provider, "thinker")!, plain = registry.find(provider, "plain")!;
  assert.equal(piThinkingLevel(thinker, SettingsManager.inMemory()), "medium");
  assert.equal(piThinkingLevel(thinker, SettingsManager.inMemory({ defaultThinkingLevel: "high" })), "high");
  assert.equal(piThinkingLevel(thinker, SettingsManager.inMemory({ defaultThinkingLevel: "high",
    modelThinkingLevels: { [`${provider}/thinker`]: "low" } })), "low");
  assert.equal(piThinkingLevel(plain, SettingsManager.inMemory({ defaultThinkingLevel: "high" })), "off");
});

test("chungus run without --thinking records the Pi session's thinking level, not off", async t => {
  const { repo, output, taskFile, faux, registry, provider } = await fixture(t);
  const printed: string[] = [];
  t.mock.method(console, "log", (text: string) => { printed.push(text); });
  faux.setResponses([fauxAssistantMessage("Nothing to change.")]);
  const settings = SettingsManager.inMemory({ defaultThinkingLevel: "high" });
  const args = ["run", "--provider", provider, "--model", "thinker", "--mode", "pi-standard", "--repo", repo, "--task-file", taskFile, "--output", output];
  assert.equal(await main(args, { registry, settings }), 0);
  const { directory } = JSON.parse(printed.at(-1)!);
  assert.equal(JSON.parse(await readFile(join(directory, "config.resolved.json"), "utf8")).thinkingLevel, "high");
  await assert.rejects(main(["run", "--provider", provider, "--model", "plain", "--thinking", "high", "--mode", "pi-standard",
    "--repo", repo, "--task-file", taskFile, "--output", output], { registry, settings }), /not supported/);
});

test("the same task through /chungus and through chungus run gives Chungus the same settings, tools and prompts", async t => {
  const { repo, output, taskFile, faux, registry, provider, model } = await fixture(t);
  // Project settings each entry has to find by itself, committed so the checkout starts clean.
  await writeFile(join(repo, "NOTES.md"), "Project notes for Chungus.\n");
  await writeFile(join(repo, "secret.txt"), "hidden\n");
  await writeFile(join(repo, ".chungus.json"), JSON.stringify({ repo: { protectedPaths: ["secret.txt"], instructions: ["NOTES.md"] } }));
  await git(repo, ["add", "."]);
  await git(repo, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "settings"]);
  const saved = process.env.CHUNGUS_CONFIG;
  delete process.env.CHUNGUS_CONFIG;
  t.after(() => { if (saved !== undefined) process.env.CHUNGUS_CONFIG = saved; });

  // What the model is shown on each request: the transcript, whose system messages carry the system prompt
  // and tool declarations, and the thinking level.
  let requests: unknown[] = [];
  const record = (reply: ReturnType<typeof fauxAssistantMessage>): FauxResponseFactory => (context, options) => {
    requests.push(structuredClone({ messages: context.messages, reasoning: options?.reasoning }));
    return reply;
  };
  const script = () => [
    record(fauxAssistantMessage("### PLAN\nEdit the README.\n### TASKS\n- Update README.md")),
    record(fauxAssistantMessage("### NOTES\n- **README:** keep it short\n### NEXT\n- Update README.md")),
    record(fauxAssistantMessage("### STATUS\ncontinue\n### NEXT\nUpdate README.md\n### TASKS\n- [todo] Update README.md")),
    record(fauxAssistantMessage(fauxToolCall("repo_write", { path: "README.md", text: "new\n" }, { id: "write" }), { stopReason: "toolUse" })),
    record(fauxAssistantMessage("### CODE\n```python\nprint(1)\n```\n### NOTES\n- **README:** updated\n### NEXT\nnone\n### STATUS\nsolved")),
    record(fauxAssistantMessage("### STATUS\ndone\n### NEXT\n\n### TASKS\n- [done] Update README.md")),
  ];

  // /chungus typed in a fresh Pi session inside the repository.
  const handlers = new Map<string, (raw: string, ctx: ExtensionCommandContext) => Promise<void>>();
  let finished!: (entry: { artifacts: string; state: string }) => void;
  const result = new Promise<{ artifacts: string; state: string }>(resolve => { finished = resolve; });
  chungus({
    registerCommand(name: string, options: { handler: (raw: string, ctx: ExtensionCommandContext) => Promise<void> }) { handlers.set(name, options.handler); },
    on() {}, getThinkingLevel() { return "medium"; }, getSettings() { return {}; },
    appendEntry(name: string, entry: { artifacts: string; state: string }) { if (name === "chungus-result") finished(entry); },
  } as unknown as ExtensionAPI);
  const notices: string[] = [];
  const ctx = { hasUI: true, cwd: repo, model, modelRegistry: registry, thinkingLevel: "medium",
    ui: { notify(text: string) { notices.push(text); }, setStatus() {} } } as unknown as ExtensionCommandContext;
  faux.setResponses(script());
  await handlers.get("chungus")!(`--task-file ${taskFile} --output ${output}`, ctx);
  const extension = await result;
  assert.equal(extension.state, "completed", notices.join("\n"));
  const extensionRequests = requests;

  // The same task through the headless CLI, from another directory, with Pi's default settings.
  await git(repo, ["checkout", "--", "."]);
  await git(repo, ["clean", "-fdq"]);
  requests = [];
  const printed: string[] = [];
  t.mock.method(console, "log", (text: string) => { printed.push(text); });
  faux.setResponses(script());
  assert.equal(await main(["run", "--provider", provider, "--model", "thinker", "--repo", repo, "--task-file", taskFile,
    "--output", output], { registry, settings: SettingsManager.inMemory() }), 0);
  const cli = JSON.parse(printed.at(-1)!) as { directory: string };

  const resolved = async (directory: string) => JSON.parse(await readFile(join(directory, "config.resolved.json"), "utf8"));
  const settings = await resolved(extension.artifacts);
  assert.deepEqual(await resolved(cli.directory), settings);
  assert.equal(settings.mode, "chungus-gorilla");
  assert.equal(settings.thinkingLevel, "medium");
  assert.deepEqual(settings.config.repo.protectedPaths, ["secret.txt"]);
  assert.equal(extensionRequests.length, 6);
  // Message timestamps and tool durations are wall-clock measurements; everything else the model sees must match.
  const clock = new Set(["timestamp", "durationMs"]);
  const seen = (shown: unknown[], directory: string) =>
    JSON.parse(JSON.stringify(shown, (key, value) => clock.has(key) ? undefined : value).replaceAll(directory, "<run>"));
  assert.deepEqual(seen(requests, cli.directory), seen(extensionRequests, extension.artifacts));
  const first = JSON.stringify(extensionRequests[0]);
  assert.match(first, /Project notes for Chungus/);
  assert.match(first, /"reasoning":"medium"/);
  const patch = (directory: string) => readFile(join(directory, "attempts", "initial", "candidate", "change.patch"), "utf8");
  assert.equal(await patch(cli.directory), await patch(extension.artifacts));
  assert.match(await patch(cli.directory), /\+new/);
});

test("/chungus gives the roles' bash the shell settings of the Pi session it was typed in", async t => {
  const { repo, output, taskFile, faux, registry, model } = await fixture(t);
  const saved = process.env.CHUNGUS_CONFIG;
  delete process.env.CHUNGUS_CONFIG;
  t.after(() => { if (saved !== undefined) process.env.CHUNGUS_CONFIG = saved; });
  let shown = "";
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("bash", { command: "echo \"mark=$CHUNGUS_MARK\"" }), { stopReason: "toolUse" }),
    context => { shown = JSON.stringify(context.messages.at(-1)); return fauxAssistantMessage("Done."); },
  ]);
  const handlers = new Map<string, (raw: string, ctx: ExtensionCommandContext) => Promise<void>>();
  let finished!: (entry: { state: string }) => void;
  const result = new Promise<{ state: string }>(resolve => { finished = resolve; });
  chungus({
    registerCommand(name: string, options: { handler: (raw: string, ctx: ExtensionCommandContext) => Promise<void> }) { handlers.set(name, options.handler); },
    on() {}, getThinkingLevel() { return "medium"; },
    // Pi's effective settings: global and trusted project settings merged.
    getSettings() { return { shellCommandPrefix: "export CHUNGUS_MARK=from-pi" }; },
    appendEntry(name: string, entry: { state: string }) { if (name === "chungus-result") finished(entry); },
  } as unknown as ExtensionAPI);
  const notices: string[] = [];
  const ctx = { hasUI: true, cwd: repo, model, modelRegistry: registry, thinkingLevel: "medium",
    ui: { notify(text: string) { notices.push(text); }, setStatus() {} } } as unknown as ExtensionCommandContext;
  await handlers.get("chungus")!(`--mode pi-standard --task-file ${taskFile} --output ${output}`, ctx);
  assert.equal((await result).state, "completed", notices.join("\n"));
  assert.match(shown, /mark=from-pi/);
});

test("chungus run works for every repository mode with no settings file", async t => {
  const { repo, output, taskFile, faux, registry, provider } = await fixture(t);
  const printed: string[] = [];
  t.mock.method(console, "log", (text: string) => { printed.push(text); });
  const write = () => fauxAssistantMessage(fauxToolCall("repo_write", { path: "README.md", text: "new\n" }), { stopReason: "toolUse" });
  const reply = (value: unknown) => fauxAssistantMessage(typeof value === "string" ? value : JSON.stringify(value));
  const scripts = {
    "pi-standard": [write(), reply("Done.")],
    "pi-single-budgeted": [write(), reply("Done."), reply("Reviewed; no change needed.")],
    "chungus-gorilla": [reply("### PLAN\nEdit.\n### TASKS\n- Update README.md"), reply("### NOTES\n- **README:** short\n### NEXT\n- Update README.md"),
      reply("### STATUS\ncontinue\n### NEXT\nUpdate README.md\n### TASKS\n- [todo] Update README.md"), write(),
      reply("### CODE\n```python\nprint(1)\n```\n### NOTES\n- **README:** updated\n### NEXT\nnone\n### STATUS\nsolved"),
      reply("### STATUS\ndone\n### NEXT\n\n### TASKS\n- [done] Update README.md")],
    "pi-task-driven": [reply({ plan: "Edit", tasks: [{ id: "readme", description: "Update README.md", dependsOn: [] }] }), write(),
      reply({ status: "done", notes: "Updated", summary: "Rewrote README.md" })],
  };
  for (const [mode, script] of Object.entries(scripts)) {
    faux.setResponses(script);
    const code = await main(["run", "--provider", provider, "--model", "thinker", "--mode", mode, "--repo", repo,
      "--task-file", taskFile, "--output", output], { registry, settings: SettingsManager.inMemory() });
    assert.equal(code, 0, mode);
    assert.equal(faux.getPendingResponseCount(), 0, mode);
    const outcome = JSON.parse(printed.at(-1)!);
    assert.equal(outcome.mode, mode);
    assert.deepEqual(outcome.summary.changedFiles, ["README.md"], mode);
    await git(repo, ["checkout", "--", "."]);
    await git(repo, ["clean", "-fdq"]);
  }
});
