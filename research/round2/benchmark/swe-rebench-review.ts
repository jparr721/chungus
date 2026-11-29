import { readFile, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { record, requiredText } from "../../../src/config.ts";
import { sha256, sha256File } from "../../../src/storage/runs.ts";
import { REPOSITORY_WORKSPACE_LIMITS } from "../../../src/pi/workspace.ts";
import { reviewedWorkspaceProfile } from "../../../src/pi/workspace-profile.ts";

export const SWEREBENCH_SNAPSHOT = "ibragim-badertdinov/swe-rebench-07-2026";
export const SWEREBENCH_PUBLISHED_TASKS = 111;
// The pinned July release declares 10 GiB of storage per task. Candidate
// artifacts may use that allocation rather than the metadata-file size cap.
export const SWEREBENCH_STORAGE_BYTES = 10 * 1024 * 1024 * 1024;
export const SWEREBENCH_WORKSPACE_AUDIT_SHA256 = "0005e4597e2730157a2991332c846425f5be1a347c18ab826d1d38dd2cfd23f2";
export const SWEREBENCH_CONTROL_COHORT_SHA256 = "e5896a29596d4ce412fa22a8aaf057a9ceeab64d29d448fd3c401277b8adaf8d";
// Model identity and cutoff are research inputs, not a reasoning-level policy.
// Only identities with independently established cutoffs may be used for
// confirmatory claims. Additional reviewed model identities can be added here.
const modelCutoffs: Readonly<Record<string, string>> = Object.freeze({
  "openai/gpt-6-luna": "2026-05-18",
  "openai/gpt-5.6-luna": "2026-02-16",
});
function modelIdentity(model: { provider: string; id: string }) {
  return `${model.provider}/${model.id}`;
}
const modes = ["pi-standard", "pi-single-budgeted", "pi-gvs5h", "pi-task-driven"] as const;
const digestPattern = /^[a-f0-9]{64}$/;
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,199}$/;
const exclusions = new Set(["pre_cutoff", "unknown_provenance", "nonordinary_or_security", "unsupported_workspace",
  "missing_public_checks", "unverified_judge", "license_unclear", "offline_incompatible"]);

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
export function readHarborBinaryReward(raw: unknown, expected?: {
  taskName: string; taskChecksum: string; agent: "nop" | "oracle";
}): "pass" | "fail" {
  const row = record(raw, "Harbor trial result");
  // Harbor 0.27's native TrialResult includes identity, completion time and
  // reward_valid. The latter also covers recorded exceptions in multi-step trials.
  if (row.schema_version !== 1 || row.exception_info !== null || row.reward_valid !== true ||
      (row.step_results != null && (!Array.isArray(row.step_results) || row.step_results.length !== 0)))
    throw new Error("Harbor trial did not establish an exception-free, single-step evaluation with a valid reward");
  if (typeof row.id !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(row.id) ||
      typeof row.started_at !== "string" || typeof row.finished_at !== "string" ||
      !Number.isFinite(Date.parse(row.started_at)) || !Number.isFinite(Date.parse(row.finished_at)) ||
      Date.parse(row.finished_at) < Date.parse(row.started_at))
    throw new Error("Harbor trial has no valid completed trial identity");
  const taskName = requiredText(row.task_name, "Harbor task name");
  const taskChecksum = digest(row.task_checksum, "Harbor task checksum");
  const agent = requiredText(record(row.agent_info, "Harbor agent info").name, "Harbor agent name");
  if (expected && (taskName !== expected.taskName || taskChecksum !== expected.taskChecksum || agent !== expected.agent))
    throw new Error("Harbor receipt task or control-agent identity differs from the reviewed task");
  const verifier = record(row.verifier_result, "Harbor verifier result");
  const rewards = record(verifier.rewards, "Harbor rewards");
  if (Object.keys(rewards).length !== 1 || (rewards.reward !== 0 && rewards.reward !== 1))
    throw new Error("Expected the complete binary Harbor reward");
  return rewards.reward === 1 ? "pass" : "fail";
}

/** Bind independently retrieved original-issue dates to the exact downloaded
 * tree. The input contains provenance only, not private tests or task prompts. */
export function bindSweRebenchProvenance(rawSnapshot: unknown, rawProvenance: unknown) {
  const snapshot = record(rawSnapshot, "Harbor inventory");
  const provenance = record(rawProvenance, "source issue provenance");
  if (snapshot.schemaVersion !== 1 || provenance.schemaVersion !== 1 ||
      snapshot.dataset !== SWEREBENCH_SNAPSHOT || provenance.dataset !== snapshot.dataset ||
      snapshot.revision !== "2026-07-r4" || provenance.revision !== snapshot.revision ||
      provenance.sourceTreeSha256 !== snapshot.sourceTreeSha256 ||
      !Array.isArray(snapshot.tasks) || !Array.isArray(provenance.tasks) ||
      snapshot.tasks.length !== SWEREBENCH_PUBLISHED_TASKS || provenance.tasks.length !== snapshot.tasks.length)
    throw new Error("Verified issue provenance does not match the inspected release");
  digest(snapshot.sourceTreeSha256, "inspected release tree");
  date(provenance.verifiedOn, "source verification");
  const byId = new Map<string, Record<string, unknown>>();
  for (const value of provenance.tasks) {
    const row = record(value, "source issue");
    const id = safeId(row.id);
    if (byId.has(id)) throw new Error("Duplicate source issue provenance");
    byId.set(id, row);
  }
  const seen = new Set<string>();
  const tasks: (Record<string, unknown> & { issuePublished: string | null })[] = snapshot.tasks.map(value => {
    const task = record(value, "inspected task");
    const id = safeId(task.id), source = byId.get(id);
    if (!source || seen.has(id) || source.issueUrl !== task.issueUrl || source.solutionUrl !== task.solutionUrl ||
        source.solutionPublished !== task.solutionPublished) throw new Error("Source issue identity differs from inspected task");
    seen.add(id);
    return { ...task, issuePublished: source.issuePublished === null ? null : date(source.issuePublished, "verified issue publication") };
  });
  const dateEligible = Object.fromEntries(Object.entries(modelCutoffs).map(([model, cutoff]) => [model,
    tasks.filter(task => task.offlineDeclared === true && typeof task.issuePublished === "string" && task.issuePublished > cutoff &&
      typeof task.solutionPublished === "string" && task.solutionPublished > cutoff && task.issuePublished <= task.solutionPublished).length]));
  return { snapshot: { ...snapshot, tasks }, dateEligible };
}

/** A Git tree metadata audit is a necessary (not sufficient) compatibility check.
 * Positive metadata alone never proves a clean local checkout or public checks.
 * Partial metadata may establish rejection, but not acceptance. */
export function classifyWorkspaceMetadata(raw: unknown) {
  const row = record(raw, "Git tree metadata");
  const limits = REPOSITORY_WORKSPACE_LIMITS;
  if (row.status === "partial") {
    if (number(row.nonregularLowerBound, "nonregular lower bound", 1, Number.MAX_SAFE_INTEGER, true) > 0 &&
        typeof row.proofSubtree === "string" && /^[a-f0-9]{40}$/.test(row.proofSubtree) && row.proofMode === "160000")
      return { status: "incompatible" as const, reasons: ["nonregular_git_entry"] };
    throw new Error("Partial Git tree metadata cannot establish compatibility");
  }
  if (row.status !== "inspected") return { status: "unknown" as const, reasons: ["missing_complete_tree"] };
  if (typeof row.tree !== "string" || !/^[a-f0-9]{40}$/.test(row.tree))
    throw new Error("Missing exact Git tree identity");
  const files = number(row.files, "tracked file count", 0, Number.MAX_SAFE_INTEGER, true);
  const bytes = number(row.bytes, "tracked bytes", 0, Number.MAX_SAFE_INTEGER, true);
  const nonregular = number(row.nonregular, "nonregular entries", 0, files, true);
  const oversize = number(row.oversize, "oversized files", 0, files, true);
  // Exact reviewed, all-regular source trees no longer fail the generic
  // size ceilings. The profile uses the verified source's actual capacity.
  const profile = typeof row.baseCommit === "string" && typeof row.rootTree === "string"
    ? reviewedWorkspaceProfile(row.baseCommit, row.rootTree) : undefined;
  if (profile && (row.id !== profile.taskId || files !== profile.files || bytes !== profile.bytes ||
      row.maxBlobBytes !== profile.maxBlobBytes || nonregular !== 0))
    throw new Error("Workspace profile differs from its exact audited source");
  const reasons = [];
  if (!profile && files > limits.maxFiles) reasons.push("file_count");
  if (!profile && bytes > limits.maxTreeBytes) reasons.push("tree_bytes");
  if (nonregular > 0) reasons.push("nonregular_git_entry");
  if (!profile && oversize > 0) reasons.push("file_bytes");
  return { status: reasons.length ? "incompatible" as const : "metadata-compatible" as const, reasons };
}

export function bindSweRebenchWorkspaceAudit(rawSnapshot: unknown, auditBytes: Buffer, scopeBytes: Buffer) {
  const snapshot = record(rawSnapshot, "inspected release");
  if (sha256(auditBytes) !== SWEREBENCH_WORKSPACE_AUDIT_SHA256 ||
      sha256(scopeBytes) !== SWEREBENCH_CONTROL_COHORT_SHA256)
    throw new Error("Installed workspace audit or control cohort changed");
  const audit = record(JSON.parse(auditBytes.toString("utf8")), "workspace audit");
  const scope = record(JSON.parse(scopeBytes.toString("utf8")), "control scope");
  const declared = record(audit.limits, "audited workspace limits");
  if (audit.schemaVersion !== 1 || snapshot.dataset !== SWEREBENCH_SNAPSHOT || audit.dataset !== snapshot.dataset ||
      scope.dataset !== snapshot.dataset || audit.revision !== snapshot.revision || scope.revision !== snapshot.revision ||
      audit.sourceTreeSha256 !== snapshot.sourceTreeSha256 || scope.sourceTreeSha256 !== snapshot.sourceTreeSha256 ||
      !Object.entries(REPOSITORY_WORKSPACE_LIMITS).every(([name, value]) => declared[name] === value) ||
      !Array.isArray(audit.tasks) || !Array.isArray(scope.tasks) || scope.tasks.length !== 24 ||
      !Array.isArray(snapshot.tasks))
    throw new Error("Workspace audit does not match the actual release and current workspace limits");
  const sourceById = new Map<string, Record<string, unknown>>();
  for (const value of snapshot.tasks) {
    const row = record(value, "snapshot task"), id = safeId(row.id);
    if (sourceById.has(id)) throw new Error("Duplicate snapshot identity");
    sourceById.set(id, row);
  }
  const controls = new Map<string, Record<string, unknown>>();
  for (const value of scope.tasks) {
    const row = record(value, "control task"), id = safeId(row.id), source = sourceById.get(id);
    if (!source || controls.has(id) || !["taskSha256", "statementSha256", "verifierSha256", "harborTaskChecksum", "harborTaskName", "image"]
        .every(key => row[key] === source[key])) throw new Error("Control cohort differs from the inspected task");
    digest(row.offlineTaskChecksum, "offline task checksum");
    digest(row.offlineTaskSha256, "offline task package");
    controls.set(id, row);
  }
  const byId = new Map<string, ReturnType<typeof classifyWorkspaceMetadata>>();
  let metadataCompatible = 0, incompatible = 0, unknown = 0, additionalCompatible = 0;
  const compatibleRepositories = new Set<string>();
  for (const raw of audit.tasks) {
    const row = record(raw, "audited repository"), id = safeId(row.id), source = sourceById.get(id);
    if (!source || byId.has(id) || row.repository !== source.repository || row.baseCommit !== source.baseCommit ||
        row.cohort !== (controls.has(id) ? "control" : "additional")) throw new Error("Audited base commit differs from the installed release");
    const result = classifyWorkspaceMetadata(row);
    byId.set(id, result);
    if (controls.has(id)) {
      if (result.status === "metadata-compatible") { metadataCompatible++; compatibleRepositories.add(requiredText(row.repository, "repository")); }
      else if (result.status === "incompatible") incompatible++;
      else unknown++;
    } else if (result.status === "metadata-compatible") additionalCompatible++;
  }
  if ([...controls.keys()].some(id => !byId.has(id))) throw new Error("Workspace audit omitted a control candidate");
  const tasks = [...sourceById.entries()].map(([id, row]) => {
    const control = controls.get(id);
    return { ...row, workspace: byId.get(id) ?? { status: "unknown", reasons: ["not_audited"] },
      ...(control ? { offlineTaskChecksum: control.offlineTaskChecksum, offlineTaskSha256: control.offlineTaskSha256 } : {}) };
  });
  const summary = { controlCandidates: controls.size, metadataCompatible, incompatible, unknown, additionalCompatible,
    compatibleRepositories: compatibleRepositories.size, audited: byId.size };
  return { snapshot: { ...snapshot, tasks, workspaceAuditSha256: SWEREBENCH_WORKSPACE_AUDIT_SHA256 }, summary };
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
  if (revision !== "2026-07-r4" || snapshot.harborVersion !== "0.27.0")
    throw new Error("Use the inspected immutable July r4 release and Harbor 0.27.0");
  const sourceTreeSha256 = digest(snapshot.sourceTreeSha256, "downloaded release tree");
  if (snapshot.workspaceAuditSha256 !== SWEREBENCH_WORKSPACE_AUDIT_SHA256)
    throw new Error("Review must use the verified workspace audit");
  const selectedIdentity = modelIdentity(selectedModel);
  const cutoff = modelCutoffs[selectedIdentity];
  if (!cutoff) throw new Error(`No independently reviewed training cutoff for the selected model ${selectedIdentity}`);
  requiredText(selectedModel.thinkingLevel, "selected Pi reasoning level");
  if (review.modelProvider !== selectedModel.provider || review.modelId !== selectedModel.id ||
      review.thinkingLevel !== selectedModel.thinkingLevel || review.cutoff !== cutoff)
    throw new Error("Review must match the exact selected Pi model, its documented cutoff, and selected reasoning level");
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
    const workspace = record(task.workspace, "audited workspace");
    if (workspace.status !== "metadata-compatible") throw new Error("Included task is not compatible with the current repository workspace limits");
    const offlineTaskChecksum = digest(task.offlineTaskChecksum, "reviewed offline task checksum");
    const offlineTaskSha256 = digest(task.offlineTaskSha256, "reviewed offline task package");
    if (decision.offlineTaskChecksum !== offlineTaskChecksum || decision.offlineTaskSha256 !== offlineTaskSha256)
      throw new Error("Review must bind the exact network-disabled control package");
    const repository = requiredText(task.repository, "repository");
    if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repository)) throw new Error("Invalid upstream repository identity");
    const issueUrl = sourceUrl(decision.issueUrl, repository, "issues"), solutionUrl = sourceUrl(decision.solutionUrl, repository, "pull");
    const issuePublished = date(decision.issuePublished, "issue publication"), solutionPublished = date(decision.solutionPublished, "solution publication");
    if (task.offlineDeclared !== true || task.issueUrl !== issueUrl || task.solutionUrl !== solutionUrl ||
        task.solutionPublished !== solutionPublished || task.issuePublished !== issuePublished)
      throw new Error("Included task does not match the inspected source metadata or declared offline support");
    if (issuePublished <= cutoff || solutionPublished <= cutoff || solutionPublished < issuePublished ||
        solutionPublished < "2026-05-15" || solutionPublished > "2026-07-01" || solutionPublished > reviewedAt)
      throw new Error("Included issue/solution is outside the reviewed post-cutoff publication window");
    if (typeof task.baseCommit !== "string" || !/^[a-f0-9]{40}$/.test(task.baseCommit))
      throw new Error("Missing exact upstream base commit");
    const harborTaskName = requiredText(task.harborTaskName, "Harbor task name");
    const harborTaskChecksum = digest(task.harborTaskChecksum, "Harbor task checksum");
    const taskSha256 = digest(task.taskSha256, "official task package");
    const verifierSha256 = digest(task.verifierSha256, "official verifier");
    const statementSha256 = digest(task.statementSha256, "public instruction");
    const publicChecksSha256 = digest(decision.publicChecksSha256, "public checks");
    const image = requiredText(task.image, "official image");
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*@sha256:[a-f0-9]{64}$/.test(image))
      throw new Error("Use the exact reviewed evaluator image digest");
    if (decision.taskSha256 !== taskSha256 || decision.verifierSha256 !== verifierSha256 ||
        decision.statementSha256 !== statementSha256 || decision.image !== image ||
        decision.baseCommit !== task.baseCommit || decision.harborTaskName !== harborTaskName ||
        decision.harborTaskChecksum !== harborTaskChecksum)
      throw new Error("Task or verifier differs from the reviewed identity");
    const baselineReceiptSha256 = digest(decision.baselineReceiptSha256, "baseline receipt");
    const referenceReceiptSha256 = digest(decision.referenceReceiptSha256, "official reference receipt");
    if (baselineReceiptSha256 === referenceReceiptSha256)
      throw new Error("Distinct baseline and reference receipts are required");
    eligible.push({ id, repository, issueUrl, solutionUrl, issuePublished, solutionPublished, baseCommit: task.baseCommit,
      harborTaskName, harborTaskChecksum, offlineTaskChecksum, offlineTaskSha256, taskSha256, statementSha256, verifierSha256, publicChecksSha256, image, baselineReceiptSha256, referenceReceiptSha256 });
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
  return { dataset: SWEREBENCH_SNAPSHOT, revision, sourceTreeSha256, snapshotSha256: snapshotHash, reviewSha256: sha256(reviewBytes),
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
export async function reviewSweRebenchDirectory(path: string, model: { provider: string; id: string; thinkingLevel: string },
  inspectedSnapshot: Buffer) {
  // Snapshot bytes come from the installed Harbor's read-only package
  // inspection, not a separate, hand-authored local inventory.
  const root = await realpath(resolve(path));
  const review = await readBounded(root, "review.json", 2 * 1024 * 1024);
  const result = validateSweRebenchReview(inspectedSnapshot, review, model);
  const trialIds = new Set<string>();
  const taskNames = new Set<string>();
  for (const task of result.eligible) {
    if (taskNames.has(task.harborTaskName)) throw new Error("Duplicate Harbor task name in the reviewed cohort");
    taskNames.add(task.harborTaskName);
    for (const [kind, expected, grade, agent] of [["baseline", task.baselineReceiptSha256, "fail", "nop"],
      ["reference", task.referenceReceiptSha256, "pass", "oracle"]] as const) {
      const receipt = await readBounded(root, `controls/${task.id}/${kind}.json`, 2 * 1024 * 1024);
      if (sha256(receipt) !== expected) throw new Error(`Official control receipt differs from the reviewed result for ${task.id}`);
      const raw = record(JSON.parse(receipt.toString("utf8")), "Harbor control receipt");
      if (readHarborBinaryReward(raw, { taskName: task.harborTaskName, taskChecksum: task.offlineTaskChecksum, agent }) !== grade)
        throw new Error(`Unexpected official control grade for ${task.id}`);
      const id = requiredText(raw.id, "Harbor trial ID");
      if (trialIds.has(id)) throw new Error("A Harbor control trial cannot be reused");
      trialIds.add(id);
    }
  }
  return { ...result, controlReceiptsChecked: result.eligible.length * 2,
    // A receipt and inventory review is not real-corpus/evaluator verification.
    // There is deliberately no model execution path here.
    liveReady: false as const };
}

/** Audit official nop/oracle receipts from a fixed, network-disabled control run.
 * This is deliberately separate from confirmatory cohort approval: valid
 * controls establish grader behavior, not license, workspace or study power. */
export async function auditSweRebenchControls(path: string, scopeBytes: Buffer) {
  const scopeSha256 = sha256(scopeBytes);
  if (scopeSha256 !== SWEREBENCH_CONTROL_COHORT_SHA256) throw new Error("Installed control cohort changed");
  const scope = record(JSON.parse(scopeBytes.toString("utf8")), "control cohort");
  if (scope.schemaVersion !== 1 || scope.revision !== "2026-07-r4" || scope.networkMode !== "no-network" ||
      scope.dataset !== SWEREBENCH_SNAPSHOT || !Array.isArray(scope.tasks) || scope.tasks.length !== 24)
    throw new Error("Unexpected frozen ordinary-engineering control cohort");
  const root = await realpath(resolve(path));
  const index = record(JSON.parse((await readBounded(root, "control-index.json", 64 * 1024)).toString("utf8")), "control index");
  if (index.schemaVersion !== 1 || index.dataset !== scope.dataset || index.revision !== scope.revision ||
      index.scopeSha256 !== scopeSha256 || index.sourceTreeSha256 !== scope.sourceTreeSha256 ||
      typeof index.complete !== "boolean") throw new Error("Control run does not match the frozen cohort");
  const trialIds = new Set<string>();
  let receipts = 0, validTasks = 0;
  const tasks = [];
  for (const row of scope.tasks) {
    const task = record(row, "frozen control task"), id = safeId(task.id);
    const expected = { taskName: requiredText(task.harborTaskName, "Harbor task name"),
      taskChecksum: digest(task.offlineTaskChecksum, "derived offline package") };
    const checks = [];
    for (const [kind, agent, want] of [["baseline", "nop", "fail"], ["reference", "oracle", "pass"]] as const) {
      let grade: "pass" | "fail" | "ungraded" = "ungraded";
      let receiptSha256: string | undefined;
      const relative = `controls/${id}/${kind}.json`;
      try {
        const bytes = await readBounded(root, relative, 2 * 1024 * 1024);
        receipts++;
        receiptSha256 = sha256(bytes);
        let trialId: string | undefined;
        try {
          const raw = record(JSON.parse(bytes.toString("utf8")), "Harbor control receipt");
          grade = readHarborBinaryReward(raw, { ...expected, agent });
          trialId = requiredText(raw.id, "trial ID");
        } catch { grade = "ungraded"; }
        if (trialId) {
          if (trialIds.has(trialId)) throw new Error("Control trial identity reused");
          trialIds.add(trialId);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      checks.push({ kind, agent, expected: want, grade, receiptSha256, ...(receiptSha256 ? { receipt: relative } : {}) });
    }
    const valid = checks.every(check => check.grade === check.expected);
    if (valid) validTasks++;
    tasks.push({ id, valid, checks });
  }
  if (index.controlReceipts !== receipts || (index.complete && receipts !== scope.tasks.length * 2))
    throw new Error("Control index and persisted native receipts disagree");
  return { dataset: SWEREBENCH_SNAPSHOT, revision: scope.revision, sourceTreeSha256: scope.sourceTreeSha256,
    scopeSha256, complete: index.complete, controlTasks: scope.tasks.length, receipts, validTasks, tasks, liveReady: false as const };
}

/** Audit a graded, already-frozen ordinary engineering candidate. A candidate
 * trial has its own derived package; an official oracle receipt cannot be
 * substituted for a model's candidate. No agent or grader execution here. */
export async function auditSweRebenchCandidate(path: string, scopeBytes: Buffer, expected: {
  taskId: string; baseCommit: string; candidateSha256: string;
}) {
  if (sha256(scopeBytes) !== SWEREBENCH_CONTROL_COHORT_SHA256) throw new Error("Installed control cohort changed");
  const scope = record(JSON.parse(scopeBytes.toString("utf8")), "control cohort");
  if (!Array.isArray(scope.tasks)) throw new Error("Missing frozen task scope");
  const taskId = safeId(expected.taskId);
  const task = scope.tasks.map(row => record(row, "scope task")).find(row => row.id === taskId);
  if (!task) throw new Error("Candidate task outside the reviewed cohort");
  if (!/^[a-f0-9]{40}$/.test(expected.baseCommit)) throw new Error("Missing exact candidate base");
  const candidateSha = digest(expected.candidateSha256, "frozen candidate");
  const root = await realpath(resolve(path));
  const index = record(JSON.parse((await readBounded(root, "candidate-index.json", 64 * 1024)).toString("utf8")), "candidate index");
  if (index.schemaVersion !== 1 || index.kind !== "frozen-candidate" || index.dataset !== scope.dataset ||
      index.revision !== scope.revision || index.sourceTreeSha256 !== scope.sourceTreeSha256 ||
      index.scopeSha256 !== SWEREBENCH_CONTROL_COHORT_SHA256 || index.taskId !== taskId ||
      index.baseCommit !== expected.baseCommit || index.candidateSha256 !== candidateSha ||
      index.harborTaskName !== task.harborTaskName || index.offlineTaskChecksum !== task.offlineTaskChecksum ||
      index.offlineTaskSha256 !== task.offlineTaskSha256 || index.verifierSha256 !== task.verifierSha256)
    throw new Error("Candidate receipt is not bound to the frozen task and patch");
  const derivedChecksum = digest(index.derivedTaskChecksum, "derived candidate task");
  digest(index.derivedTaskSha256, "derived candidate package");
  if (derivedChecksum === task.offlineTaskChecksum || derivedChecksum === task.harborTaskChecksum)
    throw new Error("A reference control is not a candidate trial");
  const patch = join(root, "package/solution/candidate.patch");
  if (await realpath(patch) !== patch || await sha256File(patch, SWEREBENCH_STORAGE_BYTES) !== candidateSha)
    throw new Error("Candidate patch differs from its frozen receipt");
  const artifacts = [
    ["package/solution/solve.sh", digest(index.applyScriptSha256, "fixed candidate apply script")],
    ["package/task.toml", task.offlineConfigSha256],
    ["package/instruction.md", task.statementSha256],
  ] as const;
  for (const [file, hash] of artifacts) {
    if (sha256(await readBounded(root, file, 4 * 1024 * 1024)) !== hash)
      throw new Error("Candidate package artifact differs from its frozen receipt");
  }
  const bytes = await readBounded(root, "result.json", 2 * 1024 * 1024);
  if (sha256(bytes) !== digest(index.resultSha256, "candidate result")) throw new Error("Harbor candidate receipt changed");
  const raw = JSON.parse(bytes.toString("utf8"));
  const grade = readHarborBinaryReward(raw, { taskName: requiredText(task.harborTaskName, "Harbor task name"),
    taskChecksum: derivedChecksum, agent: "oracle" });
  return { taskId, baseCommit: expected.baseCommit, candidateSha256: candidateSha,
    derivedTaskChecksum: derivedChecksum, receiptSha256: sha256(bytes), grade };
}
