import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sha256 } from "../src/storage/runs.ts";
import { auditSweRebenchCandidate, auditSweRebenchControls, bindSweRebenchProvenance, bindSweRebenchWorkspaceAudit, classifyWorkspaceMetadata, readHarborBinaryReward, reviewSweRebenchDirectory, validateSweRebenchReview,
  SWEREBENCH_SNAPSHOT, SWEREBENCH_PUBLISHED_TASKS, SWEREBENCH_WORKSPACE_AUDIT_SHA256 } from "../research/round2/benchmark/swe-rebench-review.ts";

const json = (value: unknown) => Buffer.from(JSON.stringify(value));
const model = { provider: "openai", id: "gpt-6-luna", thinkingLevel: "medium" };
function identity(index: number) {
  const harborTaskName = `fixture-${index}`;
  return { harborTaskName, harborTaskChecksum: sha256(harborTaskName) };
}
const receipt = (reward: number, extra = {}, index = 0) => ({
  schema_version: 1, id: "00000000-0000-4000-8000-" + String(index * 2 + (reward === 1 ? 1 : 0)).padStart(12, "0"),
  task_name: identity(index).harborTaskName, task_checksum: identity(index).harborTaskChecksum,
  agent_info: { name: reward === 1 ? "oracle" : "nop" },
  started_at: "2026-11-27T09:00:00Z", finished_at: "2026-11-27T09:00:01Z",
  exception_info: null, reward_valid: true, step_results: null, verifier_result: { rewards: { reward } }, ...extra,
});
const offlineIdentity = (index: number) => ({ offlineTaskChecksum: sha256("offline-" + index), offlineTaskSha256: sha256("offline-package-" + index) });
const control = (reward: number, index = 0) => json(receipt(reward, { task_checksum: offlineIdentity(index).offlineTaskChecksum }, index));
const digests = { taskSha256: "b".repeat(64), statementSha256: "c".repeat(64), verifierSha256: "d".repeat(64),
  baseCommit: "a".repeat(40), image: `example@sha256:${"e".repeat(64)}` };

function fixture() {
  // Unit fixtures only. These are not the real release, tasks or judge executions.
  const tasks = Array.from({ length: SWEREBENCH_PUBLISHED_TASKS }, (_, i) =>
    ({ id: `fixture-${i}`, repository: "example/fixture", ...digests, ...identity(i), ...offlineIdentity(i), workspace: { status: "metadata-compatible", reasons: [] as string[] },
      issueUrl: `https://github.com/example/fixture/issues/${i + 1}`,
      solutionUrl: `https://github.com/example/fixture/pull/${i + 10}`,
      issuePublished: "2026-06-01", solutionPublished: "2026-06-15", offlineDeclared: true }));
  const snapshot = { schemaVersion: 1, dataset: SWEREBENCH_SNAPSHOT, revision: "2026-07-r4", harborVersion: "0.27.0",
    sourceTreeSha256: "a".repeat(64), workspaceAuditSha256: SWEREBENCH_WORKSPACE_AUDIT_SHA256, tasks };
  const dispositions = tasks.map((task, index): Record<string, unknown> => index >= 2 ?
    { id: task.id, decision: "exclude", reason: "unsupported_workspace" } : {
      id: task.id, decision: "include", ordinaryNonSecurity: true, licenseReviewed: true, workspaceCompatible: true,
      publicChecksReviewed: true, independentJudgeReviewed: true, ...digests, ...identity(index), ...offlineIdentity(index),
      issueUrl: `https://github.com/example/fixture/issues/${index + 1}`,
      solutionUrl: `https://github.com/example/fixture/pull/${index + 10}`,
      issuePublished: "2026-06-01", solutionPublished: "2026-06-15", publicChecksSha256: "f".repeat(64),
      baselineReceiptSha256: sha256(control(0, index)), referenceReceiptSha256: sha256(control(1, index)),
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
    receipt(0, { verifier_result: null }), receipt(0.5), receipt(1, { reward_valid: false }), receipt(1, { finished_at: null }),
    receipt(1, { step_results: [{ step_name: "unsupported" }] }),
    receipt(1, { verifier_result: { rewards: { reward: 1, other: 1 } } })])
    assert.throws(() => readHarborBinaryReward(invalid));
  const expected = { taskName: identity(0).harborTaskName, taskChecksum: identity(0).harborTaskChecksum, agent: "nop" as const };
  assert.equal(readHarborBinaryReward(receipt(0), expected), "fail");
  assert.throws(() => readHarborBinaryReward(receipt(0, {}, 1), expected), /identity/);
  assert.throws(() => readHarborBinaryReward(receipt(1), expected), /identity/);
});

test("source dates bind to the inspected release, not a hand-authored review", () => {
  const { snapshot } = fixture();
  const provenance = { schemaVersion: 1, dataset: snapshot.dataset, revision: snapshot.revision,
    sourceTreeSha256: snapshot.sourceTreeSha256, verifiedOn: "2026-11-28",
    tasks: snapshot.tasks.map(({ id, issueUrl, solutionUrl, solutionPublished, issuePublished }, index) =>
      ({ id, issueUrl, solutionUrl, solutionPublished, issuePublished: index === 0 ? null : issuePublished })) };
  const bound = bindSweRebenchProvenance(snapshot, provenance);
  assert.equal(bound.dateEligible["openai/gpt-6-luna"], 110);
  assert.equal(bound.snapshot.tasks[0]!.issuePublished, null);
  assert.throws(() => bindSweRebenchProvenance(snapshot, { ...provenance, sourceTreeSha256: "0".repeat(64) }), /does not match/);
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
  const { snapshot, review, validate } = fixture();
  snapshot.tasks[0]!.issuePublished = "2026-05-18";
  review.snapshotSha256 = sha256(json(snapshot));
  review.dispositions[0]!.issuePublished = "2026-05-18";
  assert.throws(validate, /post-cutoff/);
  delete review.dispositions[0]!.issuePublished;
  assert.throws(validate, /publication/);
  review.dispositions[0]!.issuePublished = "2026-06-01";
  snapshot.tasks[0]!.issuePublished = "2026-06-01";
  review.snapshotSha256 = sha256(json(snapshot));
  review.dispositions[0]!.solutionPublished = "2026-07-02";
  assert.throws(validate, /source metadata/);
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
  assert.throws(moving.validate, /immutable July r4/);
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
  await writeFile(join(directory, "review.json"), json(review));
  for (const index of [0, 1]) {
    const controls = join(directory, "controls", `fixture-${index}`);
    await mkdir(controls, { recursive: true });
    await writeFile(join(controls, "baseline.json"), control(0, index));
    await writeFile(join(controls, "reference.json"), control(1, index));
  }
  const report = await reviewSweRebenchDirectory(directory, model, json(snapshot));
  assert.equal(report.controlReceiptsChecked, 4);
  assert.equal(report.liveReady, false);
  await writeFile(join(directory, "controls", "fixture-0", "baseline.json"), control(1));
  await assert.rejects(reviewSweRebenchDirectory(directory, model, json(snapshot)), /control receipt differs/);
  // Even a rehashed receipt from the wrong task must be rejected.
  const wrongTask = control(0, 1);
  review.dispositions[0]!.baselineReceiptSha256 = sha256(wrongTask);
  await writeFile(join(directory, "review.json"), json(review));
  await writeFile(join(directory, "controls", "fixture-0", "baseline.json"), wrongTask);
  await assert.rejects(reviewSweRebenchDirectory(directory, model, json(snapshot)), /identity differs/);
});

test("offline Harbor controls bind to the frozen derived package and remain separate from live readiness", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chungus-control-audit-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Real shipped task identities, synthetic receipt fixtures only.
  const scopeBytes = await readFile(new URL("../research/round2/benchmark/swe-rebench-control-cohort.json", import.meta.url));
  const scope = JSON.parse(scopeBytes.toString()) as { dataset: string; revision: string; sourceTreeSha256: string;
    tasks: { id: string; harborTaskName: string; harborTaskChecksum: string; offlineTaskChecksum: string }[] };
  const task = scope.tasks[0]!;
  const index = { schemaVersion: 1, dataset: scope.dataset, revision: scope.revision,
    sourceTreeSha256: scope.sourceTreeSha256, scopeSha256: sha256(scopeBytes), complete: false, controlReceipts: 2 };
  await mkdir(join(root, "controls", task.id), { recursive: true });
  await writeFile(join(root, "control-index.json"), json(index));
  const base = { task_name: task.harborTaskName, task_checksum: task.offlineTaskChecksum };
  await writeFile(join(root, "controls", task.id, "baseline.json"), json(receipt(0, base)));
  await writeFile(join(root, "controls", task.id, "reference.json"), json(receipt(1, base)));
  const valid = await auditSweRebenchControls(root, scopeBytes);
  assert.equal(valid.controlTasks, 24);
  assert.equal(valid.validTasks, 1);
  assert.equal(valid.receipts, 2);
  assert.equal(valid.complete, false);
  assert.equal(valid.liveReady, false);
  await writeFile(join(root, "controls", task.id, "reference.json"), json(receipt(1, { ...base, task_checksum: task.harborTaskChecksum })));
  assert.equal((await auditSweRebenchControls(root, scopeBytes)).validTasks, 0);
  await assert.rejects(auditSweRebenchControls(root, Buffer.from("{}")), /cohort changed/);
  await writeFile(join(root, "control-index.json"), json({ ...index, complete: true }));
  await assert.rejects(auditSweRebenchControls(root, scopeBytes), /receipts disagree/);
});

test("Git tree metadata checks the actual workspace limits without expanding the runner", () => {
  const row = { status: "inspected", tree: "a".repeat(40), files: 4096, bytes: 16 * 1024 * 1024, nonregular: 0, oversize: 0 };
  assert.equal(classifyWorkspaceMetadata(row).status, "metadata-compatible");
  assert.deepEqual(classifyWorkspaceMetadata({ ...row, files: 4097 }).reasons, ["file_count"]);
  assert.deepEqual(classifyWorkspaceMetadata({ ...row, bytes: row.bytes + 1, nonregular: 1, oversize: 1 }).reasons,
    ["tree_bytes", "nonregular_git_entry", "file_bytes"]);
  assert.equal(classifyWorkspaceMetadata({ status: "unavailable" }).status, "unknown");
  assert.equal(classifyWorkspaceMetadata({ status: "partial", nonregularLowerBound: 1, proofSubtree: "b".repeat(40), proofMode: "160000" }).status, "incompatible");
  const { snapshot, review, validate } = fixture();
  snapshot.tasks[0]!.workspace.status = "incompatible";
  review.snapshotSha256 = sha256(json(snapshot));
  assert.throws(validate, /not compatible/);
});

test("actual pinned source metadata gives only three of 24 control candidates compatible with repository limits", async () => {
  const scopeBytes = await readFile(new URL("../research/round2/benchmark/swe-rebench-control-cohort.json", import.meta.url));
  const auditBytes = await readFile(new URL("../research/round2/benchmark/swe-rebench-workspace-audit.json", import.meta.url));
  const audit = JSON.parse(auditBytes.toString()) as { dataset: string; revision: string; sourceTreeSha256: string;
    tasks: { id: string; repository: string; baseCommit: string }[] };
  const scope = JSON.parse(scopeBytes.toString()) as { tasks: { id: string }[] };
  const byId = new Map(scope.tasks.map(t => [t.id, t]));
  // Source identity fixture from the shipped audited metadata; no source trees
  // are fetched and no graders are run by the unit test.
  const source = { dataset: audit.dataset, revision: audit.revision, sourceTreeSha256: audit.sourceTreeSha256,
    tasks: audit.tasks.map(t => ({ ...byId.get(t.id), id: t.id, repository: t.repository, baseCommit: t.baseCommit })) };
  const result = bindSweRebenchWorkspaceAudit(source, auditBytes, scopeBytes);
  assert.deepEqual(result.summary, { controlCandidates: 24, metadataCompatible: 3, incompatible: 21, unknown: 0,
    additionalCompatible: 1, compatibleRepositories: 3, audited: 30 });
  assert.throws(() => bindSweRebenchWorkspaceAudit(source, Buffer.from("{}"), scopeBytes), /changed/);
  source.tasks[0]!.baseCommit = "0".repeat(40);
  assert.throws(() => bindSweRebenchWorkspaceAudit(source, auditBytes, scopeBytes), /base commit differs/);
});

test("review follows the selected Pi reasoning level, not a hardcoded medium setting", () => {
  const { snapshot, review } = fixture();
  const selected = { ...model, thinkingLevel: "high" };
  review.thinkingLevel = selected.thinkingLevel;
  assert.equal(validateSweRebenchReview(json(snapshot), json(review), selected).selectedModel.thinkingLevel, "high");
  assert.throws(() => validateSweRebenchReview(json(snapshot), json(review), model), /selected reasoning level/);
  assert.throws(() => validateSweRebenchReview(json(snapshot), json(review), { ...selected, provider: "other" }), /No independently reviewed training cutoff/);
});

test("candidate receipt cannot be replaced by an official passing reference control", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chungus-candidate-audit-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scopeBytes = await readFile(new URL("../research/round2/benchmark/swe-rebench-control-cohort.json", import.meta.url));
  const scope = JSON.parse(scopeBytes.toString());
  const task = scope.tasks[0];
  const expected = { taskId: task.id, baseCommit: "a".repeat(40), candidateSha256: "b".repeat(64) };
  const index = { schemaVersion: 1, kind: "frozen-candidate", dataset: scope.dataset, revision: scope.revision,
    sourceTreeSha256: scope.sourceTreeSha256, scopeSha256: sha256(scopeBytes), ...expected,
    harborTaskName: task.harborTaskName, offlineTaskChecksum: task.offlineTaskChecksum, offlineTaskSha256: task.offlineTaskSha256,
    verifierSha256: task.verifierSha256, derivedTaskChecksum: task.offlineTaskChecksum,
    derivedTaskSha256: "c".repeat(64) };
  await writeFile(join(root, "candidate-index.json"), json(index));
  await assert.rejects(auditSweRebenchCandidate(root, scopeBytes, expected), /reference control is not a candidate/);
  await assert.rejects(auditSweRebenchCandidate(root, scopeBytes, { ...expected, candidateSha256: "d".repeat(64) }), /not bound/);
  await assert.rejects(auditSweRebenchCandidate(root, scopeBytes, { ...expected, taskId: "outside-scope" }), /outside the reviewed cohort/);
});
