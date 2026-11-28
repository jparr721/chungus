/**
 * Prepare a reviewed, frozen public task manifest for the existing Chungus
 * benchmark runner. No inference, external dataset loading, hidden-test
 * deserialization, or generated-code execution occurs here.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseBenchmarkManifest } from "../../../src/benchmark.ts";
import { parseConfig, record, requiredText } from "../../../src/config.ts";
import { resolveRepository } from "../../../src/pi/workspace.ts";
import { sha256 } from "../../../src/storage/runs.ts";

type Kind = "lcb" | "swe";
const lunaCutoffs: Readonly<Record<string, string>> = {
  "gpt-6-luna": "2026-05-18",
  "gpt-5.6-luna": "2026-02-16",
};

function calendarDate(value: unknown, label: string): string {
  const date = requiredText(value, label);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) ||
      new Date(date).toISOString().slice(0, 10) !== date) throw new Error(`Invalid ${label}`);
  return date;
}

/** Primary-study eligibility. Dates are necessary, not proof of training-set absence.
 * Audit bytes must originate from the independently reviewed complete grader, not
 * from model feedback. This validates the audit's binding and coverage, not its authorship.
 */
export function validatePrimaryLcbCohort(input: unknown, rows: readonly Record<string, unknown>[], auditBytes: Buffer,
  source: { datasetRevision: string; sourceSha256: string; graderId: string }) {
  const metadata = record(input, "primary cohort");
  if (metadata.purpose !== "primary" || metadata.modelProvider !== "openai") throw new Error("Primary cohort requires the declared Luna provider");
  const modelId = requiredText(metadata.modelId, "modelId"), modelCutoff = calendarDate(metadata.modelCutoff, "model cutoff");
  if (lunaCutoffs[modelId] !== modelCutoff) throw new Error("Unknown or mismatched documented Luna training cutoff");
  const datasetAsOf = calendarDate(metadata.datasetAsOf, "dataset freeze date");
  if (datasetAsOf <= modelCutoff) throw new Error("Dataset freeze predates the selected model cutoff");
  const minimumTasks = metadata.minimumTasks;
  if (!Number.isSafeInteger(minimumTasks) || typeof minimumTasks !== "number" || minimumTasks < 2 || rows.length < minimumTasks)
    throw new Error("Primary cohort does not meet the preregistered distinct task floor");
  const fraction = metadata.minimumMediumOrHardFraction;
  if (typeof fraction !== "number" || !Number.isFinite(fraction) || fraction <= 0 || fraction > 1)
    throw new Error("Predeclare a nonzero medium/hard cohort fraction");
  const sourceUrl = requiredText(metadata.sourceUrl, "source URL");
  if (!sourceUrl.startsWith("https://")) throw new Error("Primary cohort requires traceable source provenance");
  const selectionRule = requiredText(metadata.selectionRule, "frozen task selection rule");
  const audit = record(JSON.parse(auditBytes.toString("utf8")), "judge audit");
  if (audit.datasetRevision !== source.datasetRevision || audit.sourceSha256 !== source.sourceSha256 ||
      audit.graderId !== source.graderId || !Array.isArray(audit.tasks) || audit.tasks.length !== rows.length)
    throw new Error("Independent judge audit does not match the frozen dataset and grader");
  const byId = new Map<string, Record<string, unknown>>();
  for (const item of audit.tasks) {
    const entry = record(item, "judge audit task");
    const id = requiredText(entry.vendorId, "judge audit ID");
    if (byId.has(id)) throw new Error("Duplicate judge audit task");
    byId.set(id, entry);
  }
  const tasks = rows.map(row => {
    const vendorId = requiredText(row.question_id, "question_id");
    const date = requiredText(row.contest_date, "contest_date");
    const releaseDate = calendarDate(date.slice(0, 10), "task release date");
    if (releaseDate <= modelCutoff || releaseDate > datasetAsOf)
      throw new Error(`Task ${vendorId} is outside the post-cutoff frozen date window`);
    const difficulty = requiredText(row.difficulty, "difficulty");
    if (!["easy", "medium", "hard"].includes(difficulty)) throw new Error("Missing reviewed difficulty");
    const publicTask = projectLcb(row);
    if (publicTask.starterCode || !publicTask.publicSamples.length || publicTask.publicSamples.some(sample => sample.testtype !== "stdin"))
      throw new Error("Primary raw-code cohort requires ordinary stdin tasks and public samples");
    const privateCases: unknown = typeof row.private_test_cases === "string" ? JSON.parse(row.private_test_cases) : row.private_test_cases;
    if (!Array.isArray(privateCases) || !privateCases.length || privateCases.some(value => {
      const sample = record(value, "private test case");
      return sample.testtype !== "stdin" || typeof sample.input !== "string" || typeof sample.output !== "string";
    })) throw new Error("Primary cohort requires the complete normalized private test array at preparation time");
    const judge = byId.get(vendorId), digest = sha256(JSON.stringify(privateCases));
    if (!judge || judge.officialPrivateCases !== privateCases.length || judge.gradedPrivateCases !== privateCases.length ||
        judge.privateCasesSha256 !== digest || judge.gradedPrivateCasesSha256 !== digest ||
        judge.referencePass !== true || judge.wrongFails !== true || judge.publicVerifierReferencePass !== true ||
        judge.publicVerifierRejectsWrong !== true || judge.publicPassingWrongFailsHidden !== true)
      throw new Error(`Full independent judge coverage or controls are unverified for ${vendorId}`);
    return { vendorId, releaseDate, difficulty, officialPrivateCases: privateCases.length, gradedPrivateCases: privateCases.length };
  });
  if (new Set(tasks.map(task => task.vendorId)).size !== tasks.length ||
      tasks.filter(task => task.difficulty !== "easy").length / tasks.length < fraction)
    throw new Error("Primary task cohort does not meet the frozen difficulty and uniqueness rules");
  return { purpose: "primary" as const, modelProvider: "openai", modelId, modelCutoff, datasetAsOf, minimumTasks,
    minimumMediumOrHardFraction: fraction, selectionRule, sourceUrl, judgeAuditSha256: sha256(auditBytes), tasks };
}

const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
const readJson = async (path: string): Promise<unknown> => JSON.parse(await readFile(path, "utf8"));
const uniqueText = (value: unknown, label: string): string[] => {
  if (!Array.isArray(value) || !value.length) throw new Error(`${label} must contain reviewed IDs`);
  const result = value.map(item => requiredText(item, label));
  if (new Set(result).size !== result.length) throw new Error(`Duplicate ${label}`);
  return result;
};

/** Copy permitted public fields only. Never copy private tests or solution patches. */
export function projectLcb(row: Record<string, unknown>) {
  const questionContent = requiredText(row.question_content, "question_content");
  const starterCode = row.starter_code ?? "";
  if (typeof starterCode !== "string") throw new Error("Invalid starter_code");
  const raw = typeof row.public_test_cases === "string"
    ? JSON.parse(row.public_test_cases) as unknown : row.public_test_cases ?? [];
  if (!Array.isArray(raw)) throw new Error("Invalid public_test_cases");
  const publicSamples = raw.map(sample => {
    const value = record(sample, "public sample");
    if (typeof value.input !== "string" || typeof value.output !== "string" ||
        !["stdin", "functional"].includes(String(value.testtype))) throw new Error("Invalid public sample");
    return { input: value.input, output: value.output, testtype: String(value.testtype) };
  });
  return { questionContent, starterCode, publicSamples };
}

export function projectSwe(row: Record<string, unknown>) {
  const task = requiredText(row.problem_statement, "problem_statement");
  const baseCommit = requiredText(row.base_commit, "base_commit");
  if (!/^[a-f0-9]{40}$/.test(baseCommit)) throw new Error("SWE-bench requires an exact base commit");
  return { task, baseCommit };
}

/** Build the same-model four-way controls from one explicitly bounded config. */
export function conditionConfig(raw: unknown, kind: Kind) {
  const config = record(raw, "base config");
  const parsed = parseConfig(config);
  if (typeof config.maxCalls !== "number" || (parsed.maxTokens === undefined && parsed.maxCostUsd === undefined))
    throw new Error("Specify maxCalls and maxTokens or maxCostUsd before preparing a live benchmark");
  if (parsed.models?.roles && Object.keys(parsed.models.roles).length)
    throw new Error("Capability baseline requires the same model for every role");
  if (kind === "swe" && !parsed.repo) throw new Error("Repository tests require a reviewed repository policy");
  if (kind === "lcb" && parsed.repo) throw new Error("Raw-code and repository configs must be separate");
  if (!parsed.sandbox) throw new Error("Specify a pinned local sandbox image for public verification");
  const result = {
    ...config, singleReview: true, publicSamplePolicy: "strict",
    research: {
      rollback: false,
      scheduler: { order: "ordered", manager: "blocked", managerRetries: 1,
        finalizer: true, earlyStop: false, entryRouting: false, effort: "fixed" },
      context: { selection: "full", compaction: "off", retrieve: false },
      decision: { mode: "disabled" },
    },
  };
  parseConfig(result);
  return result;
}

export async function prepare(specFile: string, output: string) {
  const spec = record(await readJson(specFile), "benchmark specification");
  const kind = spec.kind as Kind;
  if (kind !== "lcb" && kind !== "swe") throw new Error("kind must be lcb or swe");
  const dataset = requiredText(spec.dataset, "dataset");
  const datasetRevision = requiredText(spec.datasetRevision, "datasetRevision");
  const graderId = requiredText(spec.graderId, "graderId");
  const ids = uniqueText(spec.selectedIds, "selectedIds");
  const fromSpec = (file: unknown) => resolve(dirname(specFile), requiredText(file, "input file"));
  const datasetBytes = await readFile(fromSpec(spec.recordsFile));
  const records = JSON.parse(datasetBytes.toString("utf8")) as unknown;
  if (!Array.isArray(records)) throw new Error("Expected local JSON-array dataset export");
  const idField = kind === "lcb" ? "question_id" : "instance_id";
  const byId = new Map<string, Record<string, unknown>>();
  for (const value of records) {
    const row = record(value, "dataset row");
    const id = requiredText(row[idField], idField);
    if (byId.has(id)) throw new Error(`Duplicate dataset ID ${id}`);
    byId.set(id, row);
  }
  const baseConfig = conditionConfig(await readJson(fromSpec(spec.configFile)), kind);
  const cohort = spec.cohort === undefined ? undefined : record(spec.cohort, "cohort");
  if (cohort && (kind !== "lcb" || cohort.purpose !== "primary")) throw new Error("Explicit primary cohort is supported for raw-code LCB preparation only");
  const primary = cohort ? validatePrimaryLcbCohort(cohort, ids.map(id => {
    const row = byId.get(id);
    if (!row) throw new Error(`Missing reviewed ID ${id}`);
    return row;
  }), await readFile(fromSpec(cohort.judgeAuditFile)), { datasetRevision, sourceSha256: sha256(datasetBytes), graderId }) : undefined;
  const base = primary ? { ...baseConfig, bestOfN: parseConfig(baseConfig).bestOfN ?? 4 } : baseConfig;
  const repoLocations = kind === "swe" ? record(spec.repoLocations, "repoLocations") : {};
  const cases = [];
  for (const vendorId of ids) {
    const row = byId.get(vendorId);
    if (!row) throw new Error(`Missing reviewed ID ${vendorId}`);
    // Stable local ID; vendor IDs and evaluator metadata stay out of public task files.
    const id = "case-" + sha256(`${kind}:${vendorId}`).slice(0, 20);
    if (kind === "lcb") {
      const task = projectLcb(row);
      cases.push({ vendorId, task: { id, taskFile: `tasks/${id}.json` }, content: json(task) });
    } else {
      const { task, baseCommit } = projectSwe(row);
      const repo = await resolveRepository(fromSpec(repoLocations[vendorId]));
      if (repo.base !== baseCommit) throw new Error(`Wrong clean base commit for ${vendorId}`);
      cases.push({ vendorId, task: { id, taskFile: `tasks/${id}.txt`, repo: repo.root, baseCommit }, content: task });
    }
  }
  const modes = kind === "lcb"
    ? ["single", "single-budgeted", "gvs5h-v2", "task-driven-raw", ...(primary ? ["single-best-of-n"] : [])]
    : ["pi-standard", "pi-single-budgeted", "pi-gvs5h", "pi-task-driven"];
  const conditions = modes.map(mode => ({ id: mode, mode, configFile: "conditions.json" }));
  const manifest = parseBenchmarkManifest({ schemaVersion: 1, repetitions: spec.repetitions,
    graderId, tasks: cases.map(c => c.task), conditions });
  const index = { kind, dataset, datasetRevision, sourceSha256: sha256(datasetBytes),
    graderId, tasks: cases.map(c => ({ id: c.task.id, vendorId: c.vendorId })), ...(primary ? { cohort: primary } : {}) };
  // Exclusively create a new directory. Never overwrite frozen inputs.
  await mkdir(output, { mode: 0o700 });
  await mkdir(join(output, "tasks"), { mode: 0o700 });
  for (const entry of cases) await writeFile(join(output, entry.task.taskFile), entry.content, { flag: "wx", mode: 0o600 });
  await writeFile(join(output, "conditions.json"), json(base), { flag: "wx", mode: 0o600 });
  await writeFile(join(output, "manifest.json"), json(manifest), { flag: "wx", mode: 0o600 });
  await writeFile(join(output, "grader-index.json"), json(index), { flag: "wx", mode: 0o600 });
  return { tasks: cases.length, conditions: conditions.length, repetitions: manifest.repetitions,
    attempts: cases.length * conditions.length * manifest.repetitions, index };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [spec, output] = process.argv.slice(2);
  if (!spec || !output || process.argv.length !== 4)
    throw new Error("Usage: node --experimental-strip-types prepare.ts SPEC.json NEW_OUTPUT_DIR");
  const report = await prepare(resolve(spec), resolve(output));
  console.log(json({ tasks: report.tasks, conditions: report.conditions, repetitions: report.repetitions, attempts: report.attempts }));
}
