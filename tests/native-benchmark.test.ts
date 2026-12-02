import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import chungus from "../extensions/index.ts";
import { benchmarkAssets, checkReleaseIdentity, controlProgress, harborRunner, latestHarborRun, LCB_SMOKE, preparationEnvironment, resolveHarborSelection, selectionArgs, validatePreparedSmoke, runHarborBenchmarkPhases, runHelper, runWithHarborDockerWatch } from "../extensions/native-benchmark.ts";
import type { NativeBenchmarkHandle, SweRebenchControlHandle } from "../extensions/native-benchmark.ts";
import { prepare } from "../research/round2/benchmark/prepare.ts";
import { sha256 } from "../src/storage/runs.ts";
import { benchmarkConfig } from "../src/harbor-diagnostic.ts";
import type { reviewSweRebenchDirectory } from "../research/round2/benchmark/swe-rebench-review.ts";

const dataset = "livecodebench/code_generation_lite:v6-smoke-sliced";
const revision = "0fe84c3912ea0c4d4a78037083943e8f0c4dd505:test6.jsonl:bb4c364f71921c4495a6ad15abe1a927350b720009f4933e2e71f8af0f6fd1f5";
const ids = ["abc393_b", "abc394_b", "abc394_c", "abc396_c", "abc399_c"];
const image = `python@sha256:${"b".repeat(64)}`;
const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
const benchmarkSettings = { file: "/fixture/settings.json", release: "/fixture/release", output: "/fixture/runs",
  setups: [{ id: "standard", mode: "pi-standard", config: "/fixture/standard.json" }, { id: "task-driven", mode: "pi-task-driven" }],
  attempts: 2, parallel: 4, tasks: ["t1"] };

test("native preparation does not forward API credentials", () => {
  assert.deepEqual(preparationEnvironment({ PATH: "/bin", HOME: "/tmp/example", OPENAI_API_KEY: "fake", ANTHROPIC_API_KEY: "fake",
    PI_CODING_AGENT_DIR: "/private/agent", DOCKER_CONTEXT: "local" }), { PATH: "/bin", HOME: "/tmp/example", DOCKER_CONTEXT: "local" });
});

test("benchmark assets resolve from the installed plugin rather than cwd", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chungus-assets-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const dir of ["research/round2/benchmark", "dist/research/round2/benchmark", "dist/src/verification", "dist/extensions"])
    await mkdir(join(root, dir), { recursive: true });
  for (const file of ["research/round2/benchmark/prepare_lcb_smoke.py", "dist/research/round2/benchmark/prepare.js", "dist/src/verification/oci.js"])
    await writeFile(join(root, file), "fixture");
  assert.equal(benchmarkAssets(join(root, "dist/extensions")).root, root);
});

test("the Harbor benchmark needs only the installed runner script; the runner checks its own dependencies", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chungus-runner-assets-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "research/round2/benchmark"), { recursive: true });
  await mkdir(join(root, "dist/extensions"), { recursive: true });
  assert.throws(() => harborRunner(join(root, "dist/extensions")), /assets are missing/);
  await writeFile(join(root, "research/round2/benchmark/harbor_benchmark.py"), "fixture");
  assert.deepEqual(harborRunner(join(root, "dist/extensions")),
    { root, script: join(root, "research/round2/benchmark/harbor_benchmark.py") });
});

async function preparedFixture(root: string) {
  const privateTests = json({ fixture: "private" });
  const privateTestsSha256 = sha256(privateTests), graderId = `lcb-v6-stdin-smoke-v1:${privateTestsSha256}`;
  await writeFile(join(root, "private-tests.json"), privateTests);
  await writeFile(join(root, "records.json"), json(ids.map(question_id => ({ question_id, question_content: "A harmless fixture problem.", starter_code: "",
    public_test_cases: [{ input: "one", output: "two", testtype: "stdin" }] }))));
  await writeFile(join(root, "config.json"), json({ sandbox: { image }, maxRounds: 4, maxCalls: 20, maxTokens: 100000, maxCostUsd: 0.5, timeoutMs: 600000 }));
  await writeFile(join(root, "spec.json"), json({ kind: "lcb", dataset, datasetRevision: revision, graderId, recordsFile: "records.json", selectedIds: ids,
    configFile: "config.json", repetitions: 1 }));
  await prepare(join(root, "spec.json"), join(root, "prepared"));
  const grader = `export const graderId = ${JSON.stringify(graderId)}; export async function grade(){throw new Error("offline fixture: no grading");}\n`;
  await writeFile(join(root, "grader.mjs"), grader);
  const hash = async (file: string) => sha256(await readFile(join(root, file)));
  const manifest = JSON.parse(await readFile(join(root, "prepared/manifest.json"), "utf8")) as {tasks: {taskFile: string}[]};
  const ready = { schemaVersion: 1, kind: "lcb-smoke", dataset, datasetRevision: revision, graderId, image,
    tasks: 5, conditions: 4, repetitions: 1, attempts: 20, controlChecks: 10, maxCostUsd: 0.5, nominalMaxCostUsd: 10,
    manifestSha256: await hash("prepared/manifest.json"), graderIndexSha256: await hash("prepared/grader-index.json"),
    conditionsSha256: await hash("prepared/conditions.json"), graderSha256: await hash("grader.mjs"), privateTestsSha256,
    taskSha256s: Object.fromEntries(await Promise.all(manifest.tasks.map(async t => [`prepared/${t.taskFile}`, await hash(`prepared/${t.taskFile}`)]))) };
  await writeFile(join(root, "ready.json"), json(ready));
  return { manifest, ready };
}

test("a successful pinned preflight is required and altered inputs are rejected before inference", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chungus-native-smoke-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(validatePreparedSmoke(root), /ready\.json/);
  const { manifest } = await preparedFixture(root);
  const validated = await validatePreparedSmoke(root);
  assert.equal(validated.plan.attempts, LCB_SMOKE.attempts);
  assert.equal(validated.plan.nominalUsd, LCB_SMOKE.nominalUsd);
  await writeFile(join(root, "prepared", manifest.tasks[0]!.taskFile), "changed after preflight");
  await assert.rejects(validatePreparedSmoke(root), /artifact changed/);
});

// A fixture Pi catalog: each provider's API key environment variable is known only to its own auth resolver.
const fixtureProviders: Record<string, { baseUrl: string; env: string; key?: string }> = {
  openai: { baseUrl: "https://api.fixture-openai.test/v1", env: "FIXTURE_OPENAI_KEY", key: "saved-login-key" },
  "fixture-lab": { baseUrl: "https://inference.fixture-lab.test", env: "FIXTURE_LAB_KEY", key: "saved-lab-key" },
  "fixture-decisions": { baseUrl: "https://decisions.fixture.test/v2", env: "FIXTURE_DECISION_KEY", key: "saved-decision-key" },
  "fixture-other": { baseUrl: "https://other.fixture.test", env: "FIXTURE_OTHER_KEY", key: "saved-other-key" },
  "fixture-nokey": { baseUrl: "https://nokey.fixture.test", env: "FIXTURE_NOKEY_KEY" },
};
function fixtureRegistry(keyRequests: string[] = []) {
  const model = (provider: string, id: string) => id === "missing" ? undefined
    : fixtureProviders[provider] && { provider, id, baseUrl: fixtureProviders[provider]!.baseUrl };
  return {
    streamSimple() { throw new Error("offline fixture must not make model requests"); },
    getProvider(provider: string) {
      const entry = fixtureProviders[provider];
      return entry && { id: provider, auth: { apiKey: { name: `${provider} key`, async resolve({ ctx }: { ctx: { env(name: string): Promise<string | undefined> } }) {
        const value = await ctx.env(entry.env);
        return value ? { auth: { apiKey: value }, source: entry.env } : undefined;
      } } } };
    },
    find: model,
    findOfType: (_type: string, provider: string, id: string) => model(provider, id),
    async getApiKeyForProvider(provider: string) { keyRequests.push(provider); return fixtureProviders[provider]?.key; },
  };
}
const fixtureSelection = { model: "fixture-lab/coder", thinking: "high", hosts: ["inference.fixture-lab.test", "decisions.fixture.test"],
  keyEnv: "FIXTURE_LAB_KEY", decisionKeyEnv: "FIXTURE_DECISION_KEY",
  decisionModels: [{ mode: "native-classifier" as const, provider: "fixture-decisions", id: "ranker" }],
  keys: { FIXTURE_LAB_KEY: "lab-key", FIXTURE_DECISION_KEY: "decision-key" } };
const selectionFlags = ["--model", "fixture-lab/coder", "--thinking", "high", "--allowed-host", "inference.fixture-lab.test",
  "--allowed-host", "decisions.fixture.test", "--key-env", "FIXTURE_LAB_KEY", "--decision-key-env", "FIXTURE_DECISION_KEY"];

/** A temporary folder holding a default benchmark settings file. */
async function settingsFolder(t: { after(fn: () => Promise<void>): void }, extra: Record<string, unknown> = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chungus-benchmark-folder-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, ".chungus-benchmark.json"), json({ release: "release", setups: [{ id: "standard", mode: "pi-standard" }], ...extra }));
  return root;
}

function fakePi(approve: boolean, model = "fixture-luna", cwd = "/fixture", provider = "openai", keyRequests: string[] = []) {
  const handlers = new Map<string, (raw: string, ctx: ExtensionCommandContext) => Promise<void>>();
  const confirmations: string[] = [], notifications: string[] = [], widgets: string[][] = [], entries: unknown[] = [];
  const pi = {
    registerCommand(name: string, options: { handler: (raw: string, ctx: ExtensionCommandContext) => Promise<void> }) { handlers.set(name, options.handler); },
    on() {}, getThinkingLevel() { return "medium"; }, appendEntry(_name: string, entry: unknown) { entries.push(entry); },
  } as unknown as ExtensionAPI;
  const ctx = { hasUI: true, cwd, thinkingLevel: "medium", model: { provider, id: model, baseUrl: fixtureProviders[provider]?.baseUrl },
    modelRegistry: fixtureRegistry(keyRequests),
    ui: { confirm: async (_title: string, value: string) => { confirmations.push(value); return approve; },
      notify(value: string) { notifications.push(value); }, setStatus() {}, setWidget(_key: string, lines?: string[]) { if (lines) widgets.push(lines); } },
  } as unknown as ExtensionCommandContext;
  return { pi, ctx, handlers, confirmations, notifications, widgets, entries };
}

test("there is no one-task paired diagnostic command; one task runs through the benchmark's task filter", async () => {
  const fake = fakePi(true, "gpt-6-luna");
  chungus(fake.pi, { startBenchmarkFull: () => { throw new Error("must not start"); },
    startBenchmarkResume: () => { throw new Error("must not start"); } });
  await fake.handlers.get("chungus")!("benchmark swe-rebench run", fake.ctx);
  assert.equal(fake.confirmations.length, 0);
  assert.match(fake.notifications.at(-1)!, /swe-rebench full/);
  assert.doesNotMatch(fake.notifications.at(-1)!, /swe-rebench run|paired diagnostic/);
});

test("SWE-rebench readiness reads the release and review folders from the benchmark settings and cannot dispatch inference", async t => {
  const root = await settingsFolder(t, { review: "reviewed", cutoffs: { "openai/fixture-luna": "2026-05-18" } });
  const fake = fakePi(true, "fixture-luna", root);
  let reviewed = 0, inspected = "";
  chungus(fake.pi, { startBenchmark: () => { throw new Error("must not run the old benchmark"); },
    inspectSweRebench: async (release, cutoffs) => {
      inspected = release;
      assert.deepEqual(cutoffs, { "openai/fixture-luna": "2026-05-18" });
      return { bytes: Buffer.from("fixture"), revision: "fixture-r1", tasks: 5,
        sourceTreeSha256: "a".repeat(64), offlineDeclared: 4, dateEligible: {},
        workspace: { controlCandidates: 2, metadataCompatible: 2, incompatible: 0, unknown: 0, additionalCompatible: 0, compatibleRepositories: 1, audited: 2 } };
    },
    reviewSweRebench: async (directory, selected, snapshot) => {
      assert.equal(directory, join(root, "reviewed"));
      assert.equal(snapshot.toString(), "fixture");
      reviewed++;
      assert.deepEqual(selected, { provider: "openai", id: "fixture-luna", thinkingLevel: "medium", cutoff: "2026-05-18" });
      throw Object.assign(new Error("missing inventory"), { code: "ENOENT" });
    } });
  await fake.handlers.get("chungus")!("benchmark swe-rebench", fake.ctx);
  assert.equal(inspected, join(root, "release"));
  assert.equal(reviewed, 1);
  assert.equal(fake.confirmations.length, 0);
  assert.match(fake.notifications.at(-1)!, /Inspected 5 real tasks .* in fixture-r1.*No paid attempts started/);

  const unset = fakePi(true, "fixture-luna", await settingsFolder(t));
  chungus(unset.pi, { inspectSweRebench: async () => ({ bytes: Buffer.from("fixture"), revision: "fixture-r1", tasks: 5,
      sourceTreeSha256: "a".repeat(64), offlineDeclared: 4, dateEligible: {},
      workspace: { controlCandidates: 2, metadataCompatible: 2, incompatible: 0, unknown: 0, additionalCompatible: 0, compatibleRepositories: 1, audited: 2 } }),
    reviewSweRebench: async () => { throw new Error("no review folder is set"); } });
  await unset.handlers.get("chungus")!("benchmark swe-rebench", unset.ctx);
  assert.match(unset.notifications.at(-1)!, /no review folder in the benchmark settings.*No paid attempts started/i);
});

test("the inspected release must match its own provenance data, not a fixed Harbor version or task count", () => {
  const provenance = { dataset: "fixture/dataset", revision: "fixture-r1", tasks: [{ id: "a" }, { id: "b" }] };
  const snapshot = { dataset: "fixture/dataset", revision: "fixture-r1", harborVersion: "9.9.9", sourceTreeSha256: "a".repeat(64),
    tasks: [{ id: "a" }, { id: "b" }] };
  assert.doesNotThrow(() => checkReleaseIdentity(snapshot, provenance));
  for (const changed of [{ dataset: "other" }, { revision: "fixture-r2" }, { tasks: [{ id: "a" }] }, { sourceTreeSha256: "short" }])
    assert.throws(() => checkReleaseIdentity({ ...snapshot, ...changed }, provenance), /release identity/);
});

test("native command displays selected model and costs; declining cannot start preparation or inference", async () => {
  const fake = fakePi(false);
  let starts = 0;
  chungus(fake.pi, { startBenchmark: () => { starts++; throw new Error("must not start"); } });
  await fake.handlers.get("chungus")!("benchmark livecodebench", fake.ctx);
  assert.equal(fake.confirmations.length, 0);
  assert.equal(starts, 0);
  assert.match(fake.notifications.at(-1)!, /post-cutoff cohort/);
  await fake.handlers.get("chungus")!("benchmark livecodebench smoke", fake.ctx);
  assert.equal(starts, 0);
  assert.match(fake.confirmations[0]!, /openai\/fixture-luna · reasoning: medium/);
  assert.match(fake.confirmations[0]!, /\$10\.00/);
  assert.match(fake.confirmations[0]!, /20 attempts/);
  await fake.handlers.get("chungus")!("benchmark arbitrary-target", fake.ctx);
  assert.equal(fake.confirmations.length, 1);
  assert.equal(starts, 0);
});

test("approved command uses selected model, shows progress, blocks concurrent starts, and cancels", async () => {
  const fake = fakePi(true);
  let starts = 0, cancelled = 0;
  let finish!: (result: Awaited<NativeBenchmarkHandle["result"]>) => void;
  const result = new Promise<Awaited<NativeBenchmarkHandle["result"]>>(resolve => { finish = resolve; });
  chungus(fake.pi, { startBenchmark: (host, options) => {
    starts++;
    assert.equal(host.model.id, "fixture-luna");
    assert.equal(host.thinkingLevel, "medium");
    options.onStage("Validating grader");
    options.onProgress({ phase: "prepared", planned: 20, completed: 0, graded: 0, settled: 0, elapsedMs: 0,
      output: "/fixture/results", report: { attempts: [], conditions: [], comparisons: [] } });
    return { directory: "/fixture", result, cancel: () => { cancelled++; } };
  } });
  await fake.handlers.get("chungus")!("benchmark livecodebench smoke", fake.ctx);
  await fake.handlers.get("chungus-benchmark")!("livecodebench smoke", fake.ctx);
  assert.equal(starts, 1);
  assert.ok(fake.widgets.some(lines => lines.some(line => line.includes("0/20 completed"))));
  await fake.handlers.get("chungus-cancel")!("", fake.ctx);
  assert.equal(cancelled, 1);
  finish({ output: "/fixture/results", report: { attempts: [], conditions: [], comparisons: [] }, cancelled: true });
  await result;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(fake.entries.length, 1);
});

test("Harbor controls read the release and output folders from the benchmark settings, confirm once, and make no model calls", async t => {
  const root = await settingsFolder(t, { output: "results" });
  const declined = fakePi(false, "fixture-luna", root);
  chungus(declined.pi, { startControls: () => { throw new Error("must not start without consent"); } });
  await declined.handlers.get("chungus")!("benchmark swe-rebench controls", declined.ctx);
  assert.equal(declined.confirmations.length, 1);
  assert.match(declined.confirmations[0]!, /No paid model calls/);
  assert.doesNotMatch(declined.confirmations[0]!, /\b24\b/);

  const fake = fakePi(true, "fixture-luna", root);
  let starts = 0, cancelled = 0;
  let finish!: (value: Awaited<SweRebenchControlHandle["result"]>) => void;
  const result = new Promise<Awaited<SweRebenchControlHandle["result"]>>(resolve => { finish = resolve; });
  chungus(fake.pi, { startBenchmark: () => { throw new Error("must not start inference"); },
    startControls: options => {
      starts++;
      assert.deepEqual([options.release, options.runs], [join(root, "release"), join(root, "results")]);
      options.onStage("1/6 · fixture · baseline · settled");
      return { directory: "/fixture/controls", result, cancel: () => { cancelled++; } };
    } });
  await fake.handlers.get("chungus")!("benchmark swe-rebench controls", fake.ctx);
  await fake.handlers.get("chungus-benchmark")!("swe-rebench controls", fake.ctx);
  assert.equal(starts, 1);
  assert.ok(fake.widgets.some(lines => lines.some(line => line.includes("1/6"))));
  await fake.handlers.get("chungus-cancel")!("", fake.ctx);
  assert.equal(cancelled, 1);
  const checks = [{ kind: "baseline", agent: "nop", expected: "fail", grade: "ungraded" }, { kind: "reference", agent: "oracle", expected: "pass", grade: "ungraded" }];
  finish({ cancelled: true, interrupted: true, audit: {
    dataset: "fixture/dataset", revision: "fixture-r1", sourceTreeSha256: "a".repeat(64),
    scopeSha256: "b".repeat(64), complete: false, controlTasks: 3, receipts: 1, validTasks: 0, liveReady: false,
    tasks: ["a", "b", "c"].map(id => ({ id, valid: false, checks })),
  } } as unknown as Awaited<SweRebenchControlHandle["result"]>);
  await result;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.match(fake.notifications.at(-1)!, /0\/3 tasks passed both controls; 1\/6 native receipts\. Partial control run; No inference started/);
  assert.equal(fake.entries.length, 0);
});

test("control progress takes its total from the controls helper, not a fixed receipt count", () => {
  const line = (row: Record<string, unknown>) => "CHUNGUS_CONTROL " + JSON.stringify(row);
  assert.equal(controlProgress(line({ done: 1, total: 6, task: "t", kind: "baseline", state: "settled" })), "1/6 · t · baseline · settled");
  assert.equal(controlProgress(line({ done: 3, total: 200, task: "t", kind: "reference", state: "running" })), "3/200 · t · reference · running");
  assert.equal(controlProgress(line({ done: 1, total: 0, task: "t", kind: "baseline", state: "settled" })), undefined);
  assert.equal(controlProgress("CHUNGUS_CONTROL not json"), undefined);
  assert.equal(controlProgress("ordinary output"), undefined);
});

test("readiness reports an unknown training cutoff instead of refusing", async t => {
  const fake = fakePi(true, "fixture-luna", await settingsFolder(t, { review: "reviewed" }));
  let selectedCutoff: unknown = "unset";
  chungus(fake.pi, {
    inspectSweRebench: async () => ({ bytes: Buffer.from("fixture"), revision: "fixture-r1", tasks: 5, sourceTreeSha256: "a".repeat(64),
      offlineDeclared: 4, dateEligible: {}, workspace: { controlCandidates: 2, metadataCompatible: 2, incompatible: 0, unknown: 0,
        additionalCompatible: 0, compatibleRepositories: 1, audited: 2 } }),
    reviewSweRebench: async (_directory, selected) => {
      selectedCutoff = selected.cutoff;
      return { eligible: [{}], publishedTasks: 5, attempts: 8, nominalUsd: 1, blockers: [],
        notes: ["No training cutoff is known for openai/fixture-luna."] } as unknown as Awaited<ReturnType<typeof reviewSweRebenchDirectory>>;
    } });
  await fake.handlers.get("chungus")!("benchmark swe-rebench", fake.ctx);
  assert.equal(selectedCutoff, undefined);
  assert.match(fake.notifications.at(-1)!, /1\/5 eligible[\s\S]*No training cutoff is known for openai\/fixture-luna/);
});

test("readiness reports incompatible tasks without preventing assessment of a preregistered compatible subset", async t => {
  const fake = fakePi(true, "fixture-luna", await settingsFolder(t, { review: "reviewed" }));
  let reviews = 0;
  chungus(fake.pi, {
    startBenchmark: () => { throw new Error("must not start inference"); },
    reviewSweRebench: async () => { reviews++; throw Object.assign(new Error("no review"), { code: "ENOENT" }); },
    inspectSweRebench: async () => ({ bytes: Buffer.from("fixture"), revision: "2026-07-r4", tasks: 111,
      sourceTreeSha256: "a".repeat(64), offlineDeclared: 108, dateEligible: { "openai/gpt-6-luna": 74 },
      workspace: { controlCandidates: 24, metadataCompatible: 3, incompatible: 21, unknown: 0, additionalCompatible: 1, compatibleRepositories: 3, audited: 30 } }),
  });
  await fake.handlers.get("chungus")!("benchmark swe-rebench", fake.ctx);
  assert.equal(reviews, 1);
  assert.match(fake.notifications.at(-1)!, /3\/24 control tasks/);
  assert.equal(fake.confirmations.length, 0);
});

test("the benchmark runs the model and thinking level selected in Pi and fetches only the keys it needs", async () => {
  const requests: string[] = [];
  const registry = fixtureRegistry(requests);
  const model = registry.find("fixture-lab", "coder")!;
  const plain = await resolveHarborSelection(registry, model, "high", []);
  assert.deepEqual(plain, { model: "fixture-lab/coder", thinking: "high", hosts: ["inference.fixture-lab.test"], keyEnv: "FIXTURE_LAB_KEY",
    decisionModels: [], keys: { FIXTURE_LAB_KEY: "saved-lab-key" } });
  assert.deepEqual(requests, ["fixture-lab"]);
  assert.deepEqual(selectionArgs(plain), ["--model", "fixture-lab/coder", "--thinking", "high",
    "--allowed-host", "inference.fixture-lab.test", "--key-env", "FIXTURE_LAB_KEY"]);

  requests.length = 0;
  const ranked = await resolveHarborSelection(registry, model, "high", fixtureSelection.decisionModels);
  assert.deepEqual([ranked.hosts, ranked.decisionKeyEnv, ranked.keys], [["inference.fixture-lab.test", "decisions.fixture.test"],
    "FIXTURE_DECISION_KEY", { FIXTURE_LAB_KEY: "saved-lab-key", FIXTURE_DECISION_KEY: "saved-decision-key" }]);
  assert.deepEqual(requests, ["fixture-lab", "fixture-decisions"]);
  assert.deepEqual(selectionArgs(ranked), selectionFlags);

  requests.length = 0;
  const same = await resolveHarborSelection(registry, model, "high", [{ mode: "chat-json", provider: "fixture-lab", id: "small" }]);
  assert.deepEqual([same.hosts, same.decisionKeyEnv, same.keys],
    [["inference.fixture-lab.test"], "FIXTURE_LAB_KEY", { FIXTURE_LAB_KEY: "saved-lab-key" }]);
  assert.deepEqual(requests, ["fixture-lab"]);

  await assert.rejects(resolveHarborSelection(registry, registry.find("fixture-nokey", "m")!, "high", []),
    /No API key for fixture-nokey.*\/login.*Nothing started/);
  await assert.rejects(resolveHarborSelection(registry, model, "high", [{ mode: "native-classifier", provider: "fixture-decisions", id: "missing" }]),
    /fixture-decisions\/missing is not in Pi's catalog/);
  await assert.rejects(resolveHarborSelection(registry, model, "high", [...fixtureSelection.decisionModels,
    { mode: "chat-json", provider: "fixture-other", id: "judge" }]), /more than one provider/);
});

test("the key environment variable is the one Pi's own resolver reads the API key from", async () => {
  const registry = { ...fixtureRegistry(),
    getProvider(provider: string) {
      if (provider === "fixture-bearer") return { id: provider, auth: { apiKey: { name: "bearer", async resolve({ ctx }: { ctx: { env(name: string): Promise<string | undefined> } }) {
        const token = await ctx.env("FIXTURE_AUTH_TOKEN");
        if (token) return { auth: { headers: { Authorization: `Bearer ${token}` } } };
        const key = await ctx.env("FIXTURE_BEARER_API_KEY");
        return key ? { auth: { apiKey: key } } : undefined;
      } } } };
      if (provider === "fixture-ambient") return { id: provider, auth: { apiKey: { name: "ambient", async resolve() { return { auth: {} }; } } } };
      return undefined;
    },
    async getApiKeyForProvider() { return "saved"; } };
  const model = (provider: string) => ({ provider, id: "m", baseUrl: "https://fixture.test" });
  assert.equal((await resolveHarborSelection(registry, model("fixture-bearer"), "low", [])).keyEnv, "FIXTURE_BEARER_API_KEY");
  await assert.rejects(resolveHarborSelection(registry, model("fixture-ambient"), "low", []), /environment variable/);
  await assert.rejects(resolveHarborSelection(registry, { ...model("fixture-bearer"), baseUrl: "" }, "low", []), /base URL/);
});

test("the full benchmark prepares, asks with the exact trial count, runs controls, and only then spends", async () => {
  const phases: { phase: string; args: readonly string[]; env: NodeJS.ProcessEnv }[] = [];
  const asked: unknown[] = [];
  const options = { directory: "/fixture/run", settings: benchmarkSettings, version: "baseline",
    environment: { PATH: "/fixture", OTHER_SECRET: "must-not-forward", FIXTURE_LAB_KEY: "ambient" }, selection: fixtureSelection,
    signal: new AbortController().signal, onStage() {},
    confirm: async (plan: unknown) => { asked.push(plan); return true; },
    run: async (phase: string, args: readonly string[], env: NodeJS.ProcessEnv) => {
      phases.push({ phase, args, env });
      return phase === "prepare" ? JSON.stringify({ tasks: 24, conditions: 21, attempts: 2, trials: 1008 }) : "";
    } };
  assert.equal(await runHarborBenchmarkPhases(options), "finished");
  assert.deepEqual(phases.map(({ phase }) => phase), ["prepare", "controls", "live"]);
  assert.deepEqual(asked, [{ tasks: 24, conditions: 21, attempts: 2, trials: 1008 }]);
  assert.deepEqual(phases[0]!.args, ["--output", "/fixture/run", "--settings", "/fixture/settings.json", "--release", "/fixture/release",
    "--version", "baseline", "--attempts", "2", "--parallel", "4", "--setup", "standard", "--setup", "task-driven", "--task", "t1",
    ...selectionFlags]);
  assert.deepEqual(phases[1]!.args, ["--output", "/fixture/run", "--parallel", "4"]);
  assert.deepEqual(phases[2]!.args, ["--output", "/fixture/run", "--parallel", "4", "--confirm-live", ...selectionFlags]);
  for (const { phase, env } of phases) {
    assert.equal(env.FIXTURE_LAB_KEY, phase === "live" ? "lab-key" : undefined);
    assert.equal(env.FIXTURE_DECISION_KEY, phase === "live" ? "decision-key" : undefined);
    assert.equal(env.OTHER_SECRET, undefined);
  }
  phases.length = 0;
  assert.equal(await runHarborBenchmarkPhases({ ...options, confirm: async () => false }), "declined");
  assert.deepEqual(phases.map(({ phase }) => phase), ["prepare"]);
});

test("the full benchmark command reads its options from the benchmark settings file and flags override them", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chungus-full-settings-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const setups = [{ id: "standard", mode: "pi-standard" }, { id: "task-driven", mode: "pi-task-driven" }];
  await writeFile(join(root, ".chungus-benchmark.json"), json({ release: "release", setups }));
  await writeFile(join(root, "other.json"), json({ release: "/elsewhere", output: "/runs", setups, attempts: 5, parallel: 6, tasks: ["x"] }));
  const launch = async (command: string, cwd = root) => {
    const fake = fakePi(true, "coder", cwd, "fixture-lab");
    const started: Record<string, any>[] = [];
    chungus(fake.pi, { startBenchmarkFull: options => {
      started.push(options);
      return { directory: "/fixture/full", result: new Promise(() => {}), cancel() {} };
    } });
    await fake.handlers.get("chungus")!(command, fake.ctx);
    return { started, notifications: fake.notifications };
  };
  const plain = await launch("benchmark swe-rebench full");
  assert.equal(plain.started.length, 1);
  const settings = plain.started[0]!.settings;
  assert.deepEqual([settings.file, settings.release, settings.output, settings.attempts, settings.parallel, settings.tasks],
    [join(root, ".chungus-benchmark.json"), join(root, "release"), join(root, "runs"), 3, 12, undefined]);
  assert.deepEqual(settings.setups.map((setup: { id: string }) => setup.id), ["standard", "task-driven"]);
  assert.deepEqual(plain.started[0]!.selection, { model: "fixture-lab/coder", thinking: "medium", hosts: ["inference.fixture-lab.test"],
    keyEnv: "FIXTURE_LAB_KEY", decisionModels: [], keys: { FIXTURE_LAB_KEY: "saved-lab-key" } });
  assert.match(String(plain.started[0]!.version), /^chungus-/);
  const custom = await launch("benchmark swe-rebench full --settings other.json --attempts 1 --parallel 8 --version baseline " +
    "--setup task-driven --task one --task two --release rel");
  const chosen = custom.started[0]!.settings;
  assert.deepEqual([chosen.attempts, chosen.parallel, chosen.release, chosen.output, chosen.tasks, custom.started[0]!.version],
    [1, 8, join(root, "rel"), "/runs", ["one", "two"], "baseline"]);
  assert.deepEqual(chosen.setups.map((setup: { id: string }) => setup.id), ["task-driven"]);
  const invalid = await launch("benchmark swe-rebench full --attempts 0");
  assert.equal(invalid.started.length, 0);
  assert.match(invalid.notifications.at(-1)!, /--attempts/);
  const missing = await launch("benchmark swe-rebench full", join(root, "elsewhere"));
  assert.equal(missing.started.length, 0);
  assert.match(missing.notifications.at(-1)!, /No benchmark settings file/);
});

test("the full benchmark confirms the selected model and fetches a decision key only when a chosen setup uses one", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chungus-full-decision-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "ranked.json"), json({ research: { decision: { mode: "native-classifier",
    model: { provider: "fixture-decisions", id: "ranker" } } } }));
  await writeFile(join(root, ".chungus-benchmark.json"), json({ release: "release",
    setups: [{ id: "standard", mode: "pi-standard" }, { id: "ranked", mode: "pi-task-driven", config: "ranked.json" }] }));
  const run = async (command: string) => {
    const requests: string[] = [];
    const fake = fakePi(true, "coder", root, "fixture-lab", requests);
    const started: Record<string, any>[] = [];
    chungus(fake.pi, { startBenchmarkFull: options => {
      started.push(options);
      void options.confirm({ tasks: 2, conditions: 3, attempts: 1, trials: 6 });
      return { directory: "/fixture/full", result: new Promise(() => {}), cancel() {} };
    } });
    await fake.handlers.get("chungus")!(command, fake.ctx);
    await new Promise<void>(resolve => setImmediate(resolve));
    return { requests, started, confirmations: fake.confirmations };
  };
  const both = await run("benchmark swe-rebench full");
  assert.deepEqual(both.requests, ["fixture-lab", "fixture-decisions"]);
  assert.deepEqual(both.started[0]!.selection.keys, { FIXTURE_LAB_KEY: "saved-lab-key", FIXTURE_DECISION_KEY: "saved-decision-key" });
  assert.match(both.confirmations[0]!, /Model: fixture-lab\/coder · medium · decision model fixture-decisions\/ranker/);
  assert.doesNotMatch(both.confirmations[0]!, /luna|jev|openai|typesafe/i);
  const standard = await run("benchmark swe-rebench full --setup standard");
  assert.deepEqual(standard.requests, ["fixture-lab"]);
  assert.match(standard.confirmations[0]!, /Model: fixture-lab\/coder · medium\n/);
  const nokey = fakePi(true, "m", root, "fixture-nokey");
  chungus(nokey.pi, { startBenchmarkFull: () => { throw new Error("must not start without a key"); } });
  await nokey.handlers.get("chungus")!("benchmark swe-rebench full", nokey.ctx);
  assert.match(nokey.notifications.at(-1)!, /No API key for fixture-nokey/);
  const unselected = fakePi(true, "m", root);
  (unselected.ctx as { model?: unknown }).model = undefined;
  chungus(unselected.pi, { startBenchmarkFull: () => { throw new Error("must not start without a model"); } });
  await unselected.handlers.get("chungus")!("benchmark swe-rebench full", unselected.ctx);
  assert.match(unselected.notifications.at(-1)!, /selected model/);
});

test("resume without a directory looks for the latest prepared run in the settings' output folder", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chungus-resume-settings-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, ".chungus-benchmark.json"), json({ release: "release", output: "results", setups: [{ id: "standard", mode: "pi-standard" }] }));
  const fake = fakePi(true, "gpt-6-luna", root);
  let started: { directory?: string; runs?: string } | undefined;
  chungus(fake.pi, { startBenchmarkResume: async options => {
    started = options;
    return { directory: "/fixture/run", result: new Promise(() => {}), cancel() {} };
  } });
  await fake.handlers.get("chungus")!("benchmark swe-rebench resume", fake.ctx);
  assert.deepEqual([started?.directory, started?.runs], [undefined, join(root, "results")]);

  const runs = join(root, "results");
  assert.equal(await latestHarborRun(runs), undefined);
  for (const name of ["older", "newer", "unprepared"]) await mkdir(join(runs, name), { recursive: true });
  await writeFile(join(runs, "older", "plan.json"), "{}");
  await new Promise(resolve => setTimeout(resolve, 20));
  await writeFile(join(runs, "newer", "plan.json"), "{}");
  assert.equal(await latestHarborRun(runs), join(runs, "newer"));
});

test("helper processes stream lines, report their exit, and stop on cancellation", async () => {
  const node = process.execPath, cwd = process.cwd(), env = { PATH: process.env.PATH };
  const out: string[] = [], err: string[] = [];
  const exit = await runHelper(node, ["-e", "process.stdout.write('one\\r\\ntwo\\n'); console.error('warn'); process.stdout.write('{\"tail\":1}'); process.exitCode = 3"],
    { cwd, env, signal: new AbortController().signal, launchMessage: "fixture", onStdout: line => out.push(line), onStderr: line => err.push(line) });
  assert.deepEqual(out, ["one", "two", '{"tail":1}'], "the unterminated last line is delivered too");
  assert.deepEqual(err, ["warn"]);
  assert.deepEqual([exit.code, exit.lastLine, exit.stderrTail.trim()], [3, '{"tail":1}', "warn"]);

  await assert.rejects(runHelper("/nonexistent/helper", [], { cwd, env, signal: new AbortController().signal, launchMessage: "Could not start fixture" }),
    /^Error: Could not start fixture/);

  const controller = new AbortController();
  const running = runHelper(node, ["-e", "process.on('SIGTERM', () => { console.log('cleaned up'); process.exit(0); }); console.log('ready'); setInterval(() => {}, 1000)"],
    { cwd, env, signal: controller.signal, launchMessage: "fixture", onStdout: line => { if (line === "ready") controller.abort(new Error("cancelled")); } });
  await assert.rejects(running, /cancelled/);
  const kept = await runHelper(node, ["-e", "process.on('SIGTERM', () => process.exit(0)); console.log('ready'); setInterval(() => {}, 1000)"],
    { cwd, env, signal: AbortSignal.abort(new Error("already")), launchMessage: "fixture", rejectOnAbort: false });
  assert.ok("code" in kept, "a caller that audits partial results gets the exit instead of a rejection");
});

test("a failing progress display cannot hang or crash a helper run", async () => {
  // Progress reaches the Pi UI; the UI must never affect a benchmark.
  const exit = await runHelper(process.execPath, ["-e", "console.log('first'); process.stdout.write('unterminated')"],
    { cwd: process.cwd(), env: { PATH: process.env.PATH }, signal: new AbortController().signal, launchMessage: "fixture",
      onStdout() { throw new Error("UI is gone"); }, onStderr() { throw new Error("UI is gone"); } });
  assert.deepEqual([exit.code, exit.lastLine], [0, "unterminated"]);
});

test("a malformed preparation plan stops before confirmation or any spend", async () => {
  for (const reply of ["warning: something else", JSON.stringify({ tasks: 24 }), JSON.stringify({ tasks: 24, conditions: 21, attempts: 3, trials: 5 })]) {
    const phases: string[] = [];
    let asked = false;
    await assert.rejects(runHarborBenchmarkPhases({ directory: "/fixture/run", settings: benchmarkSettings, version: "v",
      environment: {}, selection: fixtureSelection, signal: new AbortController().signal, onStage() {},
      confirm: async () => { asked = true; return true; },
      run: async phase => { phases.push(phase); return reply; } }), /did not report a valid plan/);
    assert.deepEqual([phases, asked], [["prepare"], false]);
  }
});

test("resume checks the frozen implementation and paid count before running only live", async () => {
  const phases: { phase: string; args: readonly string[]; env: NodeJS.ProcessEnv }[] = [];
  const asked: unknown[] = [];
  const frozen = { version: "baseline", parallel: 9, remaining: 14, model: "fixture-lab/coder", thinking: "high",
    decisionModels: fixtureSelection.decisionModels };
  const selecting: unknown[] = [];
  const options = { directory: "/fixture/run", resume: true as const, environment: { FIXTURE_LAB_KEY: "ambient" },
    selected: { model: "fixture-lab/coder", thinking: "high" },
    select: async (decisionModels: unknown) => { selecting.push(decisionModels); return fixtureSelection; },
    signal: new AbortController().signal, onStage() {},
    confirm: async (plan: unknown) => { asked.push(plan); return true; },
    run: async (phase: string, args: readonly string[], env: NodeJS.ProcessEnv) => {
      phases.push({ phase, args, env });
      return JSON.stringify(frozen);
    } };
  assert.equal(await runHarborBenchmarkPhases(options), "finished");
  assert.deepEqual(phases.map(({ phase }) => phase), ["resume", "live"]);
  assert.deepEqual(asked, [frozen]);
  assert.deepEqual(selecting, [fixtureSelection.decisionModels], "the frozen setups' decision models choose the keys");
  assert.equal(phases[0]!.env.FIXTURE_LAB_KEY, undefined);
  assert.equal(phases[1]!.env.FIXTURE_LAB_KEY, "lab-key");
  assert.deepEqual(phases[1]!.args, ["--output", "/fixture/run", "--parallel", "9", "--confirm-live", ...selectionFlags]);
  phases.length = 0;
  await runHarborBenchmarkPhases({ ...options, parallel: 2 });
  assert.equal(phases[1]!.args[3], "2");

  // A benchmark prepared with another model or thinking level is not resumed with the current selection.
  for (const selected of [{ model: "fixture-other/coder", thinking: "high" }, { model: "fixture-lab/coder", thinking: "low" }]) {
    const before: number = asked.length;
    await assert.rejects(runHarborBenchmarkPhases({ ...options, selected }), /prepared with fixture-lab\/coder · high/);
    assert.equal(asked.length, before);
  }

  const count = asked.length;
  await assert.rejects(runHarborBenchmarkPhases({ ...options, run: async phase => {
    assert.equal(phase, "resume");
    throw new Error("The implementation changed since preparation");
  } }), /implementation changed/);
  assert.equal(asked.length, count);
  phases.length = 0;
  assert.equal(await runHarborBenchmarkPhases({ ...options, confirm: async () => false }), "declined");
  assert.deepEqual(phases.map(({ phase }) => phase), ["resume"]);
});

test("the Pi resume command accepts a quoted directory and confirms the pending trials", async () => {
  const requests: string[] = [];
  const fake = fakePi(true, "coder", "/fixture", "fixture-lab", requests);
  let started: { directory?: string; parallel?: number; selected?: unknown } | undefined;
  let selection: unknown;
  chungus(fake.pi, { startBenchmarkResume: async options => {
    started = options;
    selection = await options.select(fixtureSelection.decisionModels);
    const ok = await options.confirm({ version: "frozen", parallel: 6, remaining: 7, model: "fixture-lab/coder", thinking: "medium" });
    assert.equal(ok, true);
    return { directory: "/fixture/full run", result: new Promise(() => {}), cancel() {} };
  } });
  await fake.handlers.get("chungus")!('benchmark swe-rebench resume "/fixture/full run" --parallel 6', fake.ctx);
  assert.equal(started?.directory, "/fixture/full run");
  assert.equal(started?.parallel, 6);
  assert.deepEqual(started?.selected, { model: "fixture-lab/coder", thinking: "medium" });
  assert.deepEqual(requests, ["fixture-lab", "fixture-decisions"]);
  assert.deepEqual((selection as { keys: unknown }).keys, { FIXTURE_LAB_KEY: "saved-lab-key", FIXTURE_DECISION_KEY: "saved-decision-key" });
  assert.match(fake.confirmations[0]!, /Model: fixture-lab\/coder · medium/);
  assert.match(fake.confirmations[0]!, /7 remaining trials, 6 at a time/);
});

test("retry-errors prepares a separate selection and spends only against its confirmed digest", async () => {
  const digest = "a".repeat(64), phases: string[] = [];
  await runHarborBenchmarkPhases({ resume: true, retrySource: "/original", directory: "/retry",
    environment: {}, selected: { model: "fixture-lab/coder", thinking: "high" }, select: async () => fixtureSelection,
    signal: new AbortController().signal, onStage() {}, confirm: async plan => plan.remaining === 10,
    async run(phase, args, env) {
      phases.push(phase);
      if (phase === "prepare-retry") {
        assert.deepEqual(args, ["--output", "/retry", "--source", "/original"]);
        assert.equal(env.FIXTURE_LAB_KEY, undefined);
        return JSON.stringify({ version: "frozen", parallel: 12, selected: 10, remaining: 10, selectionSha256: digest,
          model: "fixture-lab/coder", thinking: "high" });
      }
      assert.equal(phase, "live");
      assert.ok(args.includes(digest)); assert.ok(args.includes("--selection-sha256"));
      return "";
    } });
  assert.deepEqual(phases, ["prepare-retry", "live"]);
  const fake = fakePi(true, "coder", "/fixture", "fixture-lab");
  let selected = false;
  chungus(fake.pi, { startBenchmarkResume: async options => {
    selected = options.retryErrors === true && options.directory === "/original";
    await options.confirm({ version: "frozen", parallel: 6, remaining: 10, model: "fixture-lab/coder", thinking: "medium" });
    return { directory: "/retry", result: new Promise(() => {}), cancel() {} };
  } });
  await fake.handlers.get("chungus")!("benchmark swe-rebench retry-errors /original --parallel 6", fake.ctx);
  assert.equal(selected, true);
  assert.match(fake.confirmations[0]!, /10.*confirmed/i);
});

test("the Docker watchdog interrupts a running helper only after consecutive failures", async () => {
  let markReady!: () => void;
  const ready = new Promise<void>(resolve => { markReady = resolve; });
  let probes = 0;
  await assert.rejects(runWithHarborDockerWatch(AbortSignal.timeout(3000), signal =>
    runHelper(process.execPath, ["-e", "console.log('ready'); setInterval(() => {}, 1000)"], {
      cwd: process.cwd(), env: {}, signal, isolatedProcessGroup: true, launchMessage: "fixture helper",
      onStdout: markReady,
    }), async () => {
      await ready;
      if (++probes !== 2) throw new Error("Docker unreachable");
    }, 1), /Benchmark paused because Docker stopped responding/);
  assert.equal(probes, 4, "a successful check clears the previous failure");
});

test("resuming interrupted controls confirms the live upper bound and runs controls without provider keys", async () => {
  const phases: string[] = [];
  const options = {
    directory: "/fixture/run", resume: true as const, selected: { model: "fixture-lab/coder", thinking: "high" },
    select: async () => fixtureSelection, environment: {}, signal: new AbortController().signal, onStage() {},
    confirm: async (plan: unknown) => {
      assert.deepEqual(plan, { version: "frozen", parallel: 4, remaining: 12, controlsPending: true, model: "fixture-lab/coder", thinking: "high" });
      return true;
    },
    run: async (phase: string, _args: readonly string[], env: NodeJS.ProcessEnv) => {
      phases.push(phase);
      assert.equal(env.FIXTURE_LAB_KEY, phase === "live" ? "lab-key" : undefined);
      assert.equal(env.FIXTURE_DECISION_KEY, phase === "live" ? "decision-key" : undefined);
      return JSON.stringify({ version: "frozen", parallel: 4, remaining: 12, controlsPending: true, model: "fixture-lab/coder", thinking: "high" });
    },
  };
  assert.equal(await runHarborBenchmarkPhases(options), "finished");
  assert.deepEqual(phases, ["resume", "controls", "live"]);
  phases.length = 0;
  assert.equal(await runHarborBenchmarkPhases({ ...options, confirm: async () => false }), "declined");
  assert.deepEqual(phases, ["resume"]);
});

test("failed controls stop the paid phase and run cleanup without model credentials", async () => {
  const phases: string[] = [];
  await assert.rejects(runHarborBenchmarkPhases({
    directory: "/fixture/run", settings: benchmarkSettings, version: "v",
    environment: {}, selection: fixtureSelection, signal: new AbortController().signal,
    onStage() {}, confirm: async () => true,
    run: async (phase, _args, env, signal) => {
      phases.push(phase);
      assert.equal(env.FIXTURE_LAB_KEY, undefined);
      assert.equal(env.FIXTURE_DECISION_KEY, undefined);
      assert.equal(signal.aborted, false);
      if (phase === "controls") throw new Error("Docker subnet pool exhausted");
      return '{"tasks":24,"conditions":6,"attempts":1,"trials":144}';
    },
  }), /Docker subnet pool exhausted/);
  assert.deepEqual(phases, ["prepare", "controls", "cleanup"]);
});

test("the shelved map has no benchmark flags", async () => {
  for (const flag of ["--map-builder none", "--map-variant plain", "--map-maintainer openai/luna", "--map-maintainer-thinking low",
    "--handoff-tokens 2048", "--all-conditions"]) {
    const fake = fakePi(true, "gpt-6-luna");
    chungus(fake.pi, { startBenchmarkFull: () => { throw new Error(`${flag} must not start a benchmark`); } });
    await fake.handlers.get("chungus")!(`benchmark swe-rebench full ${flag}`, fake.ctx);
    assert.equal(fake.confirmations.length, 0);
    assert.match(fake.notifications.at(-1)!, /^Use \/chungus benchmark swe-rebench full/);
    assert.doesNotMatch(fake.notifications.at(-1)!, /map|handoff|all-conditions/);
  }
});

test("the Harbor agent configuration requires an in-trial map builder for mapped arms", () => {
  const directory = "/fixture/run";
  const build = { repository: "fixture/repo", builder: "openai/gpt-6-luna" };
  const mapped = { research: { systemControl: { localize: true, variant: "plain", handoffTokens: 768 },
    decision: { mode: "native-classifier", model: { provider: "typesafe", id: "jev-latest" } } } };
  const policy = benchmarkConfig(mapped, directory, undefined, build).research?.systemControl;
  assert.deepEqual(policy?.build, { repository: build.repository, builder: { provider: "openai", id: "gpt-6-luna" } });
  assert.equal(policy?.handoffTokens, 768);
  assert.throws(() => benchmarkConfig(mapped, directory), /in-trial builder/);
  assert.throws(() => benchmarkConfig({}, directory, undefined, build), /in-trial builder/);
  assert.throws(() => benchmarkConfig(mapped, directory, undefined, { ...build, builder: "other/model" }), /OpenAI provider/);
  assert.throws(() => benchmarkConfig({ research: {
    scheduler: { earlyStop: true }, decision: mapped.research.decision,
  } }, directory), /requires reviewed public checks/);
});
