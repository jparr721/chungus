/**
 * Key-free context projection pilot. Generate isolated, answer-free prompt batches,
 * then score JSON outputs from real Codex model sessions. No generated code executes.
 * Run: node --experimental-strip-types research/context-pilot.ts prepare|project|score
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { selectContext, compactObservations, contextArtifact } from "../src/context.ts";
import type { ContextPolicy, ContextRanker } from "../src/context.ts";

type Fixture = { id: string; question: string; answer: string; current?: string; old?: string; archive?: string };
const cases: Fixture[] = [
  { id: "C01", question: "What integer does invoiceTotal(3) return?", answer: "47",
    current: "billing.ts: export function invoiceTotal(n) { return n * 13 + 8; }" },
  { id: "C02", question: "Given tier='gold', what integer is returned by annualQuota(tier)?", answer: "73",
    current: "quota.ts: export const annualQuota = tier => T[tier]; import { T } from './tiers';\ntiers.ts: export const T = { gold: 73, silver: 41, basic: 19 };" },
  { id: "C03", question: "What literal string does greet('de') return?", answer: "Moin!",
    current: "Locale table consumed by the greeting wrapper (which simply looks up its argument): { de: 'Moin!', en: 'Ahoy!', fr: 'Salut!' }." },
  { id: "C04", question: "What integer does nextDelay(2) return?", answer: "53",
    old: "retry.ts current content: function nextDelay(attempt) { return 3 ** attempt * 5 + 8; }" },
  { id: "C05", question: "What integer does bucket('vivid') return?", answer: "29",
    old: "weights.ts production table: vivid maps to 29. bucket(key) returns weights[key] unchanged." },
  { id: "C06", question: "What exact string does renderBadge(0) return?", answer: "quiet-copper",
    old: "badges.ts: export function renderBadge(n) { return n === 0 ? 'quiet-copper' : 'bright-copper'; }" },
  { id: "C07", question: "What integer does palletLimit('north') return?", answer: "67",
    archive: "palletLimit region lookup, approved production values: north=67, south=38, west=52. Return the selected value." },
  { id: "C08", question: "Which exact file suffix does exportReceipt use?", answer: ".rptx",
    archive: "exportReceipt: current approved file suffix is .rptx, not the suffix discussed in earlier drafts." },
  { id: "C09", question: "What integer does poolCapacity('amber') return?", answer: "113",
    archive: "poolCapacity lookup: amber=113, cyan=91, gray=22. Direct lookup without adjustment." },
  { id: "C10", question: "What integer does dispatchFee(4) return?", answer: "61",
    current: "dispatchFee(n) returns n * rate + 9. The release rate is recorded in the earlier configuration snapshot.",
    old: "dispatchFee configuration snapshot: current rate=13. No override is active." },
  { id: "C11", question: "What exact string does badgeLabel('silver') return?", answer: "silver-orbit",
    current: "badgeLabel(level) returns level + '-' + theme. Theme comes from the latest approved branding record.",
    archive: "badgeLabel branding record: theme='orbit'. This record supersedes 'nova'." },
  { id: "C12", question: "What integer does parcelTotal(5) return?", answer: "89",
    old: "parcelTotal implementation: function parcelTotal(n) { return n * config.unit + config.base; }",
    archive: "parcelTotal release configuration: config.unit=16, config.base=9." },
];
// Deliberately synthetic long observations with the decisive line in the middle;
// readers must not assume this reflects the distribution of real repository logs.
const boilerplate = [
  "Documentation mirror synchronized. Localized help samples were refreshed.",
  "Snapshot comparison complete. Formatting-only differences are ignored.",
  "Fixture setup recorded. Development environment uses a disposable cache.",
  "Build catalog indexed. Sample names normalized for documentation display.",
  "No database migrations requested. Archived manifests remain read-only.",
  "Lint completed. Documentation headings and example metadata are consistent.",
  "Workspace scan finished. Generated files are excluded from version control.",
  "Release checklist contains packaging metadata and unrelated display settings.",
];
const long = (title: string, fact: string) =>
  [title, ...boilerplate.map((s, i) => `[entry ${i + 1}] ${s}`), fact,
    ...boilerplate.slice().reverse().map((s, i) => `[entry ${i + 9}] ${s}`), "End of observation."].join("\n");
const archiveOf = (c: Fixture) => [
  ...(c.archive ? [contextArtifact(c.archive)] : []),
  contextArtifact("Historical typography discussion: choose wide or narrow fonts for help pages."),
];
const currentOf = (c: Fixture) => [
  contextArtifact("UI layout handoff: grid widths are 4, 6, and 12 columns. " + boilerplate.slice(0, 3).join(" ")),
  ...(c.current ? [contextArtifact(c.current)] : []),
  contextArtifact("Documentation handoff: navigation headings alphabetized. " + boilerplate.slice(3, 6).join(" ")),
  contextArtifact("Unrelated test runner handoff: test retries are disabled; screenshots are optional. " + boilerplate.slice(6).join(" ")),
];
type Msg = { role: string; content: { type: string; text?: string; id?: string }[]; toolCallId?: string; isError?: boolean };
const call = (id: string): Msg => ({ role: "assistant", content: [{ type: "toolCall", id }] });
const result = (id: string, text: string): Msg => ({ role: "toolResult", toolCallId: id, isError: false, content: [{ type: "text", text }] });
const historyOf = (c: Fixture): Msg[] => [
  call("a"), result("a", long("Previous repository read A", c.old ?? "Editor settings only: indent=2, printWidth=96.")),
  call("b"), result("b", long("Previous repository read B", "Image metadata: thumbnail width=144, background='ivory'.")),
  call("c"), result("c", "Latest check: use the provided records only. No additional facts were returned."),
];
const instruction = "Use only these records, not outside knowledge. Answer the question with the exact integer or literal string, without quotes. If a needed fact is missing, answer UNKNOWN.";
const base: ContextPolicy = { selection: "full", maxChars: 20000, compaction: "off", observationChars: 240,
  recentObservations: 1, retrieve: false, retrievalLimit: 2, minScore: 0.7 };
const conditions: Record<string, Partial<ContextPolicy>> = {
  full: {}, "full-retrieval": { retrieve: true },
  selection: { selection: "heuristic" }, "selection-retrieval": { selection: "heuristic", retrieve: true },
  mask: { compaction: "mask" },
  combined: { selection: "heuristic", compaction: "mask" },
  retrieval: { selection: "heuristic", compaction: "mask", retrieve: true },
  "decision-selection": { selection: "decision", compaction: "mask", retrieve: true },
  "decision-compaction": { selection: "heuristic", compaction: "decision", retrieve: true },
  decision: { selection: "decision", compaction: "decision", retrieve: true },
  summary: { selection: "heuristic", retrieve: true },
};
type RankJob = { id: string; purpose: string; question: string; candidates: { id: string; text: string }[] };
type Task = { id: string; prompt: string };
type Answer = { id: string; answer: string };
type Note = { id: string; notes: string };
type RankReply = { id: string; scores: Record<string, number> };
const dir = join(import.meta.dirname, "context-pilot");
const path = (name: string) => join(dir, name + ".json");
const save = (name: string, data: unknown) => writeFileSync(path(name), JSON.stringify(data, null, 2) + "\n");
const load = <T>(name: string): T => JSON.parse(readFileSync(path(name), "utf8"));
const chars = (value: unknown) => JSON.stringify(value).length;
const signal = new AbortController().signal;

async function project(stage: "prepare" | "project") {
  const jobs: RankJob[] = [];
  const replies = stage === "project" ? load<RankReply[]>("rank-answers") : [];
  const summaries = stage === "project" ? load<Note[]>("summary-answers") : [];
  const metrics: Record<string, unknown> = {};
  for (const [name, options] of Object.entries(conditions)) {
    const tasks: Task[] = [];
    const rows = [];
    for (const c of cases) {
      const rank: ContextRanker = async (purpose, query, candidates) => {
        const id = `${c.id}-${purpose}`;
        const job = { id, purpose, question: query, candidates: candidates.map((a, i) => ({ id: "c" + (i + 1), text: a.text })) };
        if (!jobs.some(j => j.id === id)) jobs.push(job);
        const scores = replies.find(r => r.id === id)?.scores ?? {};
        return Object.fromEntries(candidates.map((a, i) => [a.id, scores["c" + (i + 1)] ?? Number.NaN]));
      };
      const policy = { ...base, ...options };
      const required = `${instruction}\nQuestion: ${c.question}`;
      const handoff = await selectContext(required, c.question, currentOf(c), archiveOf(c), policy, signal, rank, c.id);
      const history = await compactObservations(historyOf(c), c.question, policy, signal, rank, c.id);
      const observations = name === "summary" ? summaries.find(s => s.id === c.id)?.notes ?? "" :
        history.messages.filter(m => m.role === "toolResult").map(m => m.content[0]?.text).join("\n\n");
      const prompt = handoff.text + "\n\nEarlier observations:\n" + observations;
      tasks.push({ id: c.id, prompt });
      rows.push({ id: c.id, promptChars: prompt.length, handoffChars: handoff.projectedChars,
        observationChars: observations.length, retrieved: handoff.retrieved.length,
        handoffCount: handoff.included.length, retainedImportantOld: c.old ? observations.includes(c.old) : null });
    }
    if (stage === "project" || !(name.startsWith("decision") || name === "summary")) save("prompt-" + name, tasks);
    metrics[name] = rows;
  }
  // Preserve the original per-case relevance-then-compaction batch order
  // even when additional ablation conditions reuse those same decisions.
  jobs.sort((a, b) => a.id.slice(0, 3).localeCompare(b.id.slice(0, 3)) ||
    b.purpose.localeCompare(a.purpose));
  save("rank-jobs", jobs);
  save("summary-jobs", cases.map(c => ({ id: c.id, question: c.question,
    observations: historyOf(c).filter(m => m.role === "toolResult").map(m => m.content[0]?.text) })));
  save("note-jobs", cases.map(c => ({ id: c.id, prompt: `Question: ${c.question}\n` +
    [...currentOf(c).map(a => a.text), ...archiveOf(c).map(a => a.text),
      ...historyOf(c).filter(m => m.role === "toolResult").map(m => m.content[0]?.text)].join("\n\n") })));
  save("projection-metrics", metrics);
  if (stage === "project") {
    if (replies.length !== jobs.length || jobs.some(j => {
      const r = replies.find(r => r.id === j.id);
      return !r || Object.keys(r.scores).length !== j.candidates.length ||
        j.candidates.some(a => !Number.isFinite(r.scores[a.id]) || r.scores[a.id]! < 0 || r.scores[a.id]! > 1);
    })) throw Error("Invalid or missing rank scores");
    if (summaries.length !== cases.length || cases.some(c => typeof summaries.find(s => s.id === c.id)?.notes !== "string"))
      throw Error("Missing summary output");
    for (const style of ["verbose", "concise"]) {
      if (!existsSync(path("notes-" + style))) continue;
      const notes = load<Note[]>("notes-" + style);
      save("prompt-notes-" + style, cases.map(c => ({ id: c.id, prompt: `${instruction}\nQuestion: ${c.question}\nHandoff:\n${notes.find(n => n.id === c.id)?.notes ?? ""}` })));
    }
  }
}

function score() {
  const rows = [];
  for (const name of [...Object.keys(conditions), "notes-verbose", "notes-concise"]) {
    if (!existsSync(path("answer-" + name))) continue;
    const answers = load<Answer[]>("answer-" + name);
    const tasks = load<Task[]>("prompt-" + name);
    if (answers.length !== cases.length || cases.some(c => answers.filter(a => a.id === c.id).length !== 1))
      throw Error("Missing/duplicate answers: " + name);
    const graded = cases.map(c => {
      const answer = String(answers.find(a => a.id === c.id)!.answer).trim();
      return { id: c.id, expected: c.answer, answer, correct: answer === c.answer };
    });
    const overhead = name.startsWith("decision") ? ["rank-jobs", "rank-answers"] :
      name === "summary" ? ["summary-jobs", "summary-answers"] :
        name.startsWith("notes-") ? ["note-jobs", name] : [];
    const input = tasks.reduce((s, t) => s + t.prompt.length, 0);
    const rankPurpose = name === "decision-compaction" ? "context_compaction" :
      name === "decision-selection" ? "context_relevance" : undefined;
    const overheadChars = (file: string) => rankPurpose
      ? chars(load<{ id: string }[]>(file).filter(item => item.id.endsWith(rankPurpose))) : chars(load(file));
    rows.push({ condition: name, correct: graded.filter(a => a.correct).length, total: cases.length,
      solverInputChars: input, solverOutputChars: chars(answers),
      auxiliaryInputChars: overhead.length ? overheadChars(overhead[0]!) : 0,
      auxiliaryOutputChars: overhead.length ? overheadChars(overhead[1]!) : 0,
      graded });
  }
  save("scores", rows);
  console.table(rows.map(({ graded: _, ...r }) => r));
}

mkdirSync(dir, { recursive: true });
if (process.argv[2] === "prepare" || process.argv[2] === "project") await project(process.argv[2]);
else if (process.argv[2] === "score") score();
else throw Error("Expected prepare, project, or score");
