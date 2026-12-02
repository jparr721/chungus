import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { parseConfig } from "../src/config.ts";
import { ModelProtocolError } from "../src/model-protocol.ts";
import { parseGvs5hTasks, startRepository } from "../src/pi/repository.ts";
import { createPiSession } from "../src/pi/session.ts";
import { git } from "../src/pi/workspace.ts";

test("GVS5H-shaped repository planning keeps the first twelve tasks, like the reference, instead of failing", () => {
  const tasks = Array.from({ length: 15 }, (_, i) => `task ${i} ${"x".repeat(600)}`);
  const parsed = parseGvs5hTasks({ tasks });
  assert.equal(parsed.length, 12);
  assert.equal(parsed[0], tasks[0], "the reference has no per-task length cap");
  assert.throws(() => parseGvs5hTasks({ tasks: ["ok", " "] }), ModelProtocolError);
});

test("without a settings file Chungus may edit any file, protects nothing and runs no checks", async t => {
  t.mock.method(globalThis, "fetch", async () => { throw new Error("Network is disabled for repository fixtures"); });
  const root = await mkdtemp(join(tmpdir(), "chungus-defaults-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, "repo"), output = join(root, "runs");
  await mkdir(join(repo, "src"), { recursive: true });
  await writeFile(join(repo, "README.md"), "old\n");
  await writeFile(join(repo, "src", "value.txt"), "old\n");
  await git(repo, ["init", "-q"]);
  await git(repo, ["add", "."]);
  await git(repo, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture"]);
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null,
    allowModelNetwork: false, refreshOnCreate: false });
  const faux = fauxProvider({ provider: "defaults-fixture", models: [{ id: "model" }] });
  runtime.registerNativeProvider(faux.provider);
  const registry = new ModelRegistry(runtime);
  const pi = createPiSession(registry, registry.find("defaults-fixture", "model")!, "off");
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("repo_write", { path: "README.md", text: "new\n" }, { id: "readme" }),
      fauxToolCall("repo_write", { path: "docs/added.md", text: "added\n" }, { id: "added" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Done."),
  ]);
  const config = parseConfig({ output });
  assert.equal(config.repo, undefined);
  const result = await (await startRepository("pi-standard", config, { repo, task: "Update the docs", pi })).result;
  assert.equal(result.state, "completed", JSON.stringify(result.summary));
  const summary = result.summary as { changedFiles: string[]; verification: string };
  assert.deepEqual(summary.changedFiles, ["README.md", "docs/added.md"]);
  assert.equal(summary.verification, "unverified");
  const resolved = JSON.parse(await readFile(join(result.directory, "config.resolved.json"), "utf8"));
  assert.deepEqual(resolved.config.repo, { allowedPaths: ["*"], protectedPaths: [], checks: [], instructions: [] });
  assert.equal(resolved.config.research, undefined, "no context management, decision model or map");
});
