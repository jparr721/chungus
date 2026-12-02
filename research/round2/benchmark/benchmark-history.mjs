import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { accountInferenceEvents } from "../../../src/usage.ts";

const defaultRoot = join(homedir(), ".cache/chungus/benchmarks/swe-rebench-july-2026/benchmarks");
const pricePerMillion = 0.042; // TypeSafe public Jev reference price, verified 2026-12-01.
const sha = value => createHash("sha256").update(value).digest("hex");
const known = value => Number.isFinite(value) && value >= 0;
const read = file => readFile(file, "utf8");
const value = n => typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null;
const sum = values => values.some(n => n === null) ? null : values.reduce((a, b) => a + b, 0);
async function optional(file) {
  try { return await read(file); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
}

// Receipts take precedence over a list-price estimate. Map and Jev are subsets of the total.
export function eventCosts(events) {
  const audit = accountInferenceEvents(events);
  if (!audit) throw new Error("Unusable event journal");
  const roles = new Map(events.filter(e => e.type === "inference_start").map(e => [e.id, e.role]));
  const out = { usd: 0, mapUsd: 0, jevUsd: 0, unpriced: audit.callsPending, complete: false, calls: audit.callsStarted };
  for (const e of events) {
    if (e.type !== "inference_end") continue;
    const u = e.usage ?? {};
    const jev = e.provider === "typesafe" && ["jev-latest", "jev-1.13.0", "jev-1.14.0"].includes(e.model)
      && (!e.responseModel || ["jev-latest", "jev-1.13.0", "jev-1.14.0"].includes(e.responseModel));
    let usd = u.billedUsd ?? u.estimatedUsd;
    if (!known(usd) && jev && [u.inputTokens, u.cacheReadTokens, u.cacheWriteTokens].every(known))
      usd = (u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens) * pricePerMillion / 1e6;
    if (!known(usd)) { out.unpriced++; continue; }
    out.usd += usd;
    if (roles.get(e.id) === "system-control:build") out.mapUsd += usd;
    if (e.provider === "typesafe") out.jevUsd += usd;
  }
  if (out.unpriced > 0 && out.unpriced === audit.callsStarted) out.usd = null;
  out.complete = audit.runEnded && audit.runEndValid && out.unpriced === 0;
  return out;
}

// Read raw Pi events instead of trusting aggregate totals that can silently
// sum an absent receipt as zero. Cross-check known totals against Harbor.
export function piUsage(lines, harbor) {
  if (typeof lines !== "string" || !harbor) return null;
  const receipts = [];
  for (const line of lines.split("\n")) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; } // installer/CLI diagnostics
    if (event.type === "message_end" && event.message?.role === "assistant") receipts.push(event.message.usage ?? {});
  }
  if (!receipts.length) return null;
  const total = key => sum(receipts.map(r => value(r[key])));
  let inputTokens = sum([total("input"), total("cacheRead"), total("cacheWrite")]);
  let outputTokens = total("output"), cachedInputTokens = total("cacheRead");
  let costUsd = sum(receipts.map(r => value(r.cost?.total)));
  if (inputTokens !== value(harbor.n_input_tokens)) inputTokens = null;
  if (outputTokens !== value(harbor.n_output_tokens)) outputTokens = null;
  if (cachedInputTokens !== value(harbor.n_cache_tokens)) cachedInputTokens = null;
  if (costUsd === null || value(harbor.cost_usd) === null || Math.abs(costUsd - harbor.cost_usd) > 1e-8) costUsd = null;
  return { calls: receipts.length, inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens: total("cacheWrite"),
    reasoningTokens: total("reasoning"), costUsd, costKind: costUsd === null ? "unknown" : "estimated" };
}

const total = (rows, field) => rows.reduce((v, r) => v + (r[field] ?? 0), 0);
function mean(rows, field) {
  const measured = rows.filter(r => known(r[field]));
  return measured.length ? total(measured, field) / measured.length : null;
}
export function summarizeSlots(slots) {
  const graded = slots.map(s => s.effective).filter(r => r?.grade != null);
  const all = slots.flatMap(s => s.records);
  const solved = total(graded, "grade");
  return { planned: slots.length, graded: graded.length, solved, errors: slots.filter(s => s.effective?.grade === null).length,
    gradedUsd: total(graded, "usd"), allUsd: total(all, "usd"), allRecords: all.length,
    partial: graded.filter(r => !r.complete).length, partialAll: all.filter(r => !r.complete).length,
    priced: graded.filter(r => known(r.usd)).length, pricedAll: all.filter(r => known(r.usd)).length,
    mapUsd: total(graded, "mapUsd"), jevUsd: total(graded, "jevUsd"), minutes: mean(graded, "minutes"),
    input: mean(graded, "input"), output: mean(graded, "output"), cacheRead: mean(graded, "cacheRead"),
    calls: mean(graded, "calls"), unpriced: total(all, "unpriced") };
}

async function record(directory, task, condition, name, plan, source) {
  const path = join(directory, "result.json");
  const raw = await optional(path);
  const result = raw ? JSON.parse(raw) : null;
  if (!result && !source.startsWith("interrupted")) return null;
  const native = condition.mode === "native-pi";
  if (result && (result.trial_name !== name || result.task_name !== task.taskName || result.task_checksum !== task.taskChecksum ||
    result.agent_info?.name !== (native ? "pi" : "chungus-pi-diagnostic"))) throw new Error("Receipt identity mismatch: " + path);
  const agent = result?.agent_result;
  const meta = agent?.metadata?.chungus;
  if (meta && (meta.version !== plan.version || meta.condition !== condition.id || meta.baseCommit !== task.baseCommit))
    throw new Error("Candidate metadata differs from plan: " + path);
  const rewards = result?.verifier_result?.rewards;
  const grade = result && !result.exception_info && result.reward_valid === true && [0, 1].includes(rewards?.reward)
    && Object.keys(rewards).length === 1 ? rewards.reward : null;
  const phase = result?.agent_execution;
  const elapsed = (Date.parse(phase?.finished_at) - Date.parse(phase?.started_at)) / 60000;
  const metrics = { source, grade, receipt: raw ? sha(raw) : null, error: result?.exception_info?.exception_type ?? null,
    minutes: known(elapsed) ? elapsed : null, input: agent?.n_input_tokens ?? null, output: agent?.n_output_tokens ?? null,
    cacheRead: agent?.n_cache_tokens ?? null, calls: null, usd: null, mapUsd: null, jevUsd: null,
    complete: false, unpriced: null };
  if (native) {
    const usage = piUsage(await optional(join(directory, "agent/pi.txt")), agent);
    metrics.usd = usage?.costUsd ?? (known(agent?.cost_usd) ? agent.cost_usd : null);
    metrics.calls = usage?.calls ?? null;
    metrics.complete = known(usage?.costUsd);
    metrics.mapUsd = 0;
    metrics.jevUsd = 0;
  } else {
    const lines = await optional(join(directory, "agent/chungus-events.jsonl"));
    if (lines?.trim()) Object.assign(metrics, eventCosts(lines.trim().split("\n").map(line => JSON.parse(line))));
    else if (known(agent?.cost_usd)) Object.assign(metrics, { usd: agent.cost_usd, complete: true, calls: meta?.usage?.calls ?? null });
  }
  return metrics;
}

const slotKey = (task, condition, attempt) => JSON.stringify([task, condition, attempt]);
const trialName = (plan, task, condition, attempt) =>
  [task.id, condition.id + "-" + attempt, ...(plan.runNamespace ? [plan.runNamespace] : [])].join("__");

async function loadRun(dir, root) {
  const planPath = join(dir, "plan.json");
  const rawPlan = await read(planPath);
  const plan = JSON.parse(rawPlan);
  const controls = JSON.parse(await optional(join(dir, "controls.json")) ?? "{}");
  const tasks = plan.tasks.filter(t => controls[t.id]?.eligible && controls[t.id]?.nop === 0 && controls[t.id]?.oracle === 1);
  const slots = new Map();
  const archives = new Map();
  for (const task of tasks) {
    const trialDir = join(dir, "trials", task.id);
    let list;
    try { list = await readdir(trialDir); } catch (e) { if (e.code !== "ENOENT") throw e; list = []; }
    for (const a of list.filter(s => s.includes(".interrupted-"))) {
      const prefix = a.split(".interrupted-")[0];
      if (!archives.has(prefix)) archives.set(prefix, []);
      archives.get(prefix).push(join(trialDir, a));
    }
    for (const c of plan.conditions) for (let attempt = 1; attempt <= plan.attempts; attempt++) {
      const name = trialName(plan, task, c, attempt);
      const original = await record(join(trialDir, name), task, c, name, plan, "original");
      const records = [];
      for (const archive of archives.get(name) ?? []) records.push(await record(archive, task, c, name, plan, "interrupted"));
      if (original) records.push(original);
      slots.set(slotKey(task.id, c.id, attempt), { task: task.id, condition: c.id, attempt, effective: original, records });
    }
  }
  const retryDir = join(root, "retries", basename(dir));
  const retryText = await optional(join(retryDir, "plan.json"));
  let retrySha = null;
  if (retryText) {
    const rp = JSON.parse(retryText);
    if (rp.retrySource?.planSha256 !== sha(rawPlan) || rp.version !== plan.version)
      throw new Error("Retry points to a different source plan: " + retryDir);
    retrySha = rp.implementationSha256;
    const manifest = JSON.parse(await read(join(retryDir, "retry-trials.json")));
    const seen = new Set();
    for (const item of manifest) {
      const key = slotKey(item.task, item.condition, item.attempt);
      const slot = slots.get(key);
      if (!slot?.effective || slot.effective.grade !== null || slot.effective.receipt !== item.sourceReceiptSha256 || seen.has(key))
        throw new Error("Invalid retry source receipt: " + key);
      seen.add(key);
      const task = tasks.find(t => t.id === item.task), c = plan.conditions.find(c => c.id === item.condition);
      const name = trialName(rp, task, c, item.attempt);
      const retryParent = join(retryDir, "trials", task.id);
      let siblings;
      try { siblings = await readdir(retryParent); } catch (e) { if (e.code !== "ENOENT") throw e; siblings = []; }
      for (const a of siblings.filter(s => s.startsWith(name + ".interrupted-")))
        slot.records.push(await record(join(retryParent, a), task, c, name, rp, "interrupted retry"));
      const retry = await record(join(retryParent, name), task, c, name, rp, "retry");
      slot.effective = retry;
      slot.retry = true;
      if (retry) slot.records.push(retry);
    }
  }
  const rows = [...slots.values()];
  const comparison = [plan.dataset, plan.revision, plan.piVersion, plan.model, plan.thinking, plan.budgetCalls, plan.timeoutSec];
  return { version: plan.version, preparedAt: (await stat(planPath)).mtime.toISOString(), directory: relative(root, dir), dataset: plan.dataset, revision: plan.revision,
    model: plan.model, thinking: plan.thinking, attempts: plan.attempts, sha: plan.implementationSha256, retrySha,
    comparison: sha(JSON.stringify(comparison)), controls: tasks.length, taskIdentities: Object.fromEntries(tasks.map(t => [t.id, t.taskChecksum])),
    conditions: plan.conditions.map(c => ({ id: c.id, config: c.configSha256,
      ...summarizeSlots(rows.filter(s => s.condition === c.id)) })), slots: rows };
}

export async function collectHistory(root) {
  const dirs = (await readdir(root, { withFileTypes: true })).filter(d => d.isDirectory() && d.name !== "retries");
  const runs = [];
  for (const dir of dirs.sort((a,b) => a.name.localeCompare(b.name))) {
    const path = join(root, dir.name);
    if (await optional(join(path, "plan.json"))) runs.push(await loadRun(path, root));
  }
  if (!runs.length) throw new Error("No benchmark plans in " + root);
  runs.sort((a, b) => a.preparedAt.localeCompare(b.preparedAt) || a.directory.localeCompare(b.directory));
  return { generatedAt: new Date().toISOString(), jevUsdPerMillion: pricePerMillion, runs };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const watch = args.includes("--watch");
  const [root = defaultRoot, output = join(root, "history.html")] = args.filter(arg => arg !== "--watch");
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
    // Every settled trial publishes summary.json. Poll these small files only.
    async function signature() {
      const dirs = (await readdir(root, { withFileTypes: true })).filter(d => d.isDirectory() && d.name !== "retries");
      const digests = await Promise.all(dirs.map(async d => {
        const base = join(root, d.name), retry = join(root, "retries", d.name);
        return [d.name, ...await Promise.all([join(base, "plan.json"), join(base, "summary.json"),
          join(retry, "retry-trials.json"), join(retry, "summary.json")].map(async f => sha(await optional(f) ?? "")))];
      }));
      return JSON.stringify(digests.sort((a,b) => a[0].localeCompare(b[0])));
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
