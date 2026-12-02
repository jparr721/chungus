import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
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
