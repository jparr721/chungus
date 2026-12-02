import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { conditionConfig, prepare, projectLcb, projectSwe, validatePrimaryLcbCohort } from "./prepare.ts";
import { loadBenchmarkManifest, runBenchmark } from "../../../src/benchmark.ts";
import { sha256 } from "../../../src/storage/runs.ts";
import { preflight } from "./run.ts";
import { createLcbGrader } from "./lcb-oci.ts";
import { createSweGrader } from "./swe-grader.ts";

const base = { maxCalls: 20, maxTokens: 20000, maxCostUsd: 1,
  sandbox: { image: "fixture@sha256:" + "a".repeat(64) } };
const lcb = { question_id: "fixture/lcb-1", question_content: "Return a sum.",
  starter_code: "class Solution: pass", public_test_cases: JSON.stringify([
    { input: "1 2", output: "3", testtype: "stdin", extra: "do not copy" },
    { input: "[1,2]", output: "3", testtype: "functional" },
  ]), private_test_cases: "PRIVATE TEST MUST NOT APPEAR", metadata: "private" };
const json = async (path: string, value: unknown) => writeFile(path, JSON.stringify(value));

test("LCB projection copies exactly the public task and public samples", () => {
  const projected = projectLcb(lcb);
  assert.deepEqual(Object.keys(projected), ["questionContent", "starterCode", "publicSamples"]);
  assert.deepEqual(projected.publicSamples[0], { input: "1 2", output: "3", testtype: "stdin" });
  assert.ok(!JSON.stringify(projected).includes("PRIVATE"));
  assert.throws(() => projectLcb({ ...lcb, public_test_cases: [{ input: "1", testtype: "stdin" }] }), /sample/);
});

test("SWE projection does not reveal gold patches, tests or grading labels", () => {
  assert.deepEqual(projectSwe({ problem_statement: "Fix the formatting.", base_commit: "f".repeat(40),
    patch: "gold", test_patch: "hidden", FAIL_TO_PASS: ["hidden"] }),
  { task: "Fix the formatting.", baseCommit: "f".repeat(40) });
  assert.throws(() => projectSwe({ problem_statement: "Fix", base_commit: "main" }), /exact base/);
});

test("LCB isolated evaluator rejects a mismatched dataset before container execution", async () => {
  const grader = createLcbGrader({ ...base.sandbox, graderId: "fixture-lcb",
    datasetRevision: "pinned", timeoutMs: 120000 });
  await assert.rejects(grader.grade({ kind: "lcb", dataset: "fixture", datasetRevision: "wrong",
    vendorId: "fixture", candidate: { path: "unused", sha256: "a".repeat(64) } }, new AbortController().signal),
  /dataset identity mismatch/);
});

test("SWE adapter checks the private dataset digest and instance identity before evaluator execution", async t => {
  const root = await mkdtemp(join(tmpdir(), "chungus-swe-grader-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const datasetFile = join(root, "private.json");
  const contents = JSON.stringify([{ instance_id: "fixture", test_patch: "PRIVATE" }]);
  await writeFile(datasetFile, contents);
  const options = { graderId: "fixture-swe", datasetRevision: "pinned", datasetFile,
    datasetSha256: sha256(contents), python: "/trusted/python", evaluationDirectory: root, timeoutSeconds: 60 };
  await assert.rejects(createSweGrader({ ...options, datasetSha256: "a".repeat(64) }), /digest mismatch/);
  const grader = await createSweGrader(options);
  await assert.rejects(grader.grade({ kind: "swe", dataset: "fixture", datasetRevision: "pinned",
    vendorId: "../wrong", candidate: { path: "unused", sha256: "a".repeat(64) } }, new AbortController().signal),
  /instance identity mismatch/);
});

test("matched controls require explicit budgets, sandbox, same model and appropriate repo policy", () => {
  const config = conditionConfig(base, "lcb");
  assert.equal(config.publicSamplePolicy, "strict");
  assert.equal(config.research.context.selection, "full");
  assert.equal(config.research.decision.mode, "disabled");
  assert.throws(() => conditionConfig({}, "lcb"), /maxTokens or maxCostUsd/);
  assert.throws(() => conditionConfig({ ...base, models: { roles: { worker: { provider: "x", id: "y" } } } }, "lcb"), /same model/);
  assert.throws(() => conditionConfig(base, "swe"), /repository policy/);
});

test("primary cohort rejects pre-cutoff tasks, incomplete private suites and weak difficulty coverage", () => {
  const privateCases = [{ input: "42", output: "42", testtype: "stdin" }, { input: "99", output: "99", testtype: "stdin" }];
  const rows = ["fixture-1", "fixture-2"].map(question_id => ({ question_id, contest_date: "2026-08-01",
    question_content: "Echo an integer.", starter_code: "", difficulty: "medium",
    public_test_cases: [{ input: "1", output: "1", testtype: "stdin" }], private_test_cases: privateCases }));
  const source = { datasetRevision: "fixture-pinned", sourceSha256: "a".repeat(64), graderId: "fixture-judge" };
  const cohort = { purpose: "primary", modelProvider: "openai", modelId: "gpt-6-luna", modelCutoff: "2026-05-18",
    datasetAsOf: "2026-09-01", minimumTasks: 2, minimumMediumOrHardFraction: 0.5,
    selectionRule: "all eligible fixtures", sourceUrl: "https://example.invalid/fixtures" };
  const tasks = rows.map(row => ({ vendorId: row.question_id, officialPrivateCases: 2, gradedPrivateCases: 2,
    privateCasesSha256: sha256(JSON.stringify(privateCases)), gradedPrivateCasesSha256: sha256(JSON.stringify(privateCases)),
    referencePass: true, wrongFails: true, publicVerifierReferencePass: true, publicVerifierRejectsWrong: true, publicPassingWrongFailsHidden: true }));
  const audit = (tasks_: unknown) => Buffer.from(JSON.stringify({ ...source, tasks: tasks_ }));
  assert.equal(validatePrimaryLcbCohort(cohort, rows, audit(tasks), source).tasks.length, 2);
  assert.throws(() => validatePrimaryLcbCohort(cohort, [{ ...rows[0]!, contest_date: "2025-04-01" }, rows[1]!], audit(tasks), source), /post-cutoff/);
  assert.throws(() => validatePrimaryLcbCohort(cohort, rows, audit([{ ...tasks[0]!, gradedPrivateCases: 1 }, tasks[1]!]), source), /judge coverage/);
  assert.throws(() => validatePrimaryLcbCohort(cohort, rows, audit([{ ...tasks[0]!, publicPassingWrongFailsHidden: false }, tasks[1]!]), source), /judge coverage/);
  assert.throws(() => validatePrimaryLcbCohort(cohort, rows.map(row => ({ ...row, difficulty: "easy" })), audit(tasks), source), /difficulty/);
  // The cohort's declared model and cutoff are data: any provider, and the declared cutoff sets the date window.
  const other = validatePrimaryLcbCohort({ ...cohort, modelProvider: "fixture-lab", modelId: "coder", modelCutoff: "2026-07-01" }, rows, audit(tasks), source);
  assert.deepEqual([other.modelProvider, other.modelId, other.modelCutoff], ["fixture-lab", "coder", "2026-07-01"]);
  assert.throws(() => validatePrimaryLcbCohort({ ...cohort, modelProvider: "fixture-lab", modelId: "coder", modelCutoff: "2026-08-15" },
    rows, audit(tasks), source), /post-cutoff/);
  assert.throws(() => validatePrimaryLcbCohort({ ...cohort, modelProvider: "" }, rows, audit(tasks), source), /modelProvider/);
});

test("prepare freezes only reviewed tasks, validated conditions and a separate grading index", async t => {
  const root = await mkdtemp(join(tmpdir(), "chungus-benchmark-prepare-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const spec = join(root, "spec.json"), output = join(root, "prepared");
  await json(join(root, "records.json"), [lcb, { ...lcb, question_id: "unused", question_content: "UNUSED" }]);
  await json(join(root, "config.json"), base);
  await json(spec, { kind: "lcb", dataset: "fixture-release-v6", datasetRevision: "fixture-pinned",
    graderId: "fixture-external-grader-v1", repetitions: 3, selectedIds: [lcb.question_id],
    recordsFile: "records.json", configFile: "config.json" });
  const result = await prepare(spec, output);
  assert.equal(result.attempts, 12);
  const manifest = await loadBenchmarkManifest(join(output, "manifest.json"));
  assert.equal(manifest.tasks.length, 1);
  assert.deepEqual(manifest.conditions.map(c => c.mode), ["single", "single-budgeted", "gvs5h-v2", "task-driven-raw"]);
  const content = await readFile(join(output, manifest.tasks[0]!.taskFile), "utf8");
  assert.ok(!content.includes("PRIVATE TEST") && !content.includes("UNUSED") && !content.includes(lcb.question_id));
  assert.equal(result.index.tasks[0]!.vendorId, lcb.question_id);
  const plan = await preflight(join(output, "manifest.json"), join(output, "grader-index.json"));
  assert.equal(plan.attempts, 12);
  assert.equal(plan.nominalUsd, 12);
  assert.equal(plan.request(manifest.tasks[0]!.id, { path: "candidate.py", sha256: "a".repeat(64) }).vendorId, lcb.question_id);
  await json(join(root, "wrong-index.json"), { ...result.index, tasks: [{ id: "wrong", vendorId: lcb.question_id }] });
  await assert.rejects(preflight(join(output, "manifest.json"), join(root, "wrong-index.json")), /task set/);
  await assert.rejects(prepare(spec, output), /EEXIST/);
});

test("repo manifest binds reviewed instance to the exact clean checkout", async t => {
  const root = await mkdtemp(join(tmpdir(), "chungus-swe-prepare-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, "repo"), spec = join(root, "spec.json");
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "core.hooksPath=/dev/null",
    "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
  git("init", "--template=", repo);
  await writeFile(join(repo, "example.txt"), "hello\n");
  git("-C", repo, "add", "example.txt");
  git("-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "initial");
  const baseCommit = git("-C", repo, "rev-parse", "HEAD").trim();
  await json(join(root, "records.json"), [{ instance_id: "fixture", problem_statement: "Format greeting.",
    base_commit: baseCommit, test_patch: "HIDDEN", patch: "GOLD" }]);
  await json(join(root, "config.json"), { ...base, repo: { allowedPaths: ["example.txt"], checks: [] } });
  await json(spec, { kind: "swe", dataset: "fixture-swe", datasetRevision: "pinned-fixture", graderId: "fixture-grade-v1",
    repetitions: 3, selectedIds: ["fixture"], recordsFile: "records.json", configFile: "config.json", repoLocations: { fixture: "repo" } });
  const output = join(root, "prepared");
  await prepare(spec, output);
  const manifest = await loadBenchmarkManifest(join(output, "manifest.json"));
  assert.equal(manifest.tasks[0]!.baseCommit, baseCommit);
  assert.deepEqual(manifest.conditions.map(c => c.mode), ["pi-standard", "pi-single-budgeted", "pi-gvs5h", "pi-task-driven"]);
  assert.equal(await readFile(join(output, manifest.tasks[0]!.taskFile), "utf8"), "Format greeting.");
  await json(join(root, "records.json"), [{ instance_id: "fixture", problem_statement: "Format greeting.", base_commit: "f".repeat(40) }]);
  await assert.rejects(prepare(spec, join(root, "wrong")), /Wrong clean base/);
});

test("existing benchmark runner receives public tasks and maps frozen submissions to independent grader", async t => {
  const root = await mkdtemp(join(tmpdir(), "chungus-external-grader-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await json(join(root, "records.json"), [lcb]);
  await json(join(root, "config.json"), base);
  const spec = join(root, "spec.json"), prepared = join(root, "prepared");
  await json(spec, { kind: "lcb", dataset: "fixture", datasetRevision: "fixture-pinned",
    graderId: "fixture-grader-v1", repetitions: 1, selectedIds: [lcb.question_id],
    recordsFile: "records.json", configFile: "config.json" });
  await prepare(spec, prepared);
  const manifestFile = join(prepared, "manifest.json");
  const plan = await preflight(manifestFile, join(prepared, "grader-index.json"));
  let graded = 0;
  const outcome = await runBenchmark({ manifestFile, output: join(root, "runs"),
    runnerIdentity: "offline-external-grader-fixture", graderId: plan.manifest.graderId,
    async execute({ task, condition, output }) {
      assert.ok(!JSON.stringify(task).includes(lcb.question_id));
      const directory = join(output, "fixture"), candidate = join(directory, "attempts", "initial", "candidate");
      await mkdir(candidate, { recursive: true });
      const code = condition.mode === "single" ? "print(0)\n" : "print(3)\n";
      await writeFile(join(candidate, "solution.py"), code);
      await writeFile(join(directory, "events.jsonl"), JSON.stringify({ type: "run_end", calls: 0 }));
      return { id: "offline", directory, mode: condition.mode, state: "completed",
        summary: { candidateSha256: sha256(code) } };
    },
    async grade(task, candidate) {
      const request = plan.request(task.id, candidate);
      assert.equal(request.vendorId, lcb.question_id);
      assert.equal(sha256(await readFile(request.candidate.path)), request.candidate.sha256);
      graded++;
      // Fixture check only: no candidate execution and no claim of semantic grading.
      return (await readFile(candidate.path, "utf8")) === "print(3)\n" ? "pass" : "fail";
    },
  });
  assert.equal(graded, 4);
  assert.deepEqual(outcome.conditions.map(c => c.successes), [0, 1, 1, 1]);
});
