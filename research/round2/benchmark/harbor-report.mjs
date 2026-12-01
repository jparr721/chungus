// Offline, dependency-free visualization of versioned native Harbor receipts.
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const value = n => typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null;
const sum = values => values.some(n => n === null) ? null : values.reduce((a, b) => a + b, 0);
const number = (n, unit = "") => n === null ? "—" : n.toLocaleString("en-US", { maximumFractionDigits: 4 }) + unit;
const html = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const comparable = ["dataset", "revision", "sourceTreeSha256", "taskId", "baseCommit", "taskChecksum",
  "verifierSha256", "model", "thinking", "piVersion", "budgetCalls", "timeoutSec"];

function grade(result, plan, arm) {
  if (!result) return null;
  const expected = arm === "chungus" ? "chungus-pi-diagnostic" : arm;
  if (result.task_name !== plan.taskName || result.task_checksum !== plan.taskChecksum || result.agent_info?.name !== expected)
    throw new Error("Harbor trial identity differs from the version plan");
  const rewards = result.verifier_result?.rewards;
  return result.exception_info === null && result.reward_valid === true && rewards &&
    Object.keys(rewards).length === 1 && [0, 1].includes(rewards.reward) ? rewards.reward : null;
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

function chungusUsage(result, plan) {
  const receipt = result?.agent_result?.metadata?.chungus;
  if (!receipt) return null;
  for (const key of ["version", "taskId", "baseCommit", "model", "thinking", "piVersion", "budgetCalls"])
    if (receipt[key] !== plan[key]) throw new Error("Chungus receipt identity differs from the version plan");
  if (!receipt.usage) return null;
  const u = receipt.usage;
  const resultUsage = Object.fromEntries(["calls", "inputTokens", "outputTokens", "cachedInputTokens", "cacheWriteTokens",
    "reasoningTokens", "costUsd", "decisionCalls", "decisionCostUsd"].map(key => [key, value(u[key])]));
  return { ...resultUsage, costKind: resultUsage.costUsd === null ? "unknown" :
    ["billed", "estimated", "mixed"].includes(u.costKind) ? u.costKind : "unknown" };
}

function elapsed(timing) {
  const a = Date.parse(timing?.started_at), b = Date.parse(timing?.finished_at);
  return Number.isFinite(a) && Number.isFinite(b) && b >= a ? (b - a) / 1000 : null;
}

export function versionResult(plan, results, piEvents) {
  if (!plan || plan.schemaVersion !== 1 || plan.phase !== "diagnostic" ||
    comparable.some(key => plan[key] === undefined) || typeof plan.version !== "string" ||
    !/^[a-f0-9]{64}$/.test(plan.implementationSha256)) throw new Error("Expected a frozen versioned diagnostic plan");
  const controls = { baseline: grade(results.nop, plan, "nop"), reference: grade(results.oracle, plan, "oracle") };
  const controlValid = controls.baseline === 0 && controls.reference === 1;
  const arms = ["pi", "chungus"].map(arm => {
    const raw = results[arm];
    const officialGrade = grade(raw, plan, arm);
    return { arm, state: !raw ? "pending" : officialGrade === null || !controlValid ? "ungraded" : "graded",
      grade: controlValid ? officialGrade : null,
      elapsedSec: elapsed(raw?.agent_execution),
      usage: arm === "pi" ? piUsage(piEvents, raw?.agent_result) : chungusUsage(raw, plan) };
  });
  return { plan, controls, controlValid, arms };
}

function plot(title, subtitle, versions, accessor, formatter) {
  const rows = versions.flatMap(v => v.arms.map(a => ({ version: v.plan.version, ...a, metric: accessor(a) })));
  const width = 610, rowHeight = 31, top = 26, left = 175, right = 120, span = width - left - right;
  const height = top + rowHeight * rows.length + 20;
  const max = Math.max(1e-12, ...rows.flatMap(r => r.metric === null ? [] : [r.metric]));
  const marks = rows.map((row, index) => {
    const y = top + index * rowHeight;
    const name = row.version.length > 19 ? row.version.slice(0, 18) + "…" : row.version;
    const label = html(name + " · " + (row.arm === "pi" ? "Pi" : "Chungus"));
    const color = row.arm === "pi" ? "#2876a3" : "#b76324";
    const bar = row.metric === null ? "" : `<rect x="${left}" y="${y - 10}" width="${row.metric / max * span}" height="18" rx="2" fill="${color}"/>`;
    return `<text x="5" y="${y + 4}" class="label">${label}</text><rect x="${left}" y="${y - 10}" width="${span}" height="18" rx="2" fill="#e2e6eb"/>${bar}<text x="${width - right + 8}" y="${y + 4}" class="value">${html(formatter(row.metric, row))}</text>`;
  }).join("");
  return `<section class="chart"><h2>${html(title)}</h2><p>${html(subtitle)}</p><svg role="img" aria-label="${html(title)} by version and agent" viewBox="0 0 ${width} ${height}"><title>${html(title)}</title>${marks}</svg></section>`;
}

export function renderReport(versions) {
  if (!versions.length) throw new Error("Supply at least one version");
  if (new Set(versions.map(v => v.plan.version)).size !== versions.length) throw new Error("Version labels must be unique");
  const first = versions[0].plan;
  if (versions.some(v => comparable.some(key => v.plan[key] !== first[key])))
    throw new Error("Do not compare different tasks, model versions, effort, or budgets in one plot");
  const table = versions.flatMap(v => v.arms.map(a => `<tr><td>${html(v.plan.version)}</td><td>${a.arm === "pi" ? "Standalone Pi" : "Chungus"}</td><td>${a.grade === null ? a.state : a.grade ? "Solved" : "Not solved"}</td><td>${number(a.usage?.calls ?? null)}</td><td>${number(a.usage?.inputTokens ?? null)}</td><td>${number(a.usage?.outputTokens ?? null)}</td><td>${number(a.usage?.costUsd ?? null, " USD")}</td><td>${html(a.usage?.costKind ?? "unknown")}</td><td>${number(a.elapsedSec, " s")}</td></tr>`)).join("");
  const charts = [
    plot("Official task result", "Binary reward: 1 solved, 0 not solved; pending is not a failure.", versions, a => a.grade, n => n === null ? "Pending" : n ? "Solved" : "Not solved"),
    plot("Input tokens", "Includes cache reads and writes.", versions, a => a.usage?.inputTokens ?? null, n => number(n)),
    plot("Output tokens", "Includes provider-accounted reasoning.", versions, a => a.usage?.outputTokens ?? null, n => number(n)),
    plot("Cache-read tokens", "Subset of total input, not an additional charge.", versions, a => a.usage?.cachedInputTokens ?? null, n => number(n)),
    plot("Inference cost", "USD; estimated and billed costs are identified.", versions, a => a.usage?.costUsd ?? null, (n, row) => n === null ? "—" : number(n) + " " + (row.usage?.costKind ?? "unknown")),
    plot("Agent execution time", "Excludes environment setup and official verification.", versions, a => a.elapsedSec, n => number(n, " s")),
  ].join("");
  const controlRows = versions.map(v => `<li>${html(v.plan.version)} (${html(v.plan.implementationSha256.slice(0, 10))}): no-op ${v.controls.baseline ?? "pending"}, oracle ${v.controls.reference ?? "pending"} · ${v.controlValid ? "passed" : "not validated"}</li>`).join("");
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Chungus benchmark history</title>
<style>body{margin:0;background:#f7f8fa;color:#17212b;font:15px system-ui}main{max-width:1180px;margin:auto;padding:28px}h1{margin:0 0 8px}h2{font-size:17px;margin:0}p{margin:6px 0 12px;color:#465461} .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,510px),1fr));gap:18px}.chart{background:#fff;border:1px solid #dfe4e9;border-radius:8px;padding:15px;min-width:0}svg{width:100%;display:block}.label,.value{font-size:11px;fill:#17212b}.legend{display:flex;gap:16px;flex-wrap:wrap}.legend span:before{content:"";display:inline-block;width:10px;height:10px;margin-right:7px;background:var(--series)}.tablewrap{overflow-x:auto}table{width:100%;border-collapse:collapse;text-align:right;font-variant-numeric:tabular-nums}th,td{padding:10px;border-bottom:1px solid #dfe4e9;white-space:nowrap}th:first-child,td:first-child,th:nth-child(2),td:nth-child(2){text-align:left}ul{padding-left:20px}</style>
<main><h1>Chungus benchmark history</h1><p>${html(first.dataset)} · ${html(first.revision)} · ${html(first.model)} / ${html(first.thinking)} · ${first.budgetCalls == null ? "no model-turn limit" : `${first.budgetCalls} model turns`}, ${first.timeoutSec == null ? "no agent deadline" : `${first.timeoutSec}s task deadline`}</p>
<p>Single-task diagnostic: ${html(first.taskId)}. This page tracks measurements across versions, not statistically established capability improvement. Missing values remain unknown.</p>
<div class="legend"><span style="--series:#2876a3">Standalone Pi</span><span style="--series:#b76324">Chungus</span></div><ul>${controlRows}</ul>
<div class="grid">${charts}</div><h2 style="margin-top:25px">Recorded measurements</h2><div class="tablewrap"><table><thead><tr><th>Version</th><th>Agent</th><th>Result</th><th>Calls</th><th>Input</th><th>Output</th><th>Cost</th><th>Cost type</th><th>Time</th></tr></thead><tbody>${table}</tbody></table></div></main></html>`;
}

async function optional(path) {
  try { return await readFile(path, "utf8"); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
}
export async function loadVersion(directory) {
  const plan = JSON.parse(await readFile(join(directory, "pair-plan.json"), "utf8"));
  const results = Object.fromEntries(await Promise.all(["nop", "oracle", "pi", "chungus"].map(async arm => {
    const raw = await optional(join(directory, "trials", arm, "result.json"));
    return [arm, raw === null ? null : JSON.parse(raw)];
  })));
  return versionResult(plan, results, await optional(join(directory, "trials", "pi", "agent", "pi.txt")));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [output, ...directories] = process.argv.slice(2);
  if (!output || !directories.length) throw new Error("Usage: node harbor-report.mjs REPORT.html RUN_DIRECTORY [RUN_DIRECTORY ...]");
  await writeFile(output, renderReport(await Promise.all(directories.map(loadVersion))));
}
