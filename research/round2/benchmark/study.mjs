// Offline preparation only. Runs use the existing native Chungus benchmark.
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const json = value => JSON.stringify(value, null, 2) + "\n";
const readJson = async path => JSON.parse(await readFile(path, "utf8"));
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const clone = value => structuredClone(value);
const integer = (value, label, min, max) => {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid ${label}`);
  return value;
};
const rate = (value, label) => {
  if (!Number.isFinite(value) || value < 0 || value > 1) throw new Error(`Invalid ${label}`);
  return value;
};
const allPairs = conditions => conditions.flatMap(({ id: baseline }, i) =>
  conditions.slice(i + 1).map(({ id: condition }) => ({ baseline, condition })));

const isoDate = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;

/** Verify metadata eligibility, not absence of contamination. Source dates and
 * full private-judge provenance still require independent human audit. */
export function requirePrimaryLcbCohort(cohort, expectedTasks) {
  if (cohort?.purpose !== "primary") throw new Error("Confirmatory LCB requires a reviewed primary cohort (not a historical or unknown-date dataset)");
  if (cohort.modelProvider !== "openai" || !["gpt-6-luna", "gpt-5.6-luna"].includes(cohort.modelId) || !isoDate(cohort.modelCutoff) ||
      !isoDate(cohort.datasetAsOf) || cohort.datasetAsOf <= cohort.modelCutoff ||
      !Number.isSafeInteger(cohort.minimumTasks) || cohort.minimumTasks < 2 || !Number.isFinite(cohort.minimumMediumOrHardFraction) ||
      cohort.minimumMediumOrHardFraction <= 0 || cohort.minimumMediumOrHardFraction > 1 ||
      typeof cohort.selectionRule !== "string" || !cohort.selectionRule.trim() || typeof cohort.sourceUrl !== "string" ||
      !/^https:\/\//.test(cohort.sourceUrl) || !/^[a-f0-9]{64}$/.test(cohort.judgeAuditSha256 ?? "") || !Array.isArray(cohort.tasks) ||
      cohort.tasks.length !== (Array.isArray(expectedTasks) ? expectedTasks.length : expectedTasks) || cohort.tasks.length < cohort.minimumTasks)
    throw new Error("Primary LCB cohort lacks valid frozen provenance metadata");
  const vendors = new Set();
  let mediumOrHard = 0;
  for (const task of cohort.tasks) {
    if (typeof task?.vendorId !== "string" || !task.vendorId || vendors.has(task.vendorId) || !isoDate(task.releaseDate) ||
        task.releaseDate <= cohort.modelCutoff || task.releaseDate > cohort.datasetAsOf || !["easy", "medium", "hard"].includes(task.difficulty) ||
        !Number.isSafeInteger(task.officialPrivateCases) || task.officialPrivateCases < 1 || task.gradedPrivateCases !== task.officialPrivateCases)
      throw new Error("Primary LCB task is not eligible by release date, difficulty or complete private case metadata");
    vendors.add(task.vendorId);
    if (task.difficulty !== "easy") mediumOrHard++;
  }
  if (mediumOrHard / cohort.tasks.length < cohort.minimumMediumOrHardFraction ||
      (Array.isArray(expectedTasks) && expectedTasks.some(t => !vendors.has(t.vendorId)))) throw new Error("Primary LCB cohort differs from graded task set or difficulty rule");
  return cohort;
}

/** `localChecks` applies the requirements of the local study path (dollar ceiling, pinned check
 * sandbox, public checks). Harbor runs tasks in their own environment with the official grader. */
export function buildStudies(base, kind, settings = {}, { localChecks = true } = {}) {
  if (kind !== "swe" && kind !== "lcb") throw new Error("Expected a reviewed LCB or SWE preparation");
  if (localChecks && (!Number.isFinite(base.maxCostUsd) || base.maxCostUsd <= 0)) throw new Error("Set a positive explicit maxCostUsd");
  if (base.maxCalls !== undefined) integer(base.maxCalls, "maxCalls", 1, Number.MAX_SAFE_INTEGER);
  // A token ceiling is optional: cached input re-sent by multi-call arms would otherwise bind first.
  if (base.maxTokens !== undefined) integer(base.maxTokens, "maxTokens", 1, 1_000_000_000);
  if (localChecks && !/@sha256:[a-f0-9]{64}$/.test(base.sandbox?.image ?? "")) throw new Error("Use a preloaded sandbox image pinned by digest");
  if (Object.keys(base.models?.roles ?? {}).length) throw new Error("Base must not override role models");
  if (localChecks && kind === "swe" && (!base.repo?.allowedPaths?.length || !base.repo?.checks?.length))
    throw new Error("Use a reviewed local repository policy with real public checks");

  const s = {
    maxChars: integer(settings.contextMaxChars ?? 1_000_000, "contextMaxChars", 1, 1_000_000),
    observationChars: integer(settings.observationChars ?? 1000, "observationChars", 160, 100_000),
    recentObservations: integer(settings.recentObservations ?? 2, "recentObservations", 0, 100),
    retrievalLimit: integer(settings.retrievalLimit ?? 3, "retrievalLimit", 1, 16),
    threshold: rate(settings.threshold ?? 0.6, "threshold"),
    // Opt-in cap on decision-model requests; absent means every decision goes to the model.
    decisionMaxCalls: settings.decisionMaxCalls === undefined ? undefined
      : integer(settings.decisionMaxCalls, "decisionMaxCalls", 1, Number.MAX_SAFE_INTEGER),
    notesChars: integer(settings.notesChars ?? 600, "notesChars", 100, 4000),
    summaryChars: integer(settings.summaryChars ?? 300, "summaryChars", 50, 1000),
    minCostSaving: rate(settings.minCostSaving ?? 0.10, "minCostSaving"),
    maxQualityLoss: rate(settings.maxQualityLoss ?? 0.03, "maxQualityLoss"),
    minQualityGain: rate(settings.minQualityGain ?? 0.05, "minQualityGain"),
    costEquivalenceMargin: rate(settings.costEquivalenceMargin ?? 0.05, "costEquivalenceMargin"),
    minDistinctTasks: integer(settings.minDistinctTasks ?? 100, "minDistinctTasks", 2, 1000),
    minRepetitions: integer(settings.minRepetitions ?? 3, "minRepetitions", 1, 100),
  };
  const decisionModel = settings.decisionModel;
  if (decisionModel !== undefined && (typeof decisionModel.provider !== "string" || !decisionModel.provider ||
      typeof decisionModel.id !== "string" || !decisionModel.id)) throw new Error("Provide an explicit available decision model");
  const decisionMode = settings.decisionMode ?? "chat-json";
  if (!["chat-json", "native-classifier"].includes(decisionMode)) throw new Error("Invalid decisionMode");
  if (decisionMode === "native-classifier" && decisionModel?.thinkingLevel !== undefined) throw new Error("Native classifier cannot specify reasoning effort");
  const full = clone(base);
  delete full.bestOfN;
  full.singleReview = true;
  full.publicSamplePolicy = "strict";
  full.research = {
    rollback: false,
    scheduler: { order: "ordered", manager: "blocked", managerRetries: 1, finalizer: true,
      earlyStop: false, entryRouting: false, effort: "fixed" },
    context: { selection: "full", compaction: "off", retrieve: false,
      maxChars: s.maxChars, observationChars: s.observationChars, recentObservations: s.recentObservations,
      retrievalLimit: s.retrievalLimit, minScore: s.threshold },
    decision: { mode: "disabled", ...(s.decisionMaxCalls === undefined ? {} : { maxCalls: s.decisionMaxCalls }), threshold: s.threshold },
  };
  const mode = kind === "swe" ? "pi-task-driven" : "task-driven-raw";
  const variant = (id, change, from = full, variantMode = mode) => {
    const config = clone(from);
    change(config.research, config);
    return { id, mode: variantMode, config };
  };
  const noop = () => {};
  const control = variant("full", noop);
  const selected = variant("selected", r => { r.context.selection = "heuristic"; });
  const selectedRecall = variant("selected-retrieval", r => { r.context.retrieve = true; }, selected.config);
  const groups = [];
  const add = (id, question, conditions, primary = "efficiency", inferenceFamily = id) => {
    const budgets = Object.fromEntries(["maxCalls", "maxTokens", "maxCostUsd"].map(key => [key, conditions[0].config[key]]));
    if (!conditions.every(c => Object.entries(budgets).every(([key, value]) => c.config[key] === value)))
      throw new Error(`Study ${id} has unequal declared budget ceilings`);
    const comparisons = primary === "capability" ? allPairs(conditions) : conditions.slice(1).map(({ id }) => ({ baseline: conditions[0].id, condition: id }));
    groups.push({ id, question, primary, inferenceFamily, comparisons, budgets, conditions, thresholds: {
      minCostSaving: s.minCostSaving, maxQualityLoss: s.maxQualityLoss, minQualityGain: s.minQualityGain,
      costEquivalenceMargin: s.costEquivalenceMargin,
      minDistinctTasks: s.minDistinctTasks, minRepetitions: s.minRepetitions,
    } });
  };
  const caps = settings.capabilityCostCeilingsUsd ?? [];
  if (!Array.isArray(caps) || caps.length > 10 || caps.some((cap, i) => !Number.isFinite(cap) || cap <= 0 ||
      cap >= base.maxCostUsd || (i > 0 && cap <= caps[i - 1])))
    throw new Error("capabilityCostCeilingsUsd must contain at most ten strictly increasing positive dollar ceilings below base maxCostUsd");
  if (kind !== "lcb" && settings.capabilityBestOfN !== undefined) throw new Error("Best-of-N control requires raw-code tasks");
  const requestedBestOfN = settings.capabilityBestOfN ?? base.bestOfN ?? (caps.length ? 4 : undefined);
  const bestOfN = kind === "lcb" && requestedBestOfN !== undefined
    ? integer(requestedBestOfN, "capabilityBestOfN", 2, 20) : undefined;
  const modes = kind === "swe" ? ["pi-standard", "pi-single-budgeted", "pi-gvs5h", "pi-task-driven"]
    : ["single", "single-budgeted", ...(bestOfN === undefined ? [] : ["single-best-of-n"]), "gvs5h-v2", "task-driven-raw"];
  const capability = (id, cap) => add(id,
    "Compare methods at the same declared cost ceiling, including the direct task-driven versus budgeted-single and GVS5H contrasts; examine actual metered spend separately.",
    modes.map(m => variant(m, (_r, c) => { c.maxCostUsd = cap; if (m === "single-best-of-n") c.bestOfN = bestOfN; }, full, m)),
    "capability", "capability-frontier");
  capability("capability", base.maxCostUsd);
  caps.forEach((cap, i) => capability(`capability-cost-${i + 1}`, cap));
  const compact = variant("selected-mask", r => { r.context.compaction = "mask"; }, selected.config);
  const compactRecall = variant("selected-mask-retrieval", r => { r.context.retrieve = true; }, compact.config);
  // Raw roles do not compact old tool observations. Do not test a no-op.
  add("context", "Does context reduction preserve task success and reduce total cost?",
    kind === "swe" ? [control, selected, selectedRecall, compact, compactRecall] : [control, selected, selectedRecall]);
  if (kind === "swe") add("compaction", "Does masking old tool observations save cost beyond handoff selection alone?", [selected, compact]);
  add("retrieval", "Does recovery restore quality lost by selection/compaction at an acceptable incremental cost?",
    kind === "swe" ? [compact, compactRecall] : [selected, selectedRecall], "retrieval");
  const concise = `For downstream handoffs, aim for at most ${s.notesChars} characters of replacement notes and ${s.summaryChars} characters of summary. Preserve relevant decisions, exact source references, checks, blockers and unresolved uncertainties; omit duplicate prose. Do not omit necessary evidence merely to meet the target.`;
  add("handoffs", "Does evidence-first handoff guidance reduce total inference cost without losing task quality?",
    [control, variant("concise", r => { r.roleGuidance = { worker: concise, manager: concise, finalizer: concise }; })]);
  add("scheduler", "Does conditional scheduling improve cost or quality compared with the same task-driven control?",
    [control, variant("unblock", r => { r.scheduler.order = "unblock"; }),
      variant("no-manager", r => { r.scheduler.manager = "never"; }),
      // Without public checks, the finalizer never has a failing check to repair.
      ...(localChecks ? [variant("no-finalizer", r => { r.scheduler.finalizer = false; })] : [])]);

  // A separate, explicitly named comparison permits exactly one role change.
  if (settings.managerModel !== undefined) {
    if (kind !== "swe") throw new Error("Use repository tasks for manager replacement");
    const manager = settings.managerModel;
    if (typeof manager?.provider !== "string" || !manager.provider || typeof manager.id !== "string" || !manager.id)
      throw new Error("Provide an explicit available manager model");
    add("manager-model", "Does replacing just the manager's model preserve final engineering quality and reduce total cost?",
      [variant("manager-reference", noop), variant("manager-cheap", (_r, c) => {
        c.models = { ...c.models, roles: { manager: clone(manager) } };
      })]);
  }

  if (decisionModel) {
    const paid = r => { r.decision = { mode: decisionMode, model: clone(decisionModel),
      ...(s.decisionMaxCalls === undefined ? {} : { maxCalls: s.decisionMaxCalls }), threshold: s.threshold }; };
    const ranked = variant("decision-selection", r => { paid(r); r.context.selection = "decision"; }, selectedRecall.config);
    const decisionContext = kind === "swe" ? [compactRecall,
      variant("decision-selection", r => { paid(r); r.context.selection = "decision"; }, compactRecall.config),
      variant("decision-retention", r => { paid(r); r.context.compaction = "decision"; }, compactRecall.config),
      variant("decision-both", r => { paid(r); r.context.selection = "decision"; r.context.compaction = "decision"; }, compactRecall.config)]
      : [selectedRecall, ranked];
    add("context-decision", "Does a paid relevance/retention decision improve the cost–quality trade-off over lexical policies?", decisionContext);
    add("routing", localChecks ? "Do entry routing and continuation save more than their decisions cost?"
      : "Does entry routing save more than its decisions cost?",
      [control, variant("entry", r => { paid(r); r.scheduler.entryRouting = true; }),
        // Harbor's final grade is private. Early stopping requires a public-valid candidate during the run.
        ...(localChecks ? [variant("early-stop", r => { paid(r); r.scheduler.earlyStop = true; })] : [])]);
    add("decision-order", "Does semantic ranking over ready tasks help compared with deterministic ordering?",
      [control, variant("heuristic-order", r => { r.decision.mode = "heuristic"; r.scheduler.order = "decision"; }),
        variant("model-order", r => { paid(r); r.scheduler.order = "decision"; })]);
    // Verify actual supported provider effort levels before enabling this profile.
    if (settings.effortLevels !== undefined) {
      if (!Array.isArray(settings.effortLevels) || settings.effortLevels.length < 2 ||
          new Set(settings.effortLevels).size !== settings.effortLevels.length ||
          settings.effortLevels.some(x => !["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(x)))
        throw new Error("Provide at least two distinct supported effort levels");
      add("effort", "Can supported effort levels be allocated more efficiently?",
        [control, variant("adaptive-effort", r => { paid(r); r.scheduler.effort = "decision"; r.scheduler.effortLevels = clone(settings.effortLevels); })]);
    }
  }
  return groups;
}

/** Every repository research configuration exactly once (identical configurations under several
 * study names are merged), plus standalone Pi, and each study's comparisons in terms of those IDs.
 * Configurations carry no call, round, time or cost ceiling. */
export function benchmarkConditions(settings = {}) {
  const groups = buildStudies({}, "swe", settings, { localChecks: false });
  const mapped = settings.systemControl ? mappedBenchmarkConditions(groups, settings) : undefined;
  if (mapped && !settings.systemControl.allConditions) return mapped;
  const canonical = new Map(), alias = new Map();
  const conditions = [{ id: "native-pi", mode: "native-pi", config: null }];
  for (const group of groups) for (const condition of group.conditions) {
    const config = JSON.parse(JSON.stringify(condition.config));
    const key = JSON.stringify([condition.mode, config]);
    if (!canonical.has(key)) {
      canonical.set(key, condition.id);
      conditions.push({ id: condition.id, mode: condition.mode, config });
    }
    alias.set(`${group.id}:${condition.id}`, canonical.get(key));
  }
  const ids = new Set(conditions.map(({ id }) => id));
  if (ids.size !== conditions.length) throw new Error("Two different configurations share an ID");
  const named = (group, id) => alias.get(`${group.id}:${id}`);
  const studies = groups.map(group => ({ id: group.id, question: group.question,
    conditions: [...new Set(group.conditions.map(({ id }) => named(group, id)))],
    comparisons: group.comparisons.map(({ baseline, condition }) => ({ baseline: named(group, baseline), condition: named(group, condition) })) }));
  const capability = studies.find(({ id }) => id === "capability");
  const added = mapped ? mapped.conditions.filter(({ id }) => !ids.has(id)) : [];
  conditions.push(...added);
  const compared = [...capability.conditions, ...added.map(({ id }) => id)];
  studies.unshift({ id: "versus-native-pi", question: "How does each Chungus mode compare with standalone Pi on the same tasks?",
    conditions: ["native-pi", ...compared],
    comparisons: compared.map(condition => ({ baseline: "native-pi", condition })) });
  if (mapped) studies.push(...mapped.studies.slice(1));
  return { conditions, studies };
}

function mappedBenchmarkConditions(groups, settings) {
  const { allConditions, handoffTokens = 4096, ...systemControl } = settings.systemControl;
  if (!settings.decisionModel) throw new Error("A mapped benchmark requires a decision model");
  integer(handoffTokens, "handoffTokens", 0, Number.MAX_SAFE_INTEGER);
  const capability = groups.find(group => group.id === "capability");
  const modes = ["pi-standard", "pi-task-driven"];
  const native = { id: "native-pi", mode: "native-pi", config: null };
  const conditions = [native, ...modes.flatMap(mode => {
    const plain = capability.conditions.find(condition => condition.id === mode);
    const mapped = clone(plain);
    mapped.id = `${mode}-map`;
    mapped.systemControl = clone(systemControl);
    mapped.config.research.systemControl = { localize: true, variant: systemControl.variant,
      ...(systemControl.maintain === undefined ? {} : { maintain: clone(systemControl.maintain) }) };
    mapped.config.research.decision = { ...mapped.config.research.decision, mode: settings.decisionMode ?? "chat-json",
      model: clone(settings.decisionModel) };
    return [plain, mapped];
  })];
  const localization = conditions.find(({ id }) => id === "pi-task-driven-map");
  const handoff = clone(localization);
  handoff.id = "pi-task-driven-map-handoff";
  handoff.systemControl.handoffTokens = handoffTokens;
  handoff.config.research.systemControl.handoffTokens = handoffTokens;
  conditions.push(handoff);
  const compared = conditions.slice(1).map(({ id }) => id);
  return { conditions, studies: [
    { id: "versus-native-pi", question: "How does each Chungus configuration compare with standalone Pi on the same tasks?",
      conditions: [native.id, ...compared], comparisons: compared.map(condition => ({ baseline: native.id, condition })) },
    { id: "map", question: "How does System Control change results within the same Chungus mode?",
      conditions: compared.slice(0, -1), comparisons: modes.map(baseline => ({ baseline, condition: `${baseline}-map` })) },
    { id: "map-handoff", question: "How does a budgeted handoff that includes prior findings compare with map localization alone?",
      conditions: [localization.id, handoff.id], comparisons: [{ baseline: localization.id, condition: handoff.id }] },
  ] };
}

export async function prepareStudy(input, output, settings = {}) {
  const source = await realpath(input);
  const manifest = await readJson(join(source, "manifest.json"));
  const index = await readJson(join(source, "grader-index.json"));
  const base = await readJson(join(source, "conditions.json"));
  if (manifest.schemaVersion !== 1 || manifest.graderId !== index.graderId ||
      !Array.isArray(manifest.tasks) || !manifest.tasks.length || !Array.isArray(index.tasks)) throw new Error("Not a prepared reviewed manifest");
  const repetitions = integer(manifest.repetitions, "repetitions", 1, Number.MAX_SAFE_INTEGER);
  const ids = new Set(manifest.tasks.map(t => t.id));
  if (ids.size !== manifest.tasks.length || index.tasks.length !== ids.size || new Set(index.tasks.map(t => t.id)).size !== ids.size ||
      index.tasks.some(t => !ids.has(t.id))) throw new Error("Grading index differs from task set");
  const tasks = [];
  for (const task of manifest.tasks) {
    if (!/^case-[a-f0-9]{20}$/.test(task.id) || task.taskFile !== `tasks/${task.id}.${index.kind === "swe" ? "txt" : "json"}` ||
        task.expectedCandidateSha256 !== undefined || (task.repo !== undefined) !== (index.kind === "swe")) throw new Error("Unexpected prepared task");
    const path = join(source, task.taskFile);
    if (await realpath(path) !== path) throw new Error("Prepared task files must not be symlinks");
    const bytes = await readFile(path);
    tasks.push({ task: { ...task, ...(task.repo ? { repo: resolve(source, task.repo) } : {}) }, bytes });
  }
  const groups = buildStudies(base, index.kind, settings);
  const phase = settings.phase ?? "screening";
  if (!["screening", "confirmatory"].includes(phase)) throw new Error("Invalid study phase");
  if (index.kind === "lcb" && (phase === "confirmatory" || index.cohort?.purpose === "primary")) requirePrimaryLcbCohort(index.cohort, index.tasks);
  await mkdir(output, { mode: 0o700 });
  await mkdir(join(output, "tasks"), { mode: 0o700 });
  await mkdir(join(output, "configs"), { mode: 0o700 });
  const save = (name, data) => writeFile(join(output, name), data, { flag: "wx", mode: 0o600 });
  for (const { task, bytes } of tasks) await save(task.taskFile, bytes);
  await save("grader-index.json", json(index));
  const plan = { schemaVersion: 1, phase, benchmarkKind: index.kind, dataset: index.dataset, datasetRevision: index.datasetRevision,
    ...(index.cohort === undefined ? {} : { cohort: clone(index.cohort) }),
    graderId: index.graderId, gradingIndexSha256: hash(json(index)), repetitions,
    budgets: { maxCalls: base.maxCalls, maxTokens: base.maxTokens, maxCostUsd: base.maxCostUsd },
    tasks: tasks.map(({ task, bytes }) => ({ id: task.id, sha256: hash(bytes), ...(task.baseCommit ? { baseCommit: task.baseCommit } : {}) })),
    studies: [] };
  for (const group of groups) {
    const conditions = [];
    for (const condition of group.conditions) {
      const configFile = `configs/${group.id}-${condition.id}.json`;
      const contents = json(condition.config);
      await save(configFile, contents);
      conditions.push({ id: condition.id, mode: condition.mode, configFile, configSha256: hash(contents) });
    }
    const manifestFile = `${group.id}.json`;
    await save(manifestFile, json({ schemaVersion: 1, repetitions, graderId: index.graderId,
      tasks: tasks.map(({ task }) => task), conditions: conditions.map(({ configSha256, ...c }) => c) }));
    plan.studies.push({ id: group.id, question: group.question, primary: group.primary, manifestFile,
      inferenceFamily: group.inferenceFamily, comparisons: group.comparisons,
      budgets: group.budgets, thresholds: group.thresholds, conditions, attempts: tasks.length * repetitions * conditions.length,
      nominalSettledCapUsd: tasks.length * repetitions * conditions.length * group.budgets.maxCostUsd });
  }
  await save("study-plan.json", json(plan));
  return plan;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [input, output, settingsFile] = process.argv.slice(2);
  if (!input || !output || process.argv.length > 5) throw new Error("Usage: node study.mjs PREPARED_DIR NEW_STUDY_DIR [SETTINGS.json]");
  const plan = await prepareStudy(resolve(input), resolve(output), settingsFile ? await readJson(resolve(settingsFile)) : {});
  console.table(plan.studies.map(({ id, attempts, nominalSettledCapUsd }) => ({ id, attempts, nominalSettledCapUsd })));
  console.log(`Frozen plan: ${join(resolve(output), "study-plan.json")}`);
}
