import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseBenchmarkManifest, runBenchmark, usageFromEvents } from "../src/benchmark.ts";
import type { BenchmarkOptions } from "../src/benchmark.ts";
import { sha256 } from "../src/storage/runs.ts";

const receipt = (id: string, billedUsd: number | null, estimatedUsd: number | null, role = "worker") => [
  { type: "inference_start", id, role },
  { type: "inference_end", id, usage: { inputTokens: 10, outputTokens: 3, cacheReadTokens: 2,
    cacheWriteTokens: 0, reasoningTokens: null, billedUsd, estimatedUsd } },
];

test("usage totals count dispatch receipts, prefer billed cost, and preserve unknowns", () => {
  const events = [...receipt("a", 0.1, 0.2), ...receipt("b", null, 0.2, "decision:context_relevance"), { type: "run_end", calls: 2 }];
  const known = usageFromEvents(events);
  assert.equal(known.calls, 2);
  assert.equal(known.billedSubtotalUsd, 0.1);
  assert.equal(known.estimatedSubtotalUsd, 0.2);
  assert.ok(Math.abs(known.totalCostUsd! - 0.3) < 1e-9);
  assert.equal(known.tokens.inputTokens, 20);
  assert.equal(known.tokens.reasoningTokens, null);
  assert.equal(known.tokens.totalTokens, 30);
  assert.equal(known.decisionCalls, 1);
  assert.equal(known.decisionCostUsd, 0.2);
  assert.deepEqual(known.dispatches, { started: 2, settled: 2, failed: 0, unresolved: 0,
    byRole: { worker: { started: 1, settled: 1, failed: 0 }, decision: { started: 1, settled: 1, failed: 0 } } });

  const ambiguous = usageFromEvents([...events.slice(0, -1), { type: "inference_start", id: "c" }, { type: "run_end", calls: 3 }]);
  assert.equal(ambiguous.calls, 3);
  assert.equal(ambiguous.dispatches?.unresolved, 1);
  assert.equal(ambiguous.unknownCostCalls, 1);
  assert.equal(ambiguous.totalCostUsd, null);
  assert.equal(ambiguous.tokens.outputTokens, null);
  assert.equal(usageFromEvents([]).calls, null);
  assert.equal(usageFromEvents([{ type: "run_end", calls: 0 }]).totalCostUsd, 0);
});

const expected = "print(1)\n";
const manifest = {
  schemaVersion: 1, repetitions: 2, graderId: "candidate-sha256-v1",
  tasks: ["alpha", "beta"].map((id) => ({ id, taskFile: `${id}.txt`, expectedCandidateSha256: sha256(expected) })),
  conditions: [{ id: "control", mode: "single", configFile: "control.json" },
    { id: "treatment", mode: "gvs5h-v2", configFile: "treatment.json" }],
};

test("manifest validates exact IDs, mode families, grading fingerprints and bounded repetitions", () => {
  assert.equal(parseBenchmarkManifest(manifest).tasks.length, 2);
  // A full study is not refused for its size.
  const large = parseBenchmarkManifest({ schemaVersion: 1, repetitions: 101, graderId: "fixture",
    tasks: Array.from({ length: 1001 }, (_, i) => ({ id: `t${i}`, taskFile: `t${i}.txt` })),
    conditions: Array.from({ length: 33 }, (_, i) => ({ id: `c${i}`, mode: "single", configFile: "c.json" })) });
  assert.equal(large.tasks.length * large.conditions.length * large.repetitions, 1001 * 33 * 101);
  assert.throws(() => parseBenchmarkManifest({ ...manifest, repetitions: 0 }), /repetitions/);
  assert.throws(() => parseBenchmarkManifest({ ...manifest, tasks: [manifest.tasks[0], manifest.tasks[0]] }), /unique/);
  assert.throws(() => parseBenchmarkManifest({ ...manifest, conditions: [{ ...manifest.conditions[0], mode: "pi-standard" }, manifest.conditions[1]] }), /separate/);
  assert.throws(() => parseBenchmarkManifest({ ...manifest, tasks: [{ ...manifest.tasks[0], repo: "repo" }] }), /baseCommit/);
  assert.throws(() => parseBenchmarkManifest({ ...manifest, tasks: [{ ...manifest.tasks[0], expectedCandidateSha256: "bad" }] }), /expectedCandidateSha256/);
});

async function fixture(root: string) {
  const manifestFile = join(root, "source.json"), output = join(root, "experiment");
  await writeFile(manifestFile, JSON.stringify(manifest));
  for (const task of manifest.tasks) await writeFile(join(root, task.taskFile), `Task ${task.id}\n`);
  for (const condition of manifest.conditions) await writeFile(join(root, condition.configFile), "{}");
  let executes = 0;
  let grades = 0;
  const order: string[] = [];
  const options: BenchmarkOptions = {
    manifestFile, output, runnerIdentity: "fake-runner-v1", graderId: manifest.graderId,
    async execute({ task, condition, repetition, output }) {
      assert.ok(!("expectedCandidateSha256" in task));
      assert.equal(await readFile(task.taskFile, "utf8"), `Task ${task.id}\n`);
      assert.equal(await readFile(condition.configFile, "utf8"), "{}");
      executes++;
      order.push(`${task.id}:${condition.id}:${repetition}`);
      const directory = join(output, "run"), candidateDir = join(directory, "attempts", "initial", "candidate");
      await mkdir(candidateDir, { recursive: true });
      const code = condition.id === "treatment" || task.id === "alpha" ? expected : "print(0)\n";
      await writeFile(join(candidateDir, "solution.py"), code);
      await writeFile(join(directory, "events.jsonl"), [...receipt("a", 0.25, null), { type: "run_end", calls: 1 }].map((event) => JSON.stringify(event)).join("\n"));
      return { id: "offline-" + executes, mode: condition.mode, state: "completed", directory,
        summary: { status: "not_graded", candidateSha256: sha256(code) } };
    },
    async grade(task, candidate) {
      grades++;
      assert.equal(sha256(await readFile(candidate.path)), candidate.sha256);
      return candidate.sha256 === task.expectedCandidateSha256 ? "pass" : "fail";
    },
  };
  return { options, order, count: () => ({ executes, grades }) };
}

test("paired runner freezes public inputs, grades independently, reports costs, resumes without duplicates", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "chungus-benchmark-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { options, order, count } = await fixture(root);
  const report = await runBenchmark(options);
  assert.deepEqual(count(), { executes: 8, grades: 8 });
  assert.deepEqual(order, ["alpha:control:1", "alpha:treatment:1", "beta:treatment:1", "beta:control:1",
    "alpha:treatment:2", "alpha:control:2", "beta:control:2", "beta:treatment:2"]);
  assert.equal(new Set(report.attempts.map(({ id }) => id)).size, 8);
  assert.deepEqual(report.conditions.map(({ successes }) => successes), [2, 4]);
  assert.equal(report.conditions[0]?.costPerSuccessUsd, 0.5);
  assert.equal(report.conditions[1]?.costPerSuccessUsd, 0.25);
  assert.equal(report.conditions[1]?.dispatches.byRole.worker?.started, 4);
  assert.ok(report.attempts.every(a => a.executionMs != null && a.gradingMs != null && a.elapsedMs! >= a.executionMs + a.gradingMs));
  assert.deepEqual(report.comparisons[0], { baseline: "control", condition: "treatment", paired: 4, missing: 0,
    wins: 2, losses: 0, ties: 2, successRateDifference: 0.5 });
  assert.deepEqual(await runBenchmark(options), report);
  assert.deepEqual(count(), { executes: 8, grades: 8 });
  await assert.rejects(runBenchmark({ ...options, runnerIdentity: "different-runner" }), /Frozen benchmark input changed/);
  await writeFile(join(root, "control.json"), '{"maxCalls":2}');
  await assert.rejects(runBenchmark(options), /Frozen benchmark input changed/);
  await assert.rejects(runBenchmark({ ...options, graderId: "another" }), /grader identity/);
  assert.deepEqual(count(), { executes: 8, grades: 8 });
});

test("four-arm benchmark reports every paired contrast, including Chungus versus budgeted-single and GVS5H", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "chungus-pairs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { options } = await fixture(root);
  const conditions = ["single", "single-budgeted", "gvs5h-v2", "task-driven-raw"].map(mode => ({ id: mode, mode, configFile: `${mode}.json` }));
  for (const condition of conditions) await writeFile(join(root, condition.configFile), "{}");
  await writeFile(options.manifestFile, JSON.stringify({ ...manifest, conditions }));
  const report = await runBenchmark(options);
  assert.equal(report.comparisons.length, 6);
  assert.ok(report.comparisons.some(c => c.baseline === "single-budgeted" && c.condition === "task-driven-raw" && c.paired === 4));
  assert.ok(report.comparisons.some(c => c.baseline === "gvs5h-v2" && c.condition === "task-driven-raw" && c.paired === 4));
  assert.ok(report.conditions.every(c => c.billedCalls === 4 && c.estimatedCalls === 0 && c.unknownCostCalls === 0));
});

test("fail-fast preserves the failed claim and never starts the rest after unresolved infrastructure errors", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "chungus-fail-fast-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { options, count } = await fixture(root);
  const failFast: BenchmarkOptions = { ...options, stopOnInfrastructureError: true, async execute(input, signal) {
    return { ...await options.execute(input, signal), state: "infra_error" };
  } };
  const report = await runBenchmark(failFast);
  assert.deepEqual(count(), { executes: 1, grades: 0 });
  assert.equal(report.stoppedAfterInfrastructureError, report.attempts[0]?.id);
  assert.equal(report.attempts[0]?.state, "infra_error");
  assert.equal(report.attempts[0]?.usage.totalCostUsd, 0.25);
  assert.ok(report.attempts.slice(1).every(a => a.state === "not_started" && a.grade === "ungraded"));
  assert.equal(report.comparisons[0]?.missing, 4);
  assert.deepEqual(await runBenchmark(failFast), report);
  assert.deepEqual(count(), { executes: 1, grades: 0 });
});

test("fail-fast stops on grading failure but not on a complete model protocol failure with no candidate", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "chungus-stop-grade-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { options, count } = await fixture(root);
  const stopped = await runBenchmark({ ...options, stopOnInfrastructureError: true, async grade() { throw new Error("grader unavailable"); } });
  assert.equal(stopped.attempts[0]?.errorStage, "grade");
  assert.equal(stopped.stoppedAfterInfrastructureError, stopped.attempts[0]?.id);
  assert.deepEqual(count(), { executes: 1, grades: 0 });
  const protocol = await runBenchmark({ ...options, output: join(root, "protocol-experiment"), stopOnInfrastructureError: true,
    async execute({ condition, output }) {
      const directory = join(output, "run");
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "events.jsonl"), [...receipt("a", 0.25, null), { type: "run_end", calls: 1 }].map(event => JSON.stringify(event)).join("\n"));
      return { id: "protocol-failure", mode: condition.mode, state: "completed", directory,
        summary: { candidateSha256: null, termination: "protocol_error" } };
    } });
  assert.equal(protocol.stoppedAfterInfrastructureError, undefined);
  assert.ok(protocol.attempts.every(a => a.grade === "fail" && a.termination === "protocol_error"));
  assert.ok(protocol.conditions.every(c => c.failures === 4 && c.modelProtocolFailures === 4 && c.totalCostUsd === 1));
});

test("cancelled and interrupted claims are never repeated on resume; unknown costs stay unknown", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "chungus-resume-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { options, count } = await fixture(root);
  const controller = new AbortController();
  const initial = await runBenchmark({ ...options, signal: controller.signal, async execute(input, signal) {
    const result = await options.execute(input, signal);
    controller.abort();
    return result;
  } });
  assert.deepEqual(count(), { executes: 1, grades: 0 });
  assert.equal(initial.attempts[0]?.grade, "ungraded");
  const unfinished = initial.attempts[1]; assert.ok(unfinished);
  await mkdir(join(options.output, "attempts", unfinished.id)); // simulate a process interrupted after claiming the slot
  const resumed = await runBenchmark(options);
  assert.deepEqual(count(), { executes: 7, grades: 6 });
  assert.equal(resumed.attempts[1]?.state, "interrupted");
  assert.equal(resumed.attempts[1]?.usage.totalCostUsd, null);
  assert.equal(resumed.conditions[1]?.totalCostUsd, null);
  assert.equal(resumed.comparisons[0]?.missing, 1);
  assert.equal(resumed.comparisons[0]?.paired, 3);
});

test("persisted candidate integrity is checked before reusing a result", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "chungus-benchmark-integrity-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { options, count } = await fixture(root);
  const report = await runBenchmark(options);
  const candidate = report.attempts[0]?.candidate; assert.ok(candidate);
  await writeFile(candidate.path, "changed by something external");
  await assert.rejects(runBenchmark(options), /Frozen benchmark candidate changed/);
  assert.deepEqual(count(), { executes: 8, grades: 8 });
});

test("only declared digest-matching candidates from eligible terminal outcomes are graded", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "chungus-submission-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { options, count } = await fixture(root);
  const report = await runBenchmark({ ...options, async execute(input, signal) {
    const result = await options.execute(input, signal);
    if (input.condition.id === "control") return { ...result, summary: { candidateSha256: "0".repeat(64) } };
    return { ...result, state: "infra_error" };
  } });
  assert.equal(count().grades, 0);
  assert.ok(report.attempts.every(({ grade }) => grade === "ungraded"));
  assert.ok(report.attempts.filter(({ conditionId }) => conditionId === "control").every(({ errorStage }) => errorStage === "freeze"));
});

test("declared budget-exhausted candidates receive the same independent grading eligibility", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "chungus-budget-submission-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { options, count } = await fixture(root);
  const report = await runBenchmark({ ...options, async execute(input, signal) {
    return { ...await options.execute(input, signal), state: "budget_exhausted" };
  } });
  assert.equal(count().grades, 8);
  assert.ok(report.attempts.every(({ candidate }) => candidate !== undefined));
});

test("repository manifest rejects mismatched commits and output under the source checkout before dispatch", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "chungus-benchmark-repo-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { options, count } = await fixture(root);
  const repo = join(root, "source");
  await mkdir(repo);
  await writeFile(join(repo, "target.txt"), "target");
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
  git("init", "--template="); git("add", "target.txt");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "Fixture");
  const commit = git("rev-parse", "HEAD").trim();
  const repoManifest = { ...manifest, conditions: [{ ...manifest.conditions[0], mode: "pi-standard" }, { ...manifest.conditions[1], mode: "pi-task-driven" }],
    tasks: [{ ...manifest.tasks[0], repo: "source", baseCommit: "0".repeat(commit.length) }] };
  await writeFile(options.manifestFile, JSON.stringify(repoManifest));
  await assert.rejects(runBenchmark(options), /Repository base changed/);
  await writeFile(options.manifestFile, JSON.stringify({ ...repoManifest, tasks: [{ ...repoManifest.tasks[0], baseCommit: commit }] }));
  await assert.rejects(runBenchmark({ ...options, output: join(repo, "would-modify-source") }), /outside the source repository/);
  assert.deepEqual(count(), { executes: 0, grades: 0 });
  assert.equal(git("status", "--porcelain"), "");
});

test("executor failures after a dispatch retain the observed partial spend and failure count without inventing a grade", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "chungus-observed-failure-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { options } = await fixture(root);
  const report = await runBenchmark({ ...options, stopOnInfrastructureError: true,
    async execute({ output, observeRun }) {
      const directory = join(output, "run");
      await mkdir(directory, { recursive: true });
      observeRun(directory);
      const events = [...receipt("a", 0.25, null, "planner"), { type: "inference_start", id: "b", role: "worker:1" },
        { type: "inference_end", id: "b", transportFailure: true }, { type: "inference_start", id: "c", role: "worker:2" }];
      await writeFile(join(directory, "events.jsonl"), events.map(event => JSON.stringify(event)).join("\n"));
      throw new Error("executor interrupted");
    } });
  const a = report.attempts[0]!;
  assert.equal(a.grade, "ungraded");
  assert.equal(a.usage.calls, null);
  assert.equal(a.usage.billedSubtotalUsd, 0.25);
  assert.equal(a.usage.tokens.inputTokens, null);
  assert.equal(a.usage.observedTokens?.inputTokens, 10);
  assert.equal(a.usage.totalCostUsd, null);
  assert.deepEqual(a.usage.dispatches, { started: 3, settled: 2, failed: 1, unresolved: 1,
    byRole: { planner: { started: 1, settled: 1, failed: 0 }, worker: { started: 2, settled: 1, failed: 1 } } });
  assert.equal(report.conditions[0]?.dispatches.failed, 1);
  assert.equal(a.gradingMs, 0);
  assert.ok(a.executionMs != null && a.elapsedMs! >= a.executionMs);
});
