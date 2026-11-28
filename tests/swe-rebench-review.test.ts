import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sha256 } from "../src/storage/runs.ts";
import { readHarborBinaryReward, reviewSweRebenchDirectory, validateSweRebenchReview,
  SWEREBENCH_SNAPSHOT, SWEREBENCH_PUBLISHED_TASKS } from "../research/round2/benchmark/swe-rebench-review.ts";

const json = (value: unknown) => Buffer.from(JSON.stringify(value));
const model = { provider: "openai", id: "gpt-6-luna", thinkingLevel: "medium" };
const receipt = (reward: number, extra = {}) => ({ exception_info: null, verifier_result: { rewards: { reward } }, ...extra });
const baseline = json(receipt(0)), reference = json(receipt(1));
const digests = { taskSha256: "b".repeat(64), statementSha256: "c".repeat(64), verifierSha256: "d".repeat(64),
  baseCommit: "a".repeat(40), image: `example@sha256:${"e".repeat(64)}` };

function fixture() {
  // Unit fixtures only. These are not the real release, tasks or judge executions.
  const tasks = Array.from({ length: SWEREBENCH_PUBLISHED_TASKS }, (_, i) =>
    ({ id: `fixture-${i}`, repository: "example/fixture", ...digests }));
  const snapshot = { schemaVersion: 1, dataset: SWEREBENCH_SNAPSHOT, revision: "fixture-immutable-version",
    archiveSha256: "a".repeat(64), tasks };
  const dispositions = tasks.map((task, index): Record<string, unknown> => index >= 2 ?
    { id: task.id, decision: "exclude", reason: "unsupported_workspace" } : {
      id: task.id, decision: "include", ordinaryNonSecurity: true, licenseReviewed: true, workspaceCompatible: true,
      publicChecksReviewed: true, independentJudgeReviewed: true, ...digests,
      issueUrl: `https://github.com/example/fixture/issues/${index + 1}`,
      solutionUrl: `https://github.com/example/fixture/pull/${index + 10}`,
      issuePublished: "2026-06-01", solutionPublished: "2026-06-15", publicChecksSha256: "f".repeat(64),
      baselineReceiptSha256: sha256(baseline), referenceReceiptSha256: sha256(reference),
    });
  const review = { schemaVersion: 1, snapshotSha256: sha256(json(snapshot)), modelProvider: model.provider,
    modelId: model.id, thinkingLevel: model.thinkingLevel, cutoff: "2026-05-18", reviewedBy: "fixture reviewer",
    reviewedAt: "2026-11-28", dispositions,
    study: { minimumTasks: 2, repetitions: 3, maxCalls: 24, maxTokens: 500_000, costCeilingsUsd: [0.05, 0.15],
      approvedNominalUsd: 200 } };
  const validate = () => validateSweRebenchReview(json(snapshot), json(review), model);
  return { snapshot, review, validate };
}

test("Harbor grading receipts require a complete exception-free binary verifier reward", () => {
  assert.equal(readHarborBinaryReward(receipt(1)), "pass");
  assert.equal(readHarborBinaryReward(receipt(0)), "fail");
  for (const invalid of [receipt(0, { exception_info: { message: "fixture timeout" } }), { verifier_result: { rewards: { reward: 0 } } },
    { exception_info: null, verifier_result: null }, receipt(0.5),
    { exception_info: null, verifier_result: { rewards: { reward: 1, other: 1 } } }])
    assert.throws(() => readHarborBinaryReward(invalid));
});

test("cohort review accounts for the complete release, dates, all dispositions and actual study ceilings", () => {
  const { validate } = fixture();
  const report = validate();
  assert.equal(report.publishedTasks, 111);
  assert.equal(report.eligible.length, 2);
  assert.deepEqual(report.excluded, { unsupported_workspace: 109 });
  assert.equal(report.attempts, 48);
  assert.ok(Math.abs(report.nominalUsd - 4.8) < 1e-10);
  assert.deepEqual(report.blockers, []);
  assert.deepEqual(report.modes, ["pi-standard", "pi-single-budgeted", "pi-gvs5h", "pi-task-driven"]);
});

test("old or unknown issue dates are not repaired by a new PR or benchmark release", () => {
  const { review, validate } = fixture();
  review.dispositions[0]!.issuePublished = "2026-05-18";
  assert.throws(validate, /post-cutoff/);
  delete review.dispositions[0]!.issuePublished;
  assert.throws(validate, /publication/);
  review.dispositions[0]!.issuePublished = "2026-06-01";
  review.dispositions[0]!.solutionPublished = "2026-07-02";
  assert.throws(validate, /post-cutoff/);
});

test("missing review, nonordinary scope, moving revision, and changed identity fail closed", () => {
  const missing = fixture();
  missing.review.dispositions.pop();
  assert.throws(missing.validate, /every task/);
  const scope = fixture();
  scope.review.dispositions[0]!.ordinaryNonSecurity = false;
  assert.throws(scope.validate, /ordinary non-security/);
  const changed = fixture();
  changed.review.dispositions[0]!.verifierSha256 = "0".repeat(64);
  assert.throws(changed.validate, /reviewed identity/);
  const moving = fixture();
  moving.snapshot.revision = "latest";
  moving.review.snapshotSha256 = sha256(json(moving.snapshot));
  assert.throws(moving.validate, /moving alias/);
  const duplicate = fixture();
  duplicate.review.dispositions[1]!.id = duplicate.review.dispositions[0]!.id;
  assert.throws(duplicate.validate, /Duplicate/);
});

test("an underpowered or unaffordable study is blocked before any inference", () => {
  const { review, validate } = fixture();
  review.study.minimumTasks = 100;
  review.study.approvedNominalUsd = 1;
  assert.equal(validate().blockers.length, 2);
  review.study.costCeilingsUsd.reverse();
  assert.throws(validate, /strictly increasing/);
});

test("local reviewed control artifacts are checked, but cannot make the unverified release live-ready", async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "chungus-swerebench-review-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { snapshot, review } = fixture();
  await writeFile(join(directory, "snapshot.json"), json(snapshot));
  await writeFile(join(directory, "review.json"), json(review));
  for (const id of ["fixture-0", "fixture-1"]) {
    const controls = join(directory, "controls", id);
    await mkdir(controls, { recursive: true });
    await writeFile(join(controls, "baseline.json"), baseline);
    await writeFile(join(controls, "reference.json"), reference);
  }
  const report = await reviewSweRebenchDirectory(directory, model);
  assert.equal(report.controlReceiptsChecked, 4);
  assert.equal(report.liveReady, false);
  await writeFile(join(directory, "controls", "fixture-0", "baseline.json"), reference);
  await assert.rejects(reviewSweRebenchDirectory(directory, model), /control receipt differs/);
});
