import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import chungus from "../extensions/index.ts";
import { benchmarkAssets, HARBOR_DIAGNOSTIC, LCB_SMOKE, preparationEnvironment, validatePreparedSmoke, runHarborDiagnosticPhases, runHarborBenchmarkPhases, runHelper, runWithHarborDockerWatch } from "../extensions/native-benchmark.ts";
import type { NativeBenchmarkHandle, SweRebenchControlHandle, HarborDiagnosticHandle } from "../extensions/native-benchmark.ts";
import { prepare } from "../research/round2/benchmark/prepare.ts";
import { sha256 } from "../src/storage/runs.ts";
import { benchmarkConfig } from "../src/harbor-diagnostic.ts";

const dataset = "livecodebench/code_generation_lite:v6-smoke-sliced";
const revision = "0fe84c3912ea0c4d4a78037083943e8f0c4dd505:test6.jsonl:bb4c364f71921c4495a6ad15abe1a927350b720009f4933e2e71f8af0f6fd1f5";
const ids = ["abc393_b", "abc394_b", "abc394_c", "abc396_c", "abc399_c"];
const image = `python@sha256:${"b".repeat(64)}`;
const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";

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

function fakePi(approve: boolean, model = "fixture-luna") {
  const handlers = new Map<string, (raw: string, ctx: ExtensionCommandContext) => Promise<void>>();
  const confirmations: string[] = [], notifications: string[] = [], widgets: string[][] = [], entries: unknown[] = [];
  const pi = {
    registerCommand(name: string, options: { handler: (raw: string, ctx: ExtensionCommandContext) => Promise<void> }) { handlers.set(name, options.handler); },
    on() {}, getThinkingLevel() { return "medium"; }, appendEntry(_name: string, entry: unknown) { entries.push(entry); },
  } as unknown as ExtensionAPI;
  const ctx = { hasUI: true, cwd: "/fixture", thinkingLevel: "medium", model: { provider: "openai", id: model },
    modelRegistry: { streamSimple() { throw new Error("offline fixture must not make model requests"); },
      async getApiKeyForProvider(provider: string) { return provider === "openai" ? "saved-login-key" : provider === "typesafe" ? "saved-typesafe-key" : undefined; } },
    ui: { confirm: async (_title: string, value: string) => { confirmations.push(value); return approve; },
      notify(value: string) { notifications.push(value); }, setStatus() {}, setWidget(_key: string, lines?: string[]) { if (lines) widgets.push(lines); } },
  } as unknown as ExtensionCommandContext;
  return { pi, ctx, handlers, confirmations, notifications, widgets, entries };
}

test("interactive Pi launches a paired diagnostic only after validated model selection and explicit consent", async () => {
  const wrongModel = fakePi(true);
  chungus(wrongModel.pi, { startDiagnostic: () => { throw new Error("unexpected dispatch"); } });
  await wrongModel.handlers.get("chungus")!("benchmark swe-rebench run", wrongModel.ctx);
  assert.match(wrongModel.notifications.at(-1)!, /Select that model/);
  assert.equal(wrongModel.confirmations.length, 0);
  const declined = fakePi(false, "gpt-6-luna");
  chungus(declined.pi, { startDiagnostic: () => { throw new Error("unexpected dispatch"); } });
  await declined.handlers.get("chungus")!("benchmark swe-rebench run", declined.ctx);
  assert.equal(declined.confirmations.length, 1);
  assert.match(declined.confirmations[0]!, /no-model controls run first/);

  const fake = fakePi(true, "gpt-6-luna");
  let starts = 0, cancelled = 0;
  let finish!: (value: Awaited<HarborDiagnosticHandle["result"]>) => void;
  const result = new Promise<Awaited<HarborDiagnosticHandle["result"]>>(resolve => { finish = resolve; });
  chungus(fake.pi, { startDiagnostic: options => {
    starts++;
    assert.equal(options.calls, undefined);
    assert.equal(options.version, "fixture-version");
    // The key comes from Pi's own OpenAI login; no environment variable is needed.
    assert.equal(options.apiKey, "saved-login-key");
    options.onStage("Starting Harbor oracle");
    return { directory: "/fixture/diagnostic", result, cancel: () => { cancelled++; } };
  } });
  await fake.handlers.get("chungus")!("benchmark swe-rebench run --version fixture-version", fake.ctx);
  await fake.handlers.get("chungus")!("benchmark swe-rebench run", fake.ctx);
  assert.equal(starts, 1);
  assert.ok(fake.widgets.some(lines => lines.some(line => line.includes("Starting Harbor oracle"))));
  await fake.handlers.get("chungus-cancel")!("", fake.ctx);
  assert.equal(cancelled, 1);
  finish({ report: "/fixture/diagnostic/report.html" });
  await result;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(fake.entries.length, 1);
  assert.match(fake.notifications.at(-1)!, /report.html/);
});

test("Harbor phases run in order and only forward the configured key to live inference", async () => {
  const phases: string[] = [];
  const options = { directory: "/fixture/run", release: "/fixture/release", version: "fixture", calls: 20,
    environment: { PATH: "/fixture", OPENAI_API_KEY: "fixture-key", OTHER_SECRET: "must-not-forward" },
    signal: new AbortController().signal, onStage() {},
    run: async (phase: string, _args: readonly string[], env: NodeJS.ProcessEnv) => {
      phases.push(phase);
      assert.equal(env.OPENAI_API_KEY, phase === "live" ? "fixture-key" : undefined);
      assert.equal(env.OTHER_SECRET, undefined);
    },
  };
  await runHarborDiagnosticPhases(options);
  assert.deepEqual(phases, ["prepare", "controls", "live"]);
  const blocked: string[] = [];
  await assert.rejects(runHarborDiagnosticPhases({ ...options, run: async phase => {
    blocked.push(phase);
    if (phase === "controls") throw new Error("bad grader");
  } }), /bad grader/);
  assert.deepEqual(blocked, ["prepare", "controls"]);
  await assert.rejects(runHarborDiagnosticPhases({ ...options, environment: { PATH: "/fixture" },
    run: async () => { throw new Error("must not run"); } }), /API key/);
});

test("the paired diagnostic has no model-turn limit unless one is requested", async () => {
  const prepared: string[][] = [];
  const { calls: _calls, ...unlimited } = { directory: "/fixture/run", release: "/fixture/release", version: "fixture", calls: 20 };
  await runHarborDiagnosticPhases({ ...unlimited, environment: { PATH: "/fixture", OPENAI_API_KEY: "fixture-key" },
    signal: new AbortController().signal, onStage() {},
    run: async (phase, args) => { if (phase === "prepare") prepared.push([...args]); } });
  assert.equal(prepared.length, 1);
  assert.ok(!prepared[0]!.includes("--calls"), "no turn budget is frozen into the plan");
  assert.equal(HARBOR_DIAGNOSTIC.calls, undefined);
});

test("SWE-rebench command only checks reviewed readiness; missing corpus cannot dispatch or approve inference", async () => {
  const fake = fakePi(true);
  let reviewed = 0;
  chungus(fake.pi, { startBenchmark: () => { throw new Error("must not run the old benchmark"); },
    inspectSweRebench: async () => ({ bytes: Buffer.from("fixture"), revision: "2026-07-r4", tasks: 111,
      sourceTreeSha256: "a".repeat(64), offlineDeclared: 108, dateEligible: { "openai/gpt-6-luna": 74 },
      workspace: { controlCandidates: 24, metadataCompatible: 24, incompatible: 0, unknown: 0, additionalCompatible: 0, compatibleRepositories: 15, audited: 24 } }),
    reviewSweRebench: async (_directory, selected, snapshot) => {
      assert.equal(snapshot.toString(), "fixture");
      reviewed++;
      assert.equal(selected.id, "fixture-luna");
      throw Object.assign(new Error("missing inventory"), { code: "ENOENT" });
    } });
  await fake.handlers.get("chungus")!("benchmark swe-rebench", fake.ctx);
  assert.equal(reviewed, 1);
  assert.equal(fake.confirmations.length, 0);
  assert.match(fake.notifications.at(-1)!, /No paid attempts started/);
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

test("Harbor controls have one confirmation, independent progress and cancellation, and no model calls", async () => {
  const declined = fakePi(false);
  chungus(declined.pi, { startControls: () => { throw new Error("must not start without consent"); } });
  await declined.handlers.get("chungus")!("benchmark swe-rebench controls", declined.ctx);
  assert.equal(declined.confirmations.length, 1);
  assert.match(declined.confirmations[0]!, /No paid model calls/);

  const fake = fakePi(true);
  let starts = 0, cancelled = 0;
  let finish!: (value: Awaited<SweRebenchControlHandle["result"]>) => void;
  const result = new Promise<Awaited<SweRebenchControlHandle["result"]>>(resolve => { finish = resolve; });
  chungus(fake.pi, { startBenchmark: () => { throw new Error("must not start inference"); },
    startControls: options => {
      starts++;
      options.onStage("1/48 · fixture · baseline · settled");
      return { directory: "/fixture/controls", result, cancel: () => { cancelled++; } };
    } });
  await fake.handlers.get("chungus")!("benchmark swe-rebench controls", fake.ctx);
  await fake.handlers.get("chungus-benchmark")!("swe-rebench controls", fake.ctx);
  assert.equal(starts, 1);
  assert.ok(fake.widgets.some(lines => lines.some(line => line.includes("1/48"))));
  await fake.handlers.get("chungus-cancel")!("", fake.ctx);
  assert.equal(cancelled, 1);
  finish({ cancelled: true, interrupted: true, audit: {
    dataset: "ibragim-badertdinov/swe-rebench-07-2026", revision: "2026-07-r4", sourceTreeSha256: "a".repeat(64),
    scopeSha256: "b".repeat(64), complete: false, controlTasks: 24, receipts: 1, validTasks: 0, tasks: [], liveReady: false,
  } });
  await result;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.match(fake.notifications.at(-1)!, /Partial control run; No inference started/);
  assert.equal(fake.entries.length, 0);
});

test("readiness reports incompatible tasks without preventing assessment of a preregistered compatible subset", async () => {
  const fake = fakePi(true);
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

test("the full benchmark prepares, asks with the exact trial count, runs controls, and only then spends", async () => {
  const phases: { phase: string; args: readonly string[]; env: NodeJS.ProcessEnv }[] = [];
  const asked: unknown[] = [];
  const options = { directory: "/fixture/run", release: "/fixture/release", version: "baseline", attempts: 2, parallel: 4,
    environment: { PATH: "/fixture", OTHER_SECRET: "must-not-forward" }, openaiKey: "openai-key", decisionKey: "typesafe-key",
    signal: new AbortController().signal, onStage() {},
    confirm: async (plan: unknown) => { asked.push(plan); return true; },
    run: async (phase: string, args: readonly string[], env: NodeJS.ProcessEnv) => {
      phases.push({ phase, args, env });
      return phase === "prepare" ? JSON.stringify({ tasks: 24, conditions: 21, attempts: 2, trials: 1008 }) : "";
    } };
  assert.equal(await runHarborBenchmarkPhases(options), "finished");
  assert.deepEqual(phases.map(({ phase }) => phase), ["prepare", "controls", "live"]);
  assert.deepEqual(asked, [{ tasks: 24, conditions: 21, attempts: 2, trials: 1008 }]);
  assert.ok(phases[0]!.args.includes("--attempts") && phases[1]!.args.includes("--parallel") && phases[2]!.args.includes("--confirm-live"));
  for (const { phase, env } of phases) {
    assert.equal(env.OPENAI_API_KEY, phase === "live" ? "openai-key" : undefined);
    assert.equal(env.TYPESAFE_API_KEY, phase === "live" ? "typesafe-key" : undefined);
    assert.equal(env.OTHER_SECRET, undefined);
  }
  phases.length = 0;
  assert.equal(await runHarborBenchmarkPhases({ ...options, confirm: async () => false }), "declined");
  assert.deepEqual(phases.map(({ phase }) => phase), ["prepare"]);
  await assert.rejects(runHarborBenchmarkPhases({ ...options, decisionKey: undefined }), /TypeSafe/);
});

test("the full benchmark command runs with the chosen defaults, flags override them, and uses Pi's logins", async () => {
  const launch = async (command: string) => {
    const fake = fakePi(true, "gpt-6-luna");
    const started: Record<string, unknown>[] = [];
    chungus(fake.pi, { startBenchmarkFull: options => {
      started.push(options as unknown as Record<string, unknown>);
      return { directory: "/fixture/full", result: new Promise(() => {}), cancel() {} };
    } });
    await fake.handlers.get("chungus")!(command, fake.ctx);
    return { started, notifications: fake.notifications };
  };
  const plain = await launch("benchmark swe-rebench full");
  assert.equal(plain.started.length, 1);
  assert.deepEqual([plain.started[0]!.attempts, plain.started[0]!.parallel, plain.started[0]!.apiKey, plain.started[0]!.decisionKey],
    [3, 12, "saved-login-key", "saved-typesafe-key"]);
  assert.match(String(plain.started[0]!.version), /^chungus-/);
  const custom = await launch("benchmark swe-rebench full --attempts 1 --parallel 8 --version baseline");
  assert.deepEqual([custom.started[0]!.attempts, custom.started[0]!.parallel, custom.started[0]!.version], [1, 8, "baseline"]);
  const mapped = await launch("benchmark swe-rebench full --map-builder none --all-conditions --handoff-tokens 2048");
  assert.deepEqual(mapped.started[0]!.systemControl, { builder: "none", handoffTokens: 2048, allConditions: true });
  const invalid = await launch("benchmark swe-rebench full --attempts 0");
  assert.equal(invalid.started.length, 0);
  assert.match(invalid.notifications.at(-1)!, /--attempts/);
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
    await assert.rejects(runHarborBenchmarkPhases({ directory: "/fixture/run", release: "/fixture/release", version: "v", attempts: 3, parallel: 4,
      environment: {}, openaiKey: "k", decisionKey: "k", signal: new AbortController().signal, onStage() {},
      confirm: async () => { asked = true; return true; },
      run: async phase => { phases.push(phase); return reply; } }), /did not report a valid plan/);
    assert.deepEqual([phases, asked], [["prepare"], false]);
  }
});

test("resume checks the frozen implementation and paid count before running only live", async () => {
  const phases: { phase: string; args: readonly string[]; env: NodeJS.ProcessEnv }[] = [];
  const asked: unknown[] = [];
  const options = { directory: "/fixture/run", resume: true as const, environment: { OPENAI_API_KEY: "ambient" },
    openaiKey: "openai-key", decisionKey: "typesafe-key", signal: new AbortController().signal, onStage() {},
    confirm: async (plan: unknown) => { asked.push(plan); return true; },
    run: async (phase: string, args: readonly string[], env: NodeJS.ProcessEnv) => {
      phases.push({ phase, args, env });
      return JSON.stringify({ version: "baseline", parallel: 9, remaining: 14 });
    } };
  assert.equal(await runHarborBenchmarkPhases(options), "finished");
  assert.deepEqual(phases.map(({ phase }) => phase), ["resume", "live"]);
  assert.deepEqual(asked, [{ version: "baseline", parallel: 9, remaining: 14 }]);
  assert.equal(phases[0]!.env.OPENAI_API_KEY, undefined);
  assert.equal(phases[1]!.env.OPENAI_API_KEY, "openai-key");
  assert.deepEqual(phases[1]!.args, ["--output", "/fixture/run", "--parallel", "9", "--confirm-live"]);
  phases.length = 0;
  await runHarborBenchmarkPhases({ ...options, parallel: 2 });
  assert.equal(phases[1]!.args[3], "2");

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
  const fake = fakePi(true, "gpt-6-luna");
  let started: { directory?: string; parallel?: number } | undefined;
  chungus(fake.pi, { startBenchmarkResume: async options => {
    started = options;
    const ok = await options.confirm({ version: "frozen", parallel: 6, remaining: 7 });
    assert.equal(ok, true);
    return { directory: "/fixture/full run", result: new Promise(() => {}), cancel() {} };
  } });
  await fake.handlers.get("chungus")!('benchmark swe-rebench resume "/fixture/full run" --parallel 6', fake.ctx);
  assert.equal(started?.directory, "/fixture/full run");
  assert.equal(started?.parallel, 6);
  assert.match(fake.confirmations[0]!, /7 remaining trials, 6 at a time/);
});

test("retry-errors prepares a separate selection and spends only against its confirmed digest", async () => {
  const digest = "a".repeat(64), phases: string[] = [];
  await runHarborBenchmarkPhases({ resume: true, retrySource: "/original", directory: "/retry",
    environment: {}, openaiKey: "offline-openai", decisionKey: "offline-jev", signal: new AbortController().signal,
    onStage() {}, confirm: async plan => plan.remaining === 10,
    async run(phase, args, env) {
      phases.push(phase);
      if (phase === "prepare-retry") {
        assert.deepEqual(args, ["--output", "/retry", "--source", "/original"]);
        assert.equal(env.OPENAI_API_KEY, undefined);
        return JSON.stringify({ version: "frozen", parallel: 12, selected: 10, remaining: 10, selectionSha256: digest });
      }
      assert.equal(phase, "live");
      assert.ok(args.includes(digest)); assert.ok(args.includes("--selection-sha256"));
      return "";
    } });
  assert.deepEqual(phases, ["prepare-retry", "live"]);
  const fake = fakePi(true, "gpt-6-luna");
  let selected = false;
  chungus(fake.pi, { startBenchmarkResume: async options => {
    selected = options.retryErrors === true && options.directory === "/original";
    await options.confirm({ version: "frozen", parallel: 6, remaining: 10 });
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
    directory: "/fixture/run", resume: true as const, openaiKey: "openai-key", decisionKey: "jev-key",
    environment: {}, signal: new AbortController().signal, onStage() {},
    confirm: async (plan: unknown) => {
      assert.deepEqual(plan, { version: "frozen", parallel: 4, remaining: 12, controlsPending: true });
      return true;
    },
    run: async (phase: string, _args: readonly string[], env: NodeJS.ProcessEnv) => {
      phases.push(phase);
      assert.equal(env.OPENAI_API_KEY, phase === "live" ? "openai-key" : undefined);
      assert.equal(env.TYPESAFE_API_KEY, phase === "live" ? "jev-key" : undefined);
      return JSON.stringify({ version: "frozen", parallel: 4, remaining: 12, controlsPending: true });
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
    directory: "/fixture/run", release: "/fixture/release", version: "v", attempts: 1, parallel: 12,
    environment: {}, openaiKey: "openai-key", decisionKey: "jev-key", signal: new AbortController().signal,
    onStage() {}, confirm: async () => true,
    run: async (phase, _args, env, signal) => {
      phases.push(phase);
      assert.equal(env.OPENAI_API_KEY, undefined);
      assert.equal(env.TYPESAFE_API_KEY, undefined);
      assert.equal(signal.aborted, false);
      if (phase === "controls") throw new Error("Docker subnet pool exhausted");
      return '{"tasks":24,"conditions":6,"attempts":1,"trials":144}';
    },
  }), /Docker subnet pool exhausted/);
  assert.deepEqual(phases, ["prepare", "controls", "cleanup"]);
});

test("the map benchmark binds builder, selection, and maintenance during its no-model preparation", async () => {
  const phases: { phase: string; args: readonly string[]; env: NodeJS.ProcessEnv }[] = [];
  const outcome = await runHarborBenchmarkPhases({ directory: "/fixture/run", release: "/fixture/release",
    version: "mapped", attempts: 1, parallel: 2, openaiKey: "openai-key", decisionKey: "jev-key",
    environment: {}, signal: new AbortController().signal, onStage() {},
    systemControl: { builder: "openai/gpt-6.2-sol", variant: "criticality",
      handoffTokens: 2048, allConditions: true, maintain: { provider: "openai", id: "gpt-6-luna", thinkingLevel: "low" } },
    confirm: async plan => { assert.equal(plan.conditions, 22); assert.equal(plan.mapBuilds, 72); return false; },
    run: async (phase, args, env) => { phases.push({ phase, args, env }); return '{"tasks":24,"conditions":22,"attempts":1,"trials":528,"mapBuilds":72}'; } });
  assert.equal(outcome, "declined");
  assert.deepEqual(phases.map(({ phase }) => phase), ["prepare"]);
  const { args, env } = phases[0]!;
  for (const [name, value] of Object.entries({ "map-builder": "openai/gpt-6.2-sol", "map-variant": "criticality",
    "map-maintainer": "openai/gpt-6-luna", "map-maintainer-thinking": "low", "handoff-tokens": "2048" }))
    assert.equal(args[args.indexOf("--" + name) + 1], value);
  assert.ok(args.includes("--all-conditions"));
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.TYPESAFE_API_KEY, undefined);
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
