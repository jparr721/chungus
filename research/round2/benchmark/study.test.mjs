import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { benchmarkConditions, buildStudies, prepareStudy } from "./study.mjs";

const base = { maxCalls: 20, maxTokens: 200000, maxCostUsd: 1.5, maxRounds: 8, timeoutMs: 600000,
  sandbox: { image: `local-grader@sha256:${"a".repeat(64)}` }, repo: { allowedPaths: ["src"], checks: [{ id: "public", argv: ["test-runner"], timeoutMs: 60000 }] } };
const model = { provider: "example", id: "cheap", thinkingLevel: "low" };
const find = (groups, id) => groups.find(g => g.id === id);
const config = (group, id) => group.conditions.find(c => c.id === id).config;

test("a model-call ceiling is optional", () => {
  const { maxCalls: _maxCalls, ...withoutCalls } = base;
  for (const g of buildStudies(withoutCalls, "swe")) {
    assert.equal(g.budgets.maxCalls, undefined);
    for (const c of g.conditions) assert.equal(c.config.maxCalls, undefined);
  }
});

test("a token ceiling is optional; the call and dollar ceilings remain the declared budget", () => {
  const { maxTokens: _maxTokens, ...withoutTokens } = base;
  const groups = buildStudies(withoutTokens, "swe");
  assert.ok(groups.length > 0);
  for (const g of groups) {
    assert.equal(g.budgets.maxTokens, undefined);
    assert.equal(g.budgets.maxCalls, base.maxCalls);
    for (const c of g.conditions) assert.equal(c.config.maxTokens, undefined);
  }
});

test("repository study uses native modes and isolates each treatment", () => {
  const groups = buildStudies(base, "swe", { decisionModel: model, effortLevels: ["low", "medium"] });
  assert.equal(config(find(groups, "routing"), "early-stop").research.scheduler.earlyStop, true);
  assert.equal(config(find(groups, "scheduler"), "no-finalizer").research.scheduler.finalizer, false);
  assert.deepEqual(find(groups, "capability").conditions.map(c => c.mode),
    ["pi-standard", "pi-single-budgeted", "pi-gvs5h", "pi-task-driven"]);
  for (const g of groups) for (const c of g.conditions) {
    assert.equal(c.config.maxCalls, base.maxCalls);
    assert.equal(c.config.maxTokens, base.maxTokens);
    assert.equal(c.config.maxCostUsd, base.maxCostUsd);
    assert.deepEqual(c.config.repo, base.repo);
    assert.deepEqual(c.config.sandbox, base.sandbox);
  }
  const retrieval = find(groups, "retrieval");
  const [left, right] = retrieval.conditions.map(c => c.config);
  assert.deepEqual({ ...right, research: { ...right.research, context: { ...right.research.context, retrieve: false } } }, left);
  const handoff = find(groups, "handoffs");
  const concise = config(handoff, "concise");
  assert.ok(concise.research.roleGuidance.worker.includes("600 characters"));
  const { roleGuidance, ...rest } = concise.research;
  assert.deepEqual({ ...concise, research: rest }, config(handoff, "full"));
  assert.equal(config(find(groups, "context-decision"), "decision-both").research.decision.model.id, "cheap");
  assert.deepEqual(config(find(groups, "effort"), "adaptive-effort").research.scheduler.effortLevels, ["low", "medium"]);
  assert.equal(base.research, undefined);
});

test("raw study omits intra-agent tool-observation compaction and paid studies are opt-in", () => {
  const { repo, ...raw } = base;
  const groups = buildStudies(raw, "lcb");
  assert.equal(find(groups, "routing"), undefined);
  assert.ok(groups.every(g => g.conditions.every(c => c.config.research.context.compaction === "off")));
  assert.deepEqual(find(groups, "capability").conditions.map(c => c.mode), ["single", "single-budgeted", "gvs5h-v2", "task-driven-raw"]);
  assert.throws(() => buildStudies({ ...raw, maxCostUsd: 0 }, "lcb"), /maxCostUsd/);
  assert.throws(() => buildStudies({ ...raw, sandbox: { image: "latest" } }, "lcb"), /pinned/);
  assert.throws(() => buildStudies({ ...raw, models: { roles: { worker: model } } }, "lcb"), /override/);
  assert.throws(() => buildStudies({ ...base, repo: { allowedPaths: ["src"], checks: [] } }, "swe"), /public checks/);
});

test("predeclared raw cost tiers include independent best-of-N control with the same ceilings and comparison family", () => {
  const { repo, ...raw } = base;
  const groups = buildStudies(raw, "lcb", { capabilityCostCeilingsUsd: [0.2, 0.8], capabilityBestOfN: 6 });
  const tiers = groups.filter(g => g.inferenceFamily === "capability-frontier");
  assert.deepEqual(tiers.map(g => g.budgets.maxCostUsd), [1.5, 0.2, 0.8]);
  for (const group of tiers) {
    assert.deepEqual(group.conditions.map(c => c.mode), ["single", "single-budgeted", "single-best-of-n", "gvs5h-v2", "task-driven-raw"]);
    assert.ok(group.conditions.every(c => c.config.maxCostUsd === group.budgets.maxCostUsd && c.config.maxCalls === base.maxCalls && c.config.maxTokens === base.maxTokens));
    assert.equal(group.conditions[2].config.bestOfN, 6);
    assert.ok(group.conditions.filter(c => c.mode !== "single-best-of-n").every(c => c.config.bestOfN === undefined));
    assert.equal(group.comparisons.length, 10);
    for (const baseline of ["single-budgeted", "single-best-of-n", "gvs5h-v2"]) assert.ok(group.comparisons.some(c => c.baseline === baseline && c.condition === "task-driven-raw"));
  }
  assert.throws(() => buildStudies(raw, "lcb", { capabilityCostCeilingsUsd: [0.8, 0.2] }), /increasing/);
  assert.throws(() => buildStudies(raw, "lcb", { capabilityCostCeilingsUsd: [1.5] }), /below/);
  assert.throws(() => buildStudies(base, "swe", { capabilityBestOfN: 6 }), /raw-code/);
  const inherited = find(buildStudies({ ...raw, bestOfN: 3 }, "lcb"), "capability");
  assert.equal(config(inherited, "single-best-of-n").bestOfN, 3);
  assert.ok(inherited.conditions.filter(c => c.mode !== "single-best-of-n").every(c => c.config.bestOfN === undefined));
});

test("manager replacement changes only the manager role on repository tasks", () => {
  const group = find(buildStudies(base, "swe", { managerModel: model }), "manager-model");
  assert.deepEqual(group.conditions.map(c => c.id), ["manager-reference", "manager-cheap"]);
  const [a, b] = group.conditions.map(c => c.config);
  assert.deepEqual(b.models.roles, { manager: model });
  const { models, ...remaining } = b;
  assert.deepEqual(remaining, a);
  const { repo, ...raw } = base;
  assert.throws(() => buildStudies(raw, "lcb", { managerModel: model }), /repository tasks/);
});

test("prepare copies frozen public tasks and separates grader index from condition files", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chungus-study-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = join(root, "prepared"), output = join(root, "study");
  await mkdir(join(input, "tasks"), { recursive: true });
  const id = "case-" + "a".repeat(20), taskFile = `tasks/${id}.txt`;
  const task = { id, taskFile, repo: join(root, "reviewed-checkout"), baseCommit: "b".repeat(40) };
  await writeFile(join(input, taskFile), "Implement deterministic report formatting.\n");
  await writeFile(join(input, "manifest.json"), JSON.stringify({ schemaVersion: 1, graderId: "independent", repetitions: 3, tasks: [task], conditions: [] }));
  await writeFile(join(input, "grader-index.json"), JSON.stringify({ kind: "swe", dataset: "reviewed", datasetRevision: "pinned", graderId: "independent", tasks: [{ id, vendorId: "PRIVATE-INDEX" }] }));
  await writeFile(join(input, "conditions.json"), JSON.stringify(base));
  const plan = await prepareStudy(input, output);
  assert.equal(find(plan.studies, "capability").attempts, 12);
  assert.equal(find(plan.studies, "capability").nominalSettledCapUsd, 18);
  assert.equal(find(plan.studies, "capability").comparisons.length, 6);
  assert.equal(await readFile(join(output, taskFile), "utf8"), "Implement deterministic report formatting.\n");
  const publicManifest = await readFile(join(output, "context.json"), "utf8");
  assert.ok(!publicManifest.includes("PRIVATE-INDEX"));
  assert.equal(JSON.parse(publicManifest).conditions.length, 5);
  assert.ok((await readFile(join(output, "grader-index.json"), "utf8")).includes("PRIVATE-INDEX"));
  await assert.rejects(prepareStudy(input, output), /EEXIST/);
});

test("a study is not refused for its repetition count or total attempts", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chungus-study-large-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = join(root, "prepared"), output = join(root, "study");
  await mkdir(join(input, "tasks"), { recursive: true });
  const tasks = Array.from({ length: 30 }, (_, i) => ({ id: `case-${String(i).padStart(20, "0")}`, taskFile: `tasks/case-${String(i).padStart(20, "0")}.txt`,
    repo: join(root, "reviewed-checkout"), baseCommit: "b".repeat(40) }));
  for (const task of tasks) await writeFile(join(input, task.taskFile), "Ordinary maintenance task.\n");
  await writeFile(join(input, "manifest.json"), JSON.stringify({ schemaVersion: 1, graderId: "independent", repetitions: 101, tasks, conditions: [] }));
  await writeFile(join(input, "grader-index.json"), JSON.stringify({ kind: "swe", dataset: "reviewed", datasetRevision: "pinned", graderId: "independent",
    tasks: tasks.map(({ id }, i) => ({ id, vendorId: `V${i}` })) }));
  await writeFile(join(input, "conditions.json"), JSON.stringify(base));
  const plan = await prepareStudy(input, output);
  assert.equal(find(plan.studies, "capability").attempts, 30 * 101 * 4);
});

test("confirmatory LCB preparation blocks historical, unknown-date and partial-judge cohorts", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "chungus-primary-study-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = join(root, "prepared"), output = join(root, "study");
  await mkdir(join(input, "tasks"), { recursive: true });
  const tasks = ["a", "b"].map(c => ({ id: `case-${c.repeat(20)}`, taskFile: `tasks/case-${c.repeat(20)}.json` }));
  const privateTasks = tasks.map((t, i) => ({ id: t.id, vendorId: `fixture-${i}` }));
  for (const task of tasks) await writeFile(join(input, task.taskFile), "{}\n");
  await writeFile(join(input, "manifest.json"), JSON.stringify({ schemaVersion: 1, graderId: "independent", repetitions: 3, tasks, conditions: [] }));
  const { repo, ...raw } = base;
  await writeFile(join(input, "conditions.json"), JSON.stringify({ ...raw, bestOfN: 4 }));
  const index = { kind: "lcb", dataset: "reviewed-fixture", datasetRevision: "pinned", graderId: "independent", tasks: privateTasks };
  const save = () => writeFile(join(input, "grader-index.json"), JSON.stringify(index));
  await save();
  await assert.rejects(prepareStudy(input, output, { phase: "confirmatory" }), /primary cohort/);
  index.cohort = { purpose: "primary", modelProvider: "openai", modelId: "gpt-6-luna", modelCutoff: "2026-05-18",
    datasetAsOf: "2026-11-27", minimumTasks: 2, minimumMediumOrHardFraction: 0.5, selectionRule: "Synthetic unit fixture, not real study data",
    sourceUrl: "https://example.invalid/fixture", judgeAuditSha256: "d".repeat(64), tasks: privateTasks.map(t => ({ vendorId: t.vendorId,
      releaseDate: "2026-06-21", difficulty: "medium", officialPrivateCases: 5, gradedPrivateCases: 4 })) };
  await save();
  await assert.rejects(prepareStudy(input, output, { phase: "confirmatory" }), /complete private case/);
  index.cohort.tasks.forEach(t => { t.gradedPrivateCases = 5; });
  index.cohort.tasks[0].releaseDate = "2025-04-01";
  await save();
  await assert.rejects(prepareStudy(input, output, { phase: "confirmatory" }), /release date/);
  index.cohort.tasks[0].releaseDate = "2026-06-21";
  await save();
  const plan = await prepareStudy(input, output, { phase: "confirmatory", capabilityCostCeilingsUsd: [0.3] });
  assert.equal(plan.benchmarkKind, "lcb");
  assert.deepEqual(plan.cohort, index.cohort);
  assert.equal(find(plan.studies, "capability-cost-1").nominalSettledCapUsd, 9);
  assert.equal(find(plan.studies, "capability-cost-1").comparisons.length, 10);
});

test("benchmark conditions: every research configuration once, plus standalone Pi, with Jev and Luna's own effort levels", () => {
  const settings = { decisionModel: { provider: "typesafe", id: "jev-latest" }, decisionMode: "native-classifier",
    effortLevels: ["off", "low", "medium", "high", "xhigh", "max"] };
  const { conditions, studies } = benchmarkConditions(settings);
  const ids = conditions.map(c => c.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids[0], "native-pi");
  for (const id of ["pi-standard", "pi-single-budgeted", "pi-gvs5h", "pi-task-driven", "selected", "selected-retrieval", "selected-mask",
    "selected-mask-retrieval", "concise", "unblock", "no-manager", "decision-selection", "decision-retention",
    "decision-both", "entry", "heuristic-order", "model-order", "adaptive-effort"]) assert.ok(ids.includes(id), id);
  for (const id of ["no-finalizer", "early-stop"]) assert.ok(!ids.includes(id), `${id} requires public checks`);
  assert.ok(!ids.includes("full"), "the plain task-driven control appears once, as pi-task-driven");
  assert.ok(!ids.includes("manager-cheap"), "no second chat model was chosen");
  for (const c of conditions.filter(c => c.mode !== "native-pi")) {
    for (const key of ["maxCalls", "maxRounds", "maxCostUsd", "maxTokens", "timeoutMs", "sandbox"]) assert.equal(c.config[key], undefined, `${c.id} ${key}`);
    if (c.config.research?.decision?.mode === "native-classifier") assert.deepEqual(c.config.research.decision.model, settings.decisionModel);
    assert.equal(c.config.research?.decision?.maxCalls, undefined, `${c.id} has no decision-model request cap`);
  }
  assert.deepEqual(conditions.find(c => c.id === "adaptive-effort").config.research.scheduler.effortLevels, settings.effortLevels);
  const known = new Set(ids);
  for (const s of studies) for (const { baseline, condition } of s.comparisons) assert.ok(known.has(baseline) && known.has(condition), s.id);
  assert.ok(studies.find(s => s.id === "versus-native-pi").comparisons.every(c => c.baseline === "native-pi"));
});

test("the System Control study compares matched mapped and unmapped conditions against standalone Pi", () => {
  const decisionModel = { provider: "typesafe", id: "jev-latest" };
  const map = { builder: "openai/gpt-6.2-sol", variant: "criticality", maintain: { provider: "openai", id: "gpt-6-luna" } };
  const { conditions, studies } = benchmarkConditions({ decisionModel, decisionMode: "native-classifier", systemControl: map });
  assert.deepEqual(conditions.map(c => c.id),
    ["native-pi", "pi-standard", "pi-standard-map", "pi-task-driven", "pi-task-driven-map", "pi-task-driven-map-handoff"]);
  for (const mode of ["pi-standard", "pi-task-driven"]) {
    const plain = conditions.find(c => c.id === mode), mapped = conditions.find(c => c.id === mode + "-map");
    assert.equal(mapped.mode, plain.mode);
    assert.deepEqual(mapped.systemControl, map);
    const { decision, systemControl, ...matched } = mapped.config.research;
    const { decision: _decision, ...baseline } = plain.config.research;
    assert.deepEqual(matched, baseline);
    assert.deepEqual(decision.model, decisionModel);
    assert.deepEqual(systemControl, { localize: true, variant: map.variant, maintain: map.maintain });
  }
  assert.deepEqual(studies.find(s => s.id === "versus-native-pi").comparisons,
    conditions.slice(1).map(c => ({ baseline: "native-pi", condition: c.id })));
  assert.deepEqual(studies.find(s => s.id === "map").comparisons, ["pi-standard", "pi-task-driven"].map(mode =>
    ({ baseline: mode, condition: mode + "-map" })));
  const mapOnly = conditions.find(c => c.id === "pi-task-driven-map");
  const joint = conditions.find(c => c.id === "pi-task-driven-map-handoff");
  assert.deepEqual(joint.systemControl, { ...map, handoffTokens: 4096 });
  assert.deepEqual(joint.config, { ...mapOnly.config, research: { ...mapOnly.config.research,
    systemControl: { ...mapOnly.config.research.systemControl, handoffTokens: 4096 } } });
  assert.deepEqual(studies.find(s => s.id === "map-handoff").comparisons, [{ baseline: mapOnly.id, condition: joint.id }]);
});

test("the broad mapped matrix keeps all runnable Jev arms and shares its controls", () => {
  const settings = { decisionModel: { provider: "typesafe", id: "jev-latest" }, decisionMode: "native-classifier",
    effortLevels: ["low", "medium"] };
  const plain = benchmarkConditions(settings);
  const mapped = benchmarkConditions({ ...settings, systemControl: { builder: "none", variant: "plain",
    handoffTokens: 768, allConditions: true } });
  assert.deepEqual(mapped.conditions.slice(0, plain.conditions.length), plain.conditions);
  assert.deepEqual(mapped.conditions.slice(plain.conditions.length).map(c => c.id),
    ["pi-standard-map", "pi-task-driven-map", "pi-task-driven-map-handoff"]);
  assert.equal(mapped.conditions.at(-1).config.research.systemControl.handoffTokens, 768);
  const known = new Set(mapped.conditions.map(c => c.id));
  assert.equal(known.size, mapped.conditions.length);
  for (const study of mapped.studies) {
    for (const { baseline, condition } of study.comparisons) {
      assert.ok(known.has(baseline) && known.has(condition), study.id);
    }
  }
});
