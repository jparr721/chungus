// The decision threshold for the System Control map: what a role receives when every candidate scores
// below it. The other decision uses' thresholds are covered next to each feature in features-*.test.ts.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import type { FauxResponseFactory } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { parseConfig } from "../src/config.ts";
import type { DecisionRanker } from "../src/decision.ts";
import { startRepository } from "../src/pi/repository.ts";
import { createPiSession } from "../src/pi/session.ts";
import { git } from "../src/pi/workspace.ts";
import { selectRoleHandoff } from "../src/system-control/handoff.ts";
import { serializeMap } from "../src/system-control/map.ts";
import type { MapEntry } from "../src/system-control/map.ts";
import { trackedFiles } from "../src/system-control/tree.ts";

const signal = new AbortController().signal;

test("threshold, map handoff: when every candidate scores below the threshold the role gets only its required text", async () => {
  const entry: MapEntry = { path: "a.ts", blob: "a".repeat(40), status: "described", purpose: "Checks the boundary", behavior: [],
    assumptions: [], symbols: [], usedBy: [], dependsOn: [], criticality: { level: "low", why: "fixture" } };
  const below: DecisionRanker = async (_purpose, _query, candidates) => Object.fromEntries(candidates.map(({ id }) => [id, 0.59]));
  const required = "The assigned task and its check status.";
  const handoff = await selectRoleHandoff({ role: "worker:1", required, query: "repair the boundary", revision: "b".repeat(64), evidence: [] },
    [entry], below, { maxTokens: 4096, threshold: 0.6 }, signal);
  assert.equal(handoff.text, required, "no file and no finding is handed over");
  assert.deepEqual([handoff.selectedFiles, handoff.selectedFindings], [[], []]);
});

/** A two-file repository with a verified map, and one faux model that is both the role and the chat-json decision model. */
async function mapped(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "chungus-features-threshold-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  await mkdir(repo);
  await git(repo, ["init", "-q"]);
  await writeFile(join(repo, "a.ts"), "export const a = 1;\n");
  await writeFile(join(repo, "b.ts"), "export const b = 2;\n");
  await git(repo, ["add", "."]);
  await git(repo, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture"]);
  const base = (await git(repo, ["rev-parse", "HEAD"])).toString().trim();
  const entries = (await trackedFiles(repo, base)).map(({ path, blob }): MapEntry => ({ path, blob, status: "described",
    purpose: `Purpose for ${path}`, behavior: [], criticality: { level: "low", why: "fixture" }, assumptions: [], symbols: [], dependsOn: [], usedBy: [] }));
  const map = join(root, "map.jsonl");
  await writeFile(map, serializeMap({ kind: "chungus-system-map", version: 1, repository: "o/r", commit: base, builder: "fixture/test",
    promptSha256: "f".repeat(64), files: entries.length, usage: null }, entries));
  const provider = "features-threshold";
  const faux = fauxProvider({ provider, models: [{ id: "model" }] });
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null,
    allowModelNetwork: false, refreshOnCreate: false });
  runtime.registerNativeProvider(faux.provider);
  const registry = new ModelRegistry(runtime);
  const pi = createPiSession(registry, registry.find(provider, "model")!, "off");

  /** Run pi-standard with map localization: every file gets `score`, against `threshold`. Returns the role's prompt. */
  return async (score: number, threshold: number) => {
    const config = parseConfig({ output: join(root, "runs"), repo: { allowedPaths: ["*"] }, research: {
      systemControl: { map, localize: true }, decision: { mode: "chat-json", model: { provider, id: "model" }, threshold } } });
    let prompt = "";
    const scores: FauxResponseFactory = (context) => {
      const request = context.messages.find((message) => message.role === "user");
      const text = typeof request?.content === "string" ? request.content : "";
      const { candidates } = JSON.parse(text) as { candidates: { id: string }[] };
      return fauxAssistantMessage(JSON.stringify(candidates.map(({ id }) => ({ id, score }))));
    };
    const role: FauxResponseFactory = (context) => {
      prompt = JSON.stringify(context.messages.find((message) => message.role === "user")?.content);
      return fauxAssistantMessage("Done");
    };
    faux.setResponses([scores, role]);
    const result = await (await startRepository("pi-standard", config, { repo, task: "Fix the boundary", pi })).result;
    assert.equal(result.state, "completed", JSON.stringify(result.summary));
    return prompt;
  };
}

test("threshold, map localization: the configured decision threshold decides which files are suggested", {
  todo: "src/pi/repository.ts:147 does not pass research.decision.threshold, so src/system-control/localize.ts:11's hard-coded 0.6 always applies",
}, async (t) => {
  const run = await mapped(t);
  assert.match(await run(0.55, 0.5), /Purpose for a\.ts/, "a file scoring 0.55 is above the configured 0.5 threshold");
});

test("threshold, map localization: a role whose files all score below the threshold gets no file hint", {
  todo: "src/pi/repository.ts:150-153 still appends \"Files likely relevant to this task\" followed by an empty list",
}, async (t) => {
  const run = await mapped(t);
  assert.doesNotMatch(await run(0.1, 0.6), /Files likely relevant to this task/);
});
