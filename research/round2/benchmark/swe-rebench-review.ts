import { readFile, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { record, requiredText } from "../../../src/config.ts";
import { sha256 } from "../../../src/storage/runs.ts";

export const SWEREBENCH_SNAPSHOT = "ibragim-badertdinov/swe-rebench-07-2026";
export const SWEREBENCH_PUBLISHED_TASKS = 111;
const cutoffs: Readonly<Record<string, string>> = {
  "gpt-6-luna": "2026-05-18",
  "gpt-5.6-luna": "2026-02-16",
};
const modes = ["pi-standard", "pi-single-budgeted", "pi-gvs5h", "pi-task-driven"] as const;
const digestPattern = /^[a-f0-9]{64}$/;
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,199}$/;
const exclusions = new Set(["pre_cutoff", "unknown_provenance", "nonordinary_or_security", "unsupported_workspace",
  "missing_public_checks", "unverified_judge", "license_unclear"]);

function digest(value: unknown, label: string): string {
  if (typeof value !== "string" || !digestPattern.test(value)) throw new Error(`Invalid ${label} digest`);
  return value;
}

function date(value: unknown, label: string): string {
  const text = requiredText(value, label);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || !Number.isFinite(Date.parse(text)) ||
      new Date(text).toISOString().slice(0, 10) !== text) throw new Error(`Invalid ${label} date`);
  return text;
}

function safeId(value: unknown): string {
  const id = requiredText(value, "task ID");
  if (!idPattern.test(id) || id === "." || id === "..") throw new Error("Invalid task ID");
  return id;
}

function number(value: unknown, label: string, min: number, max: number, integer = false): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max ||
      (integer && !Number.isSafeInteger(value))) throw new Error(`Invalid ${label}`);
  return value;
}

function sourceUrl(value: unknown, repository: string, kind: "issues" | "pull"): string {
  const text = requiredText(value, "source URL");
  const url = new URL(text);
  if (url.origin !== "https://github.com" || url.username || url.password || url.search || url.hash ||
      !url.pathname.startsWith(`/${repository}/${kind}/`) ||
      !/^\d+$/.test(url.pathname.slice(`/${repository}/${kind}/`.length)))
    throw new Error("Source must identify an exact original issue or solution PR");
  return text;
}

/** Parse the official Harbor trial receipt, not a console message or an agent's
 * claimed result. Unknown/failed infrastructure is never a negative test result.
 * A verified binary reward is only a receipt; it does not establish provenance. */
export function readHarborBinaryReward(raw: unknown): "pass" | "fail" {
  const row = record(raw, "Harbor trial result");
  if (!Object.hasOwn(row, "exception_info") || row.exception_info !== null)
    throw new Error("Harbor trial did not establish an exception-free evaluation");
  const verifier = record(row.verifier_result, "Harbor verifier result");
  const rewards = record(verifier.rewards, "Harbor rewards");
  if (Object.keys(rewards).length !== 1 || (rewards.reward !== 0 && rewards.reward !== 1))
    throw new Error("Expected the complete binary Harbor reward");
  return rewards.reward === 1 ? "pass" : "fail";
}

/** Operator-reviewed snapshot inventory and dispositions. This is deliberately
 * a review-only contract, not a downloader, repository agent or executable
 * grader. A digest binds the review to the supplied bytes, not to an upstream
 * publisher's identity. The actual Harbor archive and base/reference executions
 * must be independently inspected before this can be used as research evidence. */
export function validateSweRebenchReview(snapshotBytes: Buffer, reviewBytes: Buffer, selectedModel: {
  provider: string; id: string; thinkingLevel: string;
}) {
  const snapshot = record(JSON.parse(snapshotBytes.toString("utf8")), "SWE-rebench snapshot");
  const review = record(JSON.parse(reviewBytes.toString("utf8")), "SWE-rebench review");
  if (snapshot.dataset !== SWEREBENCH_SNAPSHOT || snapshot.schemaVersion !== 1 ||
      !Array.isArray(snapshot.tasks) || snapshot.tasks.length !== SWEREBENCH_PUBLISHED_TASKS)
    throw new Error("Inventory must cover the complete July 2026 release (111 tasks)");
  const snapshotHash = sha256(snapshotBytes);
  if (review.schemaVersion !== 1 || review.snapshotSha256 !== snapshotHash)
    throw new Error("Review is not bound to this exact snapshot inventory");
  const revision = requiredText(snapshot.revision, "immutable upstream revision");
  if (["latest", "head", "main", "master"].includes(revision.toLowerCase()))
    throw new Error("Use an immutable upstream revision, not a moving alias");
  const archiveSha256 = digest(snapshot.archiveSha256, "snapshot archive");
  if (selectedModel.provider !== "openai" || !cutoffs[selectedModel.id] || selectedModel.thinkingLevel !== "medium" ||
      review.modelProvider !== selectedModel.provider || review.modelId !== selectedModel.id || review.thinkingLevel !== selectedModel.thinkingLevel ||
      review.cutoff !== cutoffs[selectedModel.id])
    throw new Error("Review must match the exact selected Luna model, documented cutoff, and medium reasoning");
  const cutoff = cutoffs[selectedModel.id]!;
  const reviewedBy = requiredText(review.reviewedBy, "reviewer");
  const reviewedAt = date(review.reviewedAt, "review");
  if (!Array.isArray(review.dispositions) || review.dispositions.length !== snapshot.tasks.length)
    throw new Error("Review every task in the snapshot before selecting the cohort");
  const decisions = new Map<string, Record<string, unknown>>();
  for (const raw of review.dispositions) {
    const row = record(raw, "task disposition"), id = safeId(row.id);
    if (decisions.has(id)) throw new Error("Duplicate task disposition");
    decisions.set(id, row);
  }
  const seen = new Set<string>();
  const eligible = [];
  const excluded: Record<string, number> = {};
  for (const raw of snapshot.tasks) {
    const task = record(raw, "snapshot task"), id = safeId(task.id);
    if (seen.has(id)) throw new Error("Duplicate snapshot task");
    seen.add(id);
    const decision = decisions.get(id);
    if (!decision) throw new Error("Snapshot task has not been reviewed");
    if (decision.decision === "exclude") {
      const reason = requiredText(decision.reason, "exclusion reason");
      if (!exclusions.has(reason)) throw new Error("Unknown preregistered exclusion reason");
      excluded[reason] = (excluded[reason] ?? 0) + 1;
      continue;
    }
    if (decision.decision !== "include" || decision.ordinaryNonSecurity !== true ||
        decision.licenseReviewed !== true || decision.workspaceCompatible !== true ||
        decision.publicChecksReviewed !== true || decision.independentJudgeReviewed !== true)
      throw new Error("An included task must be explicitly reviewed as ordinary non-security engineering with compatible checks and judge");
    const repository = requiredText(task.repository, "repository");
    if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repository)) throw new Error("Invalid upstream repository identity");
    const issueUrl = sourceUrl(decision.issueUrl, repository, "issues"), solutionUrl = sourceUrl(decision.solutionUrl, repository, "pull");
    const issuePublished = date(decision.issuePublished, "issue publication"), solutionPublished = date(decision.solutionPublished, "solution publication");
    if (issuePublished <= cutoff || solutionPublished <= cutoff || solutionPublished < issuePublished ||
        solutionPublished < "2026-05-15" || solutionPublished > "2026-07-01" || solutionPublished > reviewedAt)
      throw new Error("Included issue/solution is outside the reviewed post-cutoff publication window");
    if (typeof task.baseCommit !== "string" || !/^[a-f0-9]{40}$/.test(task.baseCommit))
      throw new Error("Missing exact upstream base commit");
    const taskSha256 = digest(task.taskSha256, "official task package");
    const verifierSha256 = digest(task.verifierSha256, "official verifier");
    const statementSha256 = digest(task.statementSha256, "public instruction");
    const publicChecksSha256 = digest(decision.publicChecksSha256, "public checks");
    const image = requiredText(task.image, "official image");
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*@sha256:[a-f0-9]{64}$/.test(image))
      throw new Error("Use the exact reviewed evaluator image digest");
    if (decision.taskSha256 !== taskSha256 || decision.verifierSha256 !== verifierSha256 ||
        decision.statementSha256 !== statementSha256 || decision.image !== image ||
        decision.baseCommit !== task.baseCommit)
      throw new Error("Task or verifier differs from the reviewed identity");
    const baselineReceiptSha256 = digest(decision.baselineReceiptSha256, "baseline receipt");
    const referenceReceiptSha256 = digest(decision.referenceReceiptSha256, "official reference receipt");
    if (baselineReceiptSha256 === referenceReceiptSha256)
      throw new Error("Distinct baseline and reference receipts are required");
    eligible.push({ id, repository, issueUrl, solutionUrl, issuePublished, solutionPublished, baseCommit: task.baseCommit,
      taskSha256, statementSha256, verifierSha256, publicChecksSha256, image, baselineReceiptSha256, referenceReceiptSha256 });
  }
  const settings = record(review.study, "preregistered study");
  const minimumTasks = number(settings.minimumTasks, "minimum distinct task count", 2, SWEREBENCH_PUBLISHED_TASKS, true);
  const repetitions = number(settings.repetitions, "repetitions", 1, 100, true);
  const maxCalls = number(settings.maxCalls, "call ceiling", 1, 1000, true);
  const maxTokens = number(settings.maxTokens, "token ceiling", 1, 1_000_000_000, true);
  const approvedNominalUsd = number(settings.approvedNominalUsd, "nominal study approval", 0.01, 1_000_000);
  if (!Array.isArray(settings.costCeilingsUsd) || settings.costCeilingsUsd.length < 2 || settings.costCeilingsUsd.length > 10)
    throw new Error("Predeclare at least two positive per-attempt dollar ceilings");
  const costCeilingsUsd: number[] = settings.costCeilingsUsd.map((value, index) =>
    number(value, `cost tier ${index + 1}`, 0.001, 100));
  if (costCeilingsUsd.some((cap, index) => index > 0 && cap <= costCeilingsUsd[index - 1]!))
    throw new Error("Cost tiers must be strictly increasing");
  const attempts = eligible.length * repetitions * modes.length * costCeilingsUsd.length;
  const nominalUsd = eligible.length * repetitions * modes.length * costCeilingsUsd.reduce((sum, cap) => sum + cap, 0);
  const blockers = [];
  if (eligible.length < minimumTasks) blockers.push(`Eligible tasks (${eligible.length}) below preregistered minimum (${minimumTasks})`);
  if (nominalUsd > approvedNominalUsd + 1e-9) blockers.push("Planned nominal spend exceeds the preregistered approval");
  if (attempts > 10_000) blockers.push("Planned study exceeds the 10,000-attempt limit");
  return { dataset: SWEREBENCH_SNAPSHOT, revision, archiveSha256, snapshotSha256: snapshotHash, reviewSha256: sha256(reviewBytes),
    selectedModel: { ...selectedModel, cutoff }, reviewedBy, reviewedAt, publishedTasks: snapshot.tasks.length,
    eligible, excluded, modes, repetitions, budgets: { maxCalls, maxTokens, costCeilingsUsd },
    minimumTasks, attempts, nominalUsd, approvedNominalUsd, blockers };
}

async function readBounded(directory: string, relative: string, maximum: number) {
  const file = join(directory, relative);
  if (await realpath(file) !== file) throw new Error("Review files must not be symlinks");
  const info = await stat(file);
  if (!info.isFile() || info.size > maximum) throw new Error("Invalid or oversized review artifact");
  return readFile(file);
}

/** Read-only local preflight. It never imports executable grader code, installs
 * packages, downloads models/data, or starts a trial. */
export async function reviewSweRebenchDirectory(path: string, model: { provider: string; id: string; thinkingLevel: string }) {
  const root = await realpath(resolve(path));
  const snapshot = await readBounded(root, "snapshot.json", 2 * 1024 * 1024);
  const review = await readBounded(root, "review.json", 2 * 1024 * 1024);
  const result = validateSweRebenchReview(snapshot, review, model);
  for (const task of result.eligible) {
    for (const [kind, expected, grade] of [["baseline", task.baselineReceiptSha256, "fail"], ["reference", task.referenceReceiptSha256, "pass"]] as const) {
      const receipt = await readBounded(root, `controls/${task.id}/${kind}.json`, 2 * 1024 * 1024);
      if (sha256(receipt) !== expected || readHarborBinaryReward(JSON.parse(receipt.toString("utf8"))) !== grade)
        throw new Error(`Official control receipt differs from the reviewed result for ${task.id}`);
    }
  }
  return { ...result, controlReceiptsChecked: result.eligible.length * 2,
    // A receipt and inventory review is not real-corpus/evaluator verification.
    // There is deliberately no model execution path here.
    liveReady: false as const };
}
