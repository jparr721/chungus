import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import chungus from "../extensions/index.ts";
import { benchmarkDescription, benchmarkSettingsFile, checkReleaseIdentity, decisionModelsOf, describeHarborBenchmark,
  frozenKeys, harborPython, harborRunner, latestHarborRun, preparationEnvironment, resolveHarborSelection, selectionArgs,
  runHarborBenchmarkPhases, runHelper, runWithHarborDockerWatch } from "../extensions/native-benchmark.ts";
import type { BenchmarkDescription, HarborBenchmarkResume } from "../extensions/native-benchmark.ts";
import type { reviewSweRebenchDirectory } from "../research/round2/benchmark/swe-rebench-review.ts";

const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
/** What the runner's `setups` phase reports for a fixture settings file. */
function described(changes: Partial<BenchmarkDescription> = {}): BenchmarkDescription {
  return { benchmark: "swe-rebench", settings: "/fixture/settings.json", release: "/fixture/release", runs: "/fixture/runs", review: null, cutoffs: {},
    setups: [{ id: "pi", decisionModel: null }, { id: "pi-standard", decisionModel: null }], tasks: 2, attempts: 3, parallel: 4, trials: 12,
    ...changes };
}
const ranked = { id: "pi-task-driven_ranked", decisionModel: { mode: "native-classifier" as const, provider: "fixture-decisions", id: "ranker" } };

test("native preparation does not forward API credentials", () => {
  assert.deepEqual(preparationEnvironment({ PATH: "/bin", HOME: "/tmp/example", OPENAI_API_KEY: "fake", ANTHROPIC_API_KEY: "fake",
    PI_CODING_AGENT_DIR: "/private/agent", DOCKER_CONTEXT: "local" }), { PATH: "/bin", HOME: "/tmp/example", DOCKER_CONTEXT: "local" });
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
/** What the runner's resume phase reports of the frozen selection. */
const frozenSelection = { model: "fixture-lab/coder", thinking: "high", keyEnv: "FIXTURE_LAB_KEY", decisionKeyEnv: "FIXTURE_DECISION_KEY",
  decisionModels: ["fixture-decisions/ranker"] };
const selectionFlags = ["--model", "fixture-lab/coder", "--thinking", "high", "--allow-host", "inference.fixture-lab.test",
  "--allow-host", "decisions.fixture.test", "--key-env", "FIXTURE_LAB_KEY", "--decision-key-env", "FIXTURE_DECISION_KEY"];

/** A temporary folder holding a default benchmark settings file. Only the runner reads it. */
async function settingsFolder(t: { after(fn: () => Promise<void>): void }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chungus-benchmark-folder-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, ".chungus-benchmark.json"), json({ attempts: 1 }));
  return root;
}

function fakePi(approve: boolean, model = "fixture-luna", cwd = "/fixture", provider = "openai", keyRequests: string[] = []) {
  const handlers = new Map<string, (raw: string, ctx: ExtensionCommandContext) => Promise<void>>();
  const confirmations: string[] = [], titles: string[] = [], notifications: string[] = [], widgets: string[][] = [], entries: unknown[] = [];
  const pi = {
    registerCommand(name: string, options: { handler: (raw: string, ctx: ExtensionCommandContext) => Promise<void> }) { handlers.set(name, options.handler); },
    on() {}, getThinkingLevel() { return "medium"; }, appendEntry(_name: string, entry: unknown) { entries.push(entry); },
  } as unknown as ExtensionAPI;
  const ctx = { hasUI: true, cwd, thinkingLevel: "medium", model: { provider, id: model, baseUrl: fixtureProviders[provider]?.baseUrl },
    modelRegistry: fixtureRegistry(keyRequests),
    ui: { confirm: async (title: string, value: string) => { titles.push(title); confirmations.push(value); return approve; },
      notify(value: string) { notifications.push(value); }, setStatus() {}, setWidget(_key: string, lines?: string[]) { if (lines) widgets.push(lines); } },
  } as unknown as ExtensionCommandContext;
  return { pi, ctx, handlers, confirmations, titles, notifications, widgets, entries };
}

test("there is no one-task paired diagnostic command; one task runs through the benchmark's task filter", async () => {
  const fake = fakePi(true, "gpt-6-luna");
  chungus(fake.pi, { startBenchmarkFull: () => { throw new Error("must not start"); },
    startBenchmarkResume: () => { throw new Error("must not start"); } });
  await fake.handlers.get("chungus")!("benchmark run", fake.ctx);
  assert.equal(fake.confirmations.length, 0);
  assert.equal(fake.notifications.at(-1)!,
    "Use /chungus benchmark full|controls|resume|review [--settings FILE]. The settings file says which benchmark runs.");
});

test("SWE-rebench readiness reads the release, review folder and cutoffs from the runner and cannot dispatch inference", async t => {
  const root = await settingsFolder(t);
  const fake = fakePi(true, "fixture-luna", root);
  let reviewed = 0, inspected = "";
  const asked: (string | undefined)[] = [];
  chungus(fake.pi, { describeBenchmark: async settings => { asked.push(settings);
      return described({ release: join(root, "release"), review: join(root, "reviewed"), cutoffs: { "openai/fixture-luna": "2026-05-18" } }); },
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
  assert.deepEqual(asked, [join(root, ".chungus-benchmark.json")]);
  assert.equal(inspected, join(root, "release"));
  assert.equal(reviewed, 1);
  assert.equal(fake.confirmations.length, 0);
  assert.match(fake.notifications.at(-1)!, /Inspected 5 real tasks .* in fixture-r1.*No paid attempts started/);

  const unset = fakePi(true, "fixture-luna", await settingsFolder(t));
  chungus(unset.pi, { describeBenchmark: async () => described(), inspectSweRebench: async () => ({ bytes: Buffer.from("fixture"), revision: "fixture-r1", tasks: 5,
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

test("readiness reports an unknown training cutoff instead of refusing", async t => {
  const fake = fakePi(true, "fixture-luna", await settingsFolder(t));
  let selectedCutoff: unknown = "unset";
  chungus(fake.pi, { describeBenchmark: async () => described({ review: "/fixture/reviewed" }),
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
  const fake = fakePi(true, "fixture-luna", await settingsFolder(t));
  let reviews = 0;
  chungus(fake.pi, { describeBenchmark: async () => described({ review: "/fixture/reviewed" }),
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
    "--allow-host", "inference.fixture-lab.test", "--key-env", "FIXTURE_LAB_KEY"]);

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
});

test("a resumed run gets each key under the variable name its plan froze, and only the keys it needs", async () => {
  const requests: string[] = [];
  const registry = fixtureRegistry(requests);
  const frozen: HarborBenchmarkResume = { version: "v", parallel: 2, remaining: 3, model: "fixture-lab/coder", thinking: "high",
    keyEnv: "FROZEN_LAB", decisionKeyEnv: "FROZEN_DECISIONS", decisionModels: ["fixture-decisions/ranker"] };
  assert.deepEqual(await frozenKeys(registry, frozen), { FROZEN_LAB: "saved-lab-key", FROZEN_DECISIONS: "saved-decision-key" });
  assert.deepEqual(requests, ["fixture-lab", "fixture-decisions"]);
  requests.length = 0;
  assert.deepEqual(await frozenKeys(registry, { ...frozen, decisionModels: [] }), { FROZEN_LAB: "saved-lab-key" });
  assert.deepEqual(requests, ["fixture-lab"]);
  await assert.rejects(frozenKeys(registry, { ...frozen, decisionKeyEnv: "FROZEN_LAB" }),
    /fixture-lab and fixture-decisions read different keys from FROZEN_LAB/);
  await assert.rejects(frozenKeys(registry, { ...frozen, model: "fixture-nokey/m" }), /No API key for fixture-nokey/);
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

// 24 tasks, 16 of them with a reference solution: 24 nop and 16 oracle controls.
const preparedPlan = { tasks: 24, setups: 21, attempts: 2, parallel: 4, trials: 1008, controls: 40 };

test("the full benchmark prepares, asks with the exact trial count, runs controls, and only then spends", async () => {
  const phases: { phase: string; args: readonly string[]; env: NodeJS.ProcessEnv }[] = [];
  const asked: unknown[] = [], stages: string[] = [];
  const options = { directory: "/fixture/run", settings: "/fixture/settings.json", version: "baseline",
    environment: { PATH: "/fixture", OTHER_SECRET: "must-not-forward", FIXTURE_LAB_KEY: "ambient" }, selection: fixtureSelection,
    signal: new AbortController().signal, onStage(line: string) { stages.push(line); },
    confirm: async (plan: unknown) => { asked.push(plan); return true; },
    run: async (phase: string, args: readonly string[], env: NodeJS.ProcessEnv) => {
      phases.push({ phase, args, env });
      return phase === "prepare" ? JSON.stringify(preparedPlan) : "";
    } };
  assert.equal(await runHarborBenchmarkPhases(options), "finished");
  assert.deepEqual(phases.map(({ phase }) => phase), ["prepare", "controls", "live"]);
  assert.deepEqual(asked, [preparedPlan]);
  // The runner's own CLI: the settings file, the version and the selection; every other choice is in the settings file.
  assert.deepEqual(phases[0]!.args, ["--output", "/fixture/run", "--settings", "/fixture/settings.json", "--version", "baseline",
    ...selectionFlags]);
  assert.deepEqual(phases[1]!.args, ["--output", "/fixture/run", "--parallel", "4"]);
  assert.deepEqual(phases[2]!.args, ["--output", "/fixture/run", "--parallel", "4", "--confirm-live"]);
  assert.ok(stages.includes("Running the official controls: 40 no-model trials on 24 tasks"), stages.join("\n"));
  for (const { phase, args, env } of phases) {
    assert.equal(env.FIXTURE_LAB_KEY, phase === "live" ? "lab-key" : undefined);
    assert.equal(env.FIXTURE_DECISION_KEY, phase === "live" ? "decision-key" : undefined);
    assert.equal(env.OTHER_SECRET, undefined);
    assert.ok(!args.some(arg => Object.values(fixtureSelection.keys).includes(arg)), "keys are never arguments");
  }
  phases.length = 0;
  assert.equal(await runHarborBenchmarkPhases({ ...options, confirm: async () => false }), "declined");
  assert.deepEqual(phases.map(({ phase }) => phase), ["prepare"]);

  // Without a settings file the runner uses its defaults; --parallel overrides the plan's trials at a time.
  phases.length = 0; asked.length = 0;
  const { settings: _unused, ...defaults } = options;
  assert.equal(await runHarborBenchmarkPhases({ ...defaults, parallel: 7 }), "finished");
  assert.deepEqual(phases[0]!.args.slice(0, 4), ["--output", "/fixture/run", "--version", "baseline"]);
  assert.deepEqual(asked, [{ ...preparedPlan, parallel: 7 }]);
  assert.deepEqual([phases[1]!.args, phases[2]!.args], [["--output", "/fixture/run", "--parallel", "7"],
    ["--output", "/fixture/run", "--parallel", "7", "--confirm-live"]]);
});

test("controls prepare a run and run only the no-model controls, so resume can continue it", async t => {
  const phases: { phase: string; args: readonly string[]; env: NodeJS.ProcessEnv }[] = [];
  const asked: unknown[] = [];
  const options = { directory: "/fixture/run", settings: "/fixture/settings.json", version: "baseline", controlsOnly: true as const,
    environment: { PATH: "/fixture", FIXTURE_LAB_KEY: "ambient" }, selection: fixtureSelection,
    signal: new AbortController().signal, onStage() {},
    confirm: async (plan: unknown) => { asked.push(plan); return true; },
    run: async (phase: string, args: readonly string[], env: NodeJS.ProcessEnv) => {
      phases.push({ phase, args, env });
      return phase === "prepare" ? JSON.stringify(preparedPlan) : "";
    } };
  assert.equal(await runHarborBenchmarkPhases(options), "controls");
  assert.deepEqual(phases.map(({ phase }) => phase), ["prepare", "controls"]);
  assert.deepEqual(asked, [preparedPlan]);
  for (const { env, args } of phases) {
    assert.equal(env.FIXTURE_LAB_KEY, undefined);
    assert.equal(env.FIXTURE_DECISION_KEY, undefined);
    assert.ok(!args.some(arg => Object.values(fixtureSelection.keys).includes(arg)), "keys are never arguments");
  }

  // The Pi command runs the same path, asking about the controls only. Controls need no key, so a provider
  // without a Pi login can run them; the full benchmark still fetches its keys.
  const root = await settingsFolder(t);
  const keyRequests: string[] = [];
  const fake = fakePi(true, "m", root, "fixture-nokey", keyRequests);
  const started: Record<string, any>[] = [];
  chungus(fake.pi, { describeBenchmark: async () => described(), startBenchmarkFull: options => {
    started.push(options);
    void options.confirm({ tasks: 2, setups: 3, attempts: 1, parallel: 5, trials: 6, controls: 3 });
    return { directory: "/fixture/controls", result: new Promise(() => {}), cancel() {} };
  } });
  await fake.handlers.get("chungus")!("benchmark controls", fake.ctx);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual([started.length, started[0]!.controlsOnly, started[0]!.selection.keyEnv, started[0]!.selection.keys],
    [1, true, "FIXTURE_NOKEY_KEY", {}]);
  assert.deepEqual(keyRequests, [], "controls fetch no key");
  assert.deepEqual(fake.titles, ["Run the swe-rebench no-model controls?"]);
  assert.match(fake.confirmations[0]!, /\n3 official no-model controls on 2 tasks, 5 at a time\.\nResume continues this run with paid trials\.$/);
  const full = fakePi(true, "m", root, "fixture-nokey", keyRequests);
  chungus(full.pi, { describeBenchmark: async () => described(), startBenchmarkFull: () => { throw new Error("must not start without a key"); } });
  await full.handlers.get("chungus")!("benchmark full", full.ctx);
  assert.deepEqual(keyRequests, ["fixture-nokey"]);
  assert.match(full.notifications.at(-1)!, /No API key for fixture-nokey/);
});

test("a finished run is recorded as a benchmark, or as benchmark controls when only the controls ran", async t => {
  const root = await settingsFolder(t);
  const fake = fakePi(true, "coder", root, "fixture-lab");
  const finished = (directory: string, report: string) => ({ directory, result: Promise.resolve({ report }), cancel() {} });
  chungus(fake.pi, { describeBenchmark: async () => described(),
    startBenchmarkFull: options => finished(options.controlsOnly ? "/fixture/controls" : "/fixture/full",
      options.controlsOnly ? "/fixture/controls/controls.json" : "/fixture/full/report.html"),
    startBenchmarkResume: async () => finished("/fixture/resumed", "/fixture/resumed/report.html") });
  for (const command of ["benchmark full", "benchmark controls", "benchmark resume /fixture/resumed"]) {
    await fake.handlers.get("chungus")!(command, fake.ctx);
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  assert.deepEqual(fake.entries, [
    { output: "/fixture/full", report: "/fixture/full/report.html", kind: "benchmark" },
    { output: "/fixture/controls", report: "/fixture/controls/controls.json", kind: "benchmark-controls" },
    { output: "/fixture/resumed", report: "/fixture/resumed/report.html", kind: "benchmark" },
  ]);
});

test("the full benchmark passes the settings file it finds to the runner and creates the run in the runner's runs folder", async t => {
  const root = await settingsFolder(t);
  await writeFile(join(root, "other.json"), json({ attempts: 5 }));
  const launch = async (command: string, cwd = root, describe = async () => described({ runs: join(root, "results") })) => {
    const fake = fakePi(true, "coder", cwd, "fixture-lab");
    const started: Record<string, any>[] = [], asked: (string | undefined)[] = [];
    chungus(fake.pi, { describeBenchmark: async settings => { asked.push(settings); return describe(); },
      startBenchmarkFull: options => {
        started.push(options);
        return { directory: "/fixture/full", result: new Promise(() => {}), cancel() {} };
      } });
    await fake.handlers.get("chungus")!(command, fake.ctx);
    return { started, asked, notifications: fake.notifications };
  };
  const plain = await launch("benchmark full");
  assert.deepEqual(plain.asked, [join(root, ".chungus-benchmark.json")]);
  assert.equal(plain.started.length, 1);
  assert.deepEqual([plain.started[0]!.settings, plain.started[0]!.runs, plain.started[0]!.parallel],
    [join(root, ".chungus-benchmark.json"), join(root, "results"), undefined]);
  assert.deepEqual(plain.started[0]!.selection, { model: "fixture-lab/coder", thinking: "medium", hosts: ["inference.fixture-lab.test"],
    keyEnv: "FIXTURE_LAB_KEY", decisionModels: [], keys: { FIXTURE_LAB_KEY: "saved-lab-key" } });
  assert.match(String(plain.started[0]!.version), /^chungus-/);

  const custom = await launch("benchmark full --settings other.json --parallel 8 --version baseline");
  assert.deepEqual(custom.asked, [join(root, "other.json")]);
  assert.deepEqual([custom.started[0]!.settings, custom.started[0]!.parallel, custom.started[0]!.version], [join(root, "other.json"), 8, "baseline"]);

  // Without a settings file in Pi's folder the runner uses its own defaults.
  const elsewhere = join(root, "elsewhere");
  await mkdir(elsewhere);
  const defaults = await launch("benchmark full", elsewhere);
  assert.deepEqual(defaults.asked, [undefined]);
  assert.equal(defaults.started[0]!.settings, undefined);

  // Every other choice belongs in the settings file, which only the runner reads.
  for (const flags of ["--attempts 1", "--setup pi", "--task one", "--release rel", "--parallel 0", "--version ../x"]) {
    const refused = await launch(`benchmark full ${flags}`);
    assert.deepEqual([refused.started.length, refused.asked.length], [0, 0], flags);
    assert.match(refused.notifications.at(-1)!, /^Use \/chungus benchmark full \[--settings FILE\] \[--parallel N\] \[--version LABEL\]/);
  }
  const refused = await launch("benchmark full", root, async () => { throw new Error("The benchmark settings were refused: Unknown benchmark setting output"); });
  assert.equal(refused.started.length, 0);
  assert.match(refused.notifications.at(-1)!, /Unknown benchmark setting output/);
});

test("the full benchmark confirms what the runner reports and fetches a decision key only when a setup uses one", async t => {
  const root = await settingsFolder(t);
  const run = async (description: BenchmarkDescription) => {
    const requests: string[] = [];
    const fake = fakePi(true, "coder", root, "fixture-lab", requests);
    const started: Record<string, any>[] = [];
    chungus(fake.pi, { describeBenchmark: async () => description, startBenchmarkFull: options => {
      started.push(options);
      void options.confirm({ tasks: 2, setups: 3, attempts: 1, parallel: 5, trials: 6, controls: 3 });
      return { directory: "/fixture/full", result: new Promise(() => {}), cancel() {} };
    } });
    await fake.handlers.get("chungus")!("benchmark full", fake.ctx);
    await new Promise<void>(resolve => setImmediate(resolve));
    return { requests, started, confirmations: fake.confirmations, titles: fake.titles };
  };
  const both = await run(described({ setups: [{ id: "pi", decisionModel: null }, ranked, { ...ranked, id: "pi-standard_ranked" }], trials: 18 }));
  assert.deepEqual(both.requests, ["fixture-lab", "fixture-decisions"]);
  assert.deepEqual(both.titles, ["Run the full swe-rebench benchmark?"], "the title names the benchmark the settings run");
  assert.deepEqual(both.started[0]!.selection.hosts, ["inference.fixture-lab.test", "decisions.fixture.test"]);
  assert.deepEqual(both.started[0]!.selection.keys, { FIXTURE_LAB_KEY: "saved-lab-key", FIXTURE_DECISION_KEY: "saved-decision-key" });
  assert.match(both.confirmations[0]!, /Model: fixture-lab\/coder · medium · decision model fixture-decisions\/ranker\n/);
  assert.match(both.confirmations[0]!, /Settings: \/fixture\/settings\.json\nRelease: \/fixture\/release\nSetups: pi, pi-task-driven_ranked, pi-standard_ranked\n/);
  assert.ok(both.confirmations[0]!.includes("2 tasks × 3 setups × 1 attempts = 6 trials, 5 at a time.\nFirst, 3 official no-model " +
    "controls run (each task as given must score 0, and its reference solution, when it has one, must score 1); "), both.confirmations[0]);
  assert.doesNotMatch(both.confirmations[0]!, /luna|jev|openai|typesafe|configurations/i);
  const standard = await run(described());
  assert.deepEqual(standard.requests, ["fixture-lab"]);
  assert.match(standard.confirmations[0]!, /Model: fixture-lab\/coder · medium\n/);
  const nokey = fakePi(true, "m", root, "fixture-nokey");
  chungus(nokey.pi, { describeBenchmark: async () => described(), startBenchmarkFull: () => { throw new Error("must not start without a key"); } });
  await nokey.handlers.get("chungus")!("benchmark full", nokey.ctx);
  assert.match(nokey.notifications.at(-1)!, /No API key for fixture-nokey/);
  const unselected = fakePi(true, "m", root);
  (unselected.ctx as { model?: unknown }).model = undefined;
  chungus(unselected.pi, { startBenchmarkFull: () => { throw new Error("must not start without a model"); } });
  await unselected.handlers.get("chungus")!("benchmark full", unselected.ctx);
  assert.match(unselected.notifications.at(-1)!, /selected model/);
});

test("resume without a directory looks for the latest prepared run in the runner's runs folder", async t => {
  const root = await settingsFolder(t);
  const fake = fakePi(true, "gpt-6-luna", root);
  let started: { directory?: string; runs?: string } | undefined;
  const asked: (string | undefined)[] = [];
  chungus(fake.pi, { describeBenchmark: async settings => { asked.push(settings); return described({ runs: join(root, "results") }); },
    startBenchmarkResume: async options => {
      started = options;
      return { directory: "/fixture/run", result: new Promise(() => {}), cancel() {} };
    } });
  await fake.handlers.get("chungus")!("benchmark resume", fake.ctx);
  assert.deepEqual(asked, [join(root, ".chungus-benchmark.json")]);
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
});

test("a failing progress display cannot hang or crash a helper run", async () => {
  // Progress reaches the Pi UI; the UI must never affect a benchmark.
  const exit = await runHelper(process.execPath, ["-e", "console.log('first'); process.stdout.write('unterminated')"],
    { cwd: process.cwd(), env: { PATH: process.env.PATH }, signal: new AbortController().signal, launchMessage: "fixture",
      onStdout() { throw new Error("UI is gone"); }, onStderr() { throw new Error("UI is gone"); } });
  assert.deepEqual([exit.code, exit.lastLine], [0, "unterminated"]);
});

test("a malformed preparation plan stops before confirmation or any spend", async () => {
  for (const reply of ["warning: something else", JSON.stringify({ tasks: 24 }), JSON.stringify({ ...preparedPlan, trials: 5 }),
    JSON.stringify({ tasks: 24, conditions: 21, attempts: 2, parallel: 4, trials: 1008 }), JSON.stringify({ ...preparedPlan, parallel: 0 }),
    // Each task runs one control, or two with a reference solution.
    JSON.stringify({ ...preparedPlan, controls: undefined }), JSON.stringify({ ...preparedPlan, controls: 23 }),
    JSON.stringify({ ...preparedPlan, controls: 49 })]) {
    const phases: string[] = [];
    let asked = false;
    await assert.rejects(runHarborBenchmarkPhases({ directory: "/fixture/run", settings: "/fixture/settings.json", version: "v",
      environment: {}, selection: fixtureSelection, signal: new AbortController().signal, onStage() {},
      confirm: async () => { asked = true; return true; },
      run: async phase => { phases.push(phase); return reply; } }), /did not report a valid plan/);
    assert.deepEqual([phases, asked], [["prepare"], false]);
  }
});

test("resume checks the frozen implementation and paid count before running only live", async () => {
  const phases: { phase: string; args: readonly string[]; env: NodeJS.ProcessEnv }[] = [];
  const asked: unknown[] = [];
  const frozen = { version: "baseline", parallel: 9, remaining: 14, ...frozenSelection };
  const keyed: unknown[] = [];
  const options = { directory: "/fixture/run", resume: true as const, environment: { FIXTURE_LAB_KEY: "ambient" },
    selected: { model: "fixture-lab/coder", thinking: "high" },
    keys: async (plan: unknown) => { keyed.push(plan); return fixtureSelection.keys; },
    signal: new AbortController().signal, onStage() {},
    confirm: async (plan: unknown) => { asked.push(plan); return true; },
    run: async (phase: string, args: readonly string[], env: NodeJS.ProcessEnv) => {
      phases.push({ phase, args, env });
      return JSON.stringify(frozen);
    } };
  assert.equal(await runHarborBenchmarkPhases(options), "finished");
  assert.deepEqual(phases.map(({ phase }) => phase), ["resume", "live"]);
  assert.deepEqual(asked, [frozen]);
  assert.deepEqual(keyed, [frozen], "the frozen plan says which keys live reads, and under which names");
  assert.equal(phases[0]!.env.FIXTURE_LAB_KEY, undefined);
  assert.equal(phases[1]!.env.FIXTURE_LAB_KEY, "lab-key");
  assert.deepEqual(phases[1]!.args, ["--output", "/fixture/run", "--parallel", "9", "--confirm-live"]);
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

  // A reply without the frozen selection is not trusted.
  for (const { keyEnv: _key, ...partial } of [frozen]) {
    await assert.rejects(runHarborBenchmarkPhases({ ...options, run: async () => JSON.stringify(partial) }), /did not report a valid plan/);
  }
  await assert.rejects(runHarborBenchmarkPhases({ ...options, run: async () => JSON.stringify({ ...frozen, decisionKeyEnv: null }) }),
    /did not report a valid plan/);
});

test("the Pi resume command accepts a quoted directory and confirms the pending trials", async () => {
  const requests: string[] = [];
  const fake = fakePi(true, "coder", "/fixture", "fixture-lab", requests);
  let started: { directory?: string; parallel?: number; selected?: unknown } | undefined;
  let keys: unknown;
  chungus(fake.pi, { describeBenchmark: async () => { throw new Error("a named run needs no settings"); },
    startBenchmarkResume: async options => {
      started = options;
      const plan = { version: "frozen", parallel: 6, remaining: 7, ...frozenSelection, thinking: "medium" };
      keys = await options.keys(plan);
      assert.equal(await options.confirm(plan), true);
      return { directory: "/fixture/full run", result: new Promise(() => {}), cancel() {} };
    } });
  await fake.handlers.get("chungus")!('benchmark resume "/fixture/full run" --parallel 6', fake.ctx);
  assert.equal(started?.directory, "/fixture/full run");
  assert.equal(started?.parallel, 6);
  assert.deepEqual(started?.selected, { model: "fixture-lab/coder", thinking: "medium" });
  assert.deepEqual(requests, ["fixture-lab", "fixture-decisions"]);
  assert.deepEqual(keys, { FIXTURE_LAB_KEY: "saved-lab-key", FIXTURE_DECISION_KEY: "saved-decision-key" });
  assert.match(fake.confirmations[0]!, /Model: fixture-lab\/coder · medium/);
  assert.match(fake.confirmations[0]!, /7 remaining trials, 6 at a time/);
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
  const frozen = { version: "frozen", parallel: 4, remaining: 12, controlsPending: true, ...frozenSelection };
  const options = {
    directory: "/fixture/run", resume: true as const, selected: { model: "fixture-lab/coder", thinking: "high" },
    keys: async () => fixtureSelection.keys, environment: {}, signal: new AbortController().signal, onStage() {},
    confirm: async (plan: unknown) => {
      assert.deepEqual(plan, frozen);
      return true;
    },
    run: async (phase: string, _args: readonly string[], env: NodeJS.ProcessEnv) => {
      phases.push(phase);
      assert.equal(env.FIXTURE_LAB_KEY, phase === "live" ? "lab-key" : undefined);
      assert.equal(env.FIXTURE_DECISION_KEY, phase === "live" ? "decision-key" : undefined);
      return JSON.stringify(frozen);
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
    directory: "/fixture/run", settings: "/fixture/settings.json", version: "v",
    environment: {}, selection: fixtureSelection, signal: new AbortController().signal,
    onStage() {}, confirm: async () => true,
    run: async (phase, _args, env, signal) => {
      phases.push(phase);
      assert.equal(env.FIXTURE_LAB_KEY, undefined);
      assert.equal(env.FIXTURE_DECISION_KEY, undefined);
      assert.equal(signal.aborted, false);
      if (phase === "controls") throw new Error("Docker subnet pool exhausted");
      return '{"tasks":24,"setups":6,"attempts":1,"parallel":12,"trials":144,"controls":48}';
    },
  }), /Docker subnet pool exhausted/);
  assert.deepEqual(phases, ["prepare", "controls", "cleanup"]);
});

test("the full benchmark refuses a flag it does not have and shows its usage", async () => {
  for (const flag of ["--all-conditions", "--attempts 3"]) {
    const fake = fakePi(true, "gpt-6-luna");
    chungus(fake.pi, { startBenchmarkFull: () => { throw new Error(`${flag} must not start a benchmark`); } });
    await fake.handlers.get("chungus")!(`benchmark full ${flag}`, fake.ctx);
    assert.equal(fake.confirmations.length, 0);
    assert.match(fake.notifications.at(-1)!, /^Use \/chungus benchmark full/);
  }
});

test("a command uses --settings FILE, else the default settings file in Pi's folder if there is one, else the runner's defaults", async t => {
  const root = await settingsFolder(t);
  assert.equal(benchmarkSettingsFile(root), join(root, ".chungus-benchmark.json"));
  assert.equal(benchmarkSettingsFile(root, "other.json"), join(root, "other.json"));
  assert.equal(benchmarkSettingsFile(root, "/elsewhere/b.json"), "/elsewhere/b.json");
  assert.equal(benchmarkSettingsFile(join(root, "empty")), undefined);
});

test("the runner's setups reply is checked before anything starts, and decision models are listed once", () => {
  const reply = { benchmark: "swe-rebench", settings: "/s.json", release: "/release", runs: "/runs", review: null, cutoffs: { "acme/big": "2026-05-18" },
    setups: [{ id: "pi", agent: "pi", mode: null, settings: null, decisionModel: null, decisionMode: null },
      { id: "a", agent: "chungus", mode: "pi-task-driven", settings: "/a.json", decisionModel: "ns/acme/ranker", decisionMode: "native-classifier" },
      { id: "b", agent: "chungus", mode: "pi-standard", settings: "/a.json", decisionModel: "ns/acme/ranker", decisionMode: "native-classifier" }],
    decisionModels: ["ns/acme/ranker"], tasks: 2, attempts: 3, parallel: 4, trials: 18 };
  const description = benchmarkDescription(JSON.stringify(reply));
  assert.deepEqual([description.benchmark, description.runs, description.review, description.cutoffs, description.setups.map(setup => setup.id)],
    ["swe-rebench", "/runs", null, { "acme/big": "2026-05-18" }, ["pi", "a", "b"]]);
  assert.deepEqual(decisionModelsOf(description), [{ mode: "native-classifier", provider: "ns", id: "acme/ranker" }]);
  for (const changed of [{ benchmark: "" }, { benchmark: undefined }, { runs: "" }, { review: 3 }, { cutoffs: [] }, { cutoffs: { big: "2026-05-18" } }, { trials: 17 }, { setups: [] },
    { setups: [{ id: "x", decisionModel: "acme/ranker", decisionMode: null }] }, { setups: [{ id: "x", decisionModel: null, decisionMode: "chat-json" }] },
    { tasks: 0 }, { conditions: 3, setups: undefined }])
    assert.throws(() => benchmarkDescription(JSON.stringify({ ...reply, ...changed })), /did not describe the benchmark settings/, JSON.stringify(changed));
  assert.throws(() => benchmarkDescription("warning: not json"), /did not describe/);
});

/** The interpreter of the Harbor installed on PATH, or undefined to skip a contract test. */
async function installedHarbor(t: { skip(message: string): void }) {
  const python = await harborPython().catch(() => undefined);
  if (!python) t.skip("Harbor is not installed on PATH");
  return python;
}

test("contract: the real runner's setups reply is what the extension reads", async t => {
  if (!await installedHarbor(t)) return;
  const root = await settingsFolder(t);
  await writeFile(join(root, "cohort.json"), json({ schemaVersion: 1, dataset: "d", revision: "r", sourceTreeSha256: "0".repeat(64),
    networkMode: "no-network", tasks: [{ id: "a" }, { id: "b" }] }));
  await writeFile(join(root, "ranked.json"), json({ research: { decision: { mode: "native-classifier", model: { provider: "acme", id: "ranker" } } } }));
  await writeFile(join(root, "bench.json"), json({ cohort: "cohort.json", release: "release", runs: "runs", review: "reviewed",
    cutoffs: { "acme/big": "2026-05-18" }, attempts: 2, parallel: 5,
    setups: [{ id: "pi", agent: "pi" }, { mode: "pi-task-driven", settings: "ranked.json" }] }));
  const description = await describeHarborBenchmark(join(root, "bench.json"));
  assert.deepEqual(description, { benchmark: "swe-rebench", settings: join(root, "bench.json"), release: join(root, "release"), runs: join(root, "runs"),
    review: join(root, "reviewed"), cutoffs: { "acme/big": "2026-05-18" },
    setups: [{ id: "pi", decisionModel: null }, { id: "pi-task-driven_ranked", decisionModel: { mode: "native-classifier", provider: "acme", id: "ranker" } }],
    tasks: 2, attempts: 2, parallel: 5, trials: 8 });
  const defaults = await describeHarborBenchmark();
  assert.equal(defaults.settings, join(harborRunner().root, "research/round2/benchmark/harbor-benchmark.json"));
  assert.ok(defaults.setups.some(setup => setup.id === "pi"));
  await writeFile(join(root, "old.json"), json({ output: "runs" }));
  await assert.rejects(describeHarborBenchmark(join(root, "old.json")), /^Error: The benchmark settings were refused: Unknown benchmark setting output$/);
});

test("contract: the real runner's argument parser accepts every command the extension sends", async t => {
  const python = await installedHarbor(t);
  if (!python) return;
  const commands: string[][] = [];
  const run = (reply: string) => async (phase: string, args: readonly string[]) => { commands.push([phase, ...args]); return phase === "cleanup" ? "" : reply; };
  const base = { directory: "/fixture/run", environment: {}, signal: new AbortController().signal, onStage() {}, confirm: async () => true };
  await runHarborBenchmarkPhases({ ...base, settings: "/fixture/settings.json", version: "baseline", parallel: 3, selection: fixtureSelection,
    run: run(JSON.stringify(preparedPlan)) });
  const { decisionKeyEnv: _unused, ...plain } = fixtureSelection;
  await runHarborBenchmarkPhases({ ...base, version: "v", selection: { ...plain, decisionModels: [] }, run: run(JSON.stringify(preparedPlan)) });
  const frozen = JSON.stringify({ version: "v", parallel: 2, remaining: 1, controlsPending: true, ...frozenSelection });
  await runHarborBenchmarkPhases({ ...base, resume: true, selected: { model: "fixture-lab/coder", thinking: "high" },
    keys: async () => ({}), run: run(frozen) });
  await runHarborBenchmarkPhases({ ...base, resume: true, selected: { model: "fixture-lab/coder", thinking: "high" }, keys: async () => ({}),
    run: run(JSON.stringify({ version: "v", parallel: 2, remaining: 0, ...frozenSelection })) });
  await assert.rejects(runHarborBenchmarkPhases({ ...base, version: "v", selection: fixtureSelection, run: async (phase, args) => {
    commands.push([phase, ...args]);
    if (phase === "live") throw new Error("stopped");
    return phase === "prepare" ? JSON.stringify(preparedPlan) : "";
  } }), /stopped/);
  assert.deepEqual([...new Set(commands.map(([phase]) => phase))].sort(), ["cleanup", "controls", "live", "prepare", "report", "resume"]);
  const check = "import json, sys\nsys.path.insert(0, sys.argv[1])\nimport harbor_benchmark\n" +
    "for argv in json.loads(sys.argv[2]):\n    harbor_benchmark.parser().parse_args(argv)\nprint('ok')";
  const { stdout } = await promisify(execFile)(python, ["-B", "-c", check, join(harborRunner().root, "research/round2/benchmark"),
    JSON.stringify(commands)], { env: preparationEnvironment(), encoding: "utf8" });
  assert.equal(stdout.trim(), "ok");
});
