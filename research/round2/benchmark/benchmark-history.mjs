// The benchmark history page: every run in a folder of harbor_benchmark.py runs, read from the runner's own
// records (plan.json, controls.json, trials.json). The runner does all grading and cost accounting; this page
// adds no price and re-grades nothing.
//
//   node benchmark-history.mjs RUNS_FOLDER [OUTPUT.html] [--watch]
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const sha = value => createHash("sha256").update(value).digest("hex");
const known = value => Number.isFinite(value) && value >= 0;
const read = file => readFile(file, "utf8");
async function optional(file) {
  try { return await read(file); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
}

/** One trial (or an attempt moved aside before it ran again) as the page shows it. An errored trial counts as Harbor graded it. */
export function measurement(row, source = "final") {
  const u = row.usage ?? {};
  const value = v => known(v) ? v : null;
  return { source, outcome: row.outcome ?? null, grade: row.outcome ? (row.outcome === "solved" ? 1 : 0) : null,
    error: row.error ?? null, usd: value(u.costUsd), complete: u.costComplete === true, sources: u.costSources ?? [],
    unpriced: value(u.unpricedCalls), decisionUsd: value(u.decisionCostUsd), calls: value(u.calls), input: value(u.inputTokens),
    output: value(u.outputTokens), cacheRead: value(u.cacheReadTokens), minutes: known(row.agentSec) ? row.agentSec / 60 : null,
    overLimit: row.overDeclaredLimit ?? null };
}

const total = (rows, field) => rows.reduce((v, r) => v + (r[field] ?? 0), 0);
const count = (rows, keep) => rows.filter(keep).length;
function mean(rows, field) {
  const measured = rows.filter(r => known(r[field]));
  return measured.length ? total(measured, field) / measured.length : null;
}
export function summarizeSlots(slots) {
  const settled = slots.map(s => s.effective).filter(Boolean);
  const all = slots.flatMap(s => s.records);
  return { planned: slots.length, settled: settled.length, solved: count(settled, r => r.outcome === "solved"),
    modelFailures: count(settled, r => r.outcome === "model failure"), harnessFailures: count(settled, r => r.outcome === "harness failure"),
    providerFailures: count(settled, r => r.outcome === "provider failure"),
    settledUsd: total(settled, "usd"), allUsd: total(all, "usd"), allRecords: all.length,
    partial: count(settled, r => !r.complete), partialAll: count(all, r => !r.complete),
    priced: count(settled, r => known(r.usd)), pricedAll: count(all, r => known(r.usd)),
    decisionUsd: total(settled, "decisionUsd"), minutes: mean(settled, "minutes"), overLimit: count(settled, r => r.overLimit === true),
    input: mean(settled, "input"), output: mean(settled, "output"), cacheRead: mean(settled, "cacheRead"),
    calls: mean(settled, "calls"), unpriced: total(all, "unpriced") };
}

const slotKey = (task, setup, attempt) => JSON.stringify([task, setup, attempt]);

async function loadRun(dir, root, plan) {
  const controls = JSON.parse(await optional(join(dir, "controls.json")) ?? "{}");
  const recorded = JSON.parse(await optional(join(dir, "trials.json")) ?? '{"trials":[],"archived":[]}');
  const tasks = plan.tasks.filter(t => controls[t.id]?.eligible === true);
  const finals = new Map(recorded.trials.map(r => [slotKey(r.task, r.setup, r.attempt), measurement(r)]));
  const archived = new Map();
  for (const r of recorded.archived) {
    const key = slotKey(r.task, r.setup, r.attempt);
    archived.set(key, [...archived.get(key) ?? [], measurement(r, r.reason)]);
  }
  const slots = [];
  for (const task of tasks) for (const setup of plan.setups) for (let attempt = 1; attempt <= plan.attempts; attempt++) {
    const key = slotKey(task.id, setup.id, attempt), effective = finals.get(key) ?? null;
    slots.push({ task: task.id, setup: setup.id, attempt, effective, records: [...archived.get(key) ?? [], ...effective ? [effective] : []] });
  }
  const comparison = [plan.source.dataset, plan.source.revision, plan.piVersion, plan.model, plan.thinking, plan.taskTimeLimits];
  return { version: plan.version, preparedAt: (await stat(join(dir, "plan.json"))).mtime.toISOString(), directory: relative(root, dir),
    dataset: plan.source.dataset, revision: plan.source.revision, model: plan.model, thinking: plan.thinking, attempts: plan.attempts,
    sha: plan.implementationSha256, comparison: sha(JSON.stringify(comparison)), controls: tasks.length, prices: plan.prices,
    decisionModels: plan.decisionModels, taskTimeLimits: plan.taskTimeLimits,
    taskIdentities: Object.fromEntries(tasks.map(t => [t.id, t.taskChecksum])),
    setups: plan.setups.map(s => ({ id: s.id, agent: s.agent, mode: s.mode, settings: s.settingsSha256,
      ...summarizeSlots(slots.filter(slot => slot.setup === s.id)) })), slots };
}

export async function collectHistory(root) {
  const dirs = (await readdir(root, { withFileTypes: true })).filter(d => d.isDirectory());
  const runs = [], skipped = [];
  for (const dir of dirs.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(root, dir.name), text = await optional(join(path, "plan.json"));
    if (!text) continue;
    const plan = JSON.parse(text);
    if (plan.schemaVersion !== 3) {
      const reason = Number.isInteger(plan.schemaVersion) && plan.schemaVersion < 3
        ? `prepared before failures were classified three ways (plan schema ${plan.schemaVersion}); see snapshots/2026-12-01`
        : "not prepared by this version of harbor_benchmark.py";
      skipped.push({ directory: dir.name, reason });
    } else runs.push(await loadRun(path, root, plan));
  }
  if (!runs.length) throw new Error("No benchmark runs prepared by harbor_benchmark.py in " + root);
  runs.sort((a, b) => a.preparedAt.localeCompare(b.preparedAt) || a.directory.localeCompare(b.directory));
  return { generatedAt: new Date().toISOString(), runs, skipped };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const watch = args.includes("--watch");
  const [root, output = root && join(root, "history.html")] = args.filter(arg => arg !== "--watch");
  if (!root) {
    console.error("Usage: node benchmark-history.mjs RUNS_FOLDER [OUTPUT.html] [--watch]");
    process.exit(2);
  }
  async function refresh() {
    const data = await collectHistory(resolve(root));
    const template = await read(new URL("./benchmark-history.html", import.meta.url));
    const page = template.replace("<!-- HISTORY_DATA -->", () => JSON.stringify(data).replaceAll("<", "\\u003c"));
    await mkdir(dirname(output), { recursive: true });
    const temp = output + "." + randomUUID() + ".tmp";
    try { await writeFile(temp, page); await rename(temp, output); }
    finally { await rm(temp, { force: true }); }
    console.log(resolve(output));
  }
  if (!watch) await refresh();
  if (watch) {
    // The runner rewrites trials.json after every settled trial. Poll these small files only.
    async function signature() {
      const dirs = (await readdir(root, { withFileTypes: true })).filter(d => d.isDirectory());
      const digests = await Promise.all(dirs.map(async d => [d.name, ...await Promise.all(["plan.json", "controls.json", "trials.json"]
        .map(async f => sha(await optional(join(root, d.name, f)) ?? "")))]));
      return JSON.stringify(digests.sort((a, b) => a[0].localeCompare(b[0])));
    }
    let previous;
    for (;;) {
      const current = await signature();
      if (current !== previous) {
        try { await refresh(); previous = current; } catch (e) { console.error(e.message); }
      }
      await new Promise(resolve => setTimeout(resolve, 30000));
    }
  }
}
