import {
  crop,
  extractPython,
  extractSubmission,
  MAX_NOTES_CHARS,
  MAX_PLAN_CHARS,
  MAX_TASKS,
  parseBullets,
  parseNext,
  parseSections,
  parseTasks,
  sampleFeedback,
  serializeTasks,
  stripCode,
  stripThink,
  trimPython,
} from "./parse.ts";
import type { Task } from "./parse.ts";
import { protocol } from "./protocol.ts";
import {
  buildCodePrompt,
  cutoffRequest,
  ideationRequest,
  manageRequest,
  planRequest,
  singleRequest,
  useStrictFormat,
  workerRequest,
} from "./prompts.ts";
import type {
  ReferenceCheckpoint,
  ReferenceInput,
  ReferencePhase,
  ReferencePorts,
  ReferenceReason,
  ReferenceReply,
  ReferenceRequest,
  ReferenceResult,
  ReferenceStatusClass,
  SampleResult,
  V2Ledger,
} from "./types.ts";

export { buildCodePrompt } from "./prompts.ts";
export { extractSubmission } from "./parse.ts";
export type * from "./types.ts";

const IMPLEMENT_TASK = "Implement the full working solution for the most promising approach in the notes.";
const REPAIR_TASK = "The solution fails the public sample tests; fix it or try a different approach.";

function getProblem(input: ReferenceInput): string {
  if (input.problem !== undefined) return input.problem;
  if (input.questionContent !== undefined) {
    return buildCodePrompt({ questionContent: input.questionContent, starterCode: input.starterCode });
  }
  throw new TypeError("Reference input requires problem or questionContent");
}

function readText(bytes: string): string {
  // Python text-mode workspace reads translate Windows and legacy Mac line endings.
  return bytes.replace(/\r\n?/g, "\n");
}

function initialTasks(items: readonly string[]): Task[] {
  const seen = new Set<string>();
  const tasks: Task[] = [];
  for (const desc of items) {
    const key = desc.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tasks.push({ id: tasks.length + 1, desc, status: "pending", result: "" });
    if (tasks.length === MAX_TASKS) break;
  }
  return tasks;
}

interface ManagerDecision {
  readonly status: "done" | "continue";
  readonly next: string;
  readonly tasks: readonly Task[];
}

function managerDecision(reply: string, solution: string, tasks: readonly Task[], samples: SampleResult): ManagerDecision {
  const sections = parseSections(reply);
  const curated = parseTasks(sections.get("TASKS") ?? "");
  const nextTasks = curated.length ? curated : tasks;
  let status: ManagerDecision["status"] =
    solution && sections.get("STATUS")?.toLowerCase().startsWith("done") ? "done" : "continue";
  let next = parseNext(sections.get("NEXT") ?? "");
  if (status === "continue" && !next) {
    next = nextTasks.find((task) => task.status !== "done")?.desc ?? "";
  }
  if (!solution && !next) {
    status = "continue";
    next = IMPLEMENT_TASK;
  }
  if (status === "done" && samples.ran && samples.passed < samples.total) {
    status = "continue";
    next ||= REPAIR_TASK;
  }
  return { status, next, tasks: nextTasks };
}

function classify(submission: string, infraExhausted: boolean, truncatedCalls: number): ReferenceStatusClass {
  if (trimPython(submission)) return "ok";
  if (infraExhausted) return "infra";
  return truncatedCalls ? "truncated" : "empty_stop";
}

const NO_SAMPLE_RESULT: SampleResult = { ran: false };

export async function runReference(input: ReferenceInput, ports: ReferencePorts): Promise<ReferenceResult> {
  const signal = input.signal ?? new AbortController().signal;
  signal.throwIfAborted();
  const problem = getProblem(input);
  const maxRounds = input.maxRounds ?? protocol.maxRounds;
  if (!Number.isSafeInteger(maxRounds)) throw new TypeError("Reference maxRounds must be a safe integer");

  let finishReason: string | null = null;
  let infraExhausted = false;
  let nCalls = 0;
  let truncatedCalls = 0;

  async function generate(request: ReferenceRequest): Promise<ReferenceReply> {
    signal.throwIfAborted();
    const reply = await ports.generate(request, signal);
    signal.throwIfAborted();
    nCalls += 1;
    finishReason = reply.finishReason ?? null;
    if (finishReason === "length") truncatedCalls += 1;
    if (reply.infraExhausted) infraExhausted = true;
    return reply;
  }

  async function checkpoint(state: ReferenceCheckpoint): Promise<void> {
    signal.throwIfAborted();
    await ports.checkpoint?.(state);
    signal.throwIfAborted();
  }

  if (input.mode === "single") {
    const ledger = { "task.md": problem };
    const state = { ledger, rounds: 0, candidateRevision: 0, verification: null };
    await checkpoint({ ...state, phase: "init" });
    const { text: raw } = await generate(singleRequest(problem));
    const submission = extractSubmission(raw);
    const candidateRevision = trimPython(submission) ? 1 : 0;
    await checkpoint({ ...state, phase: "single", candidateRevision });
    await checkpoint({ ...state, phase: "complete", candidateRevision });
    return {
      ...state,
      mode: input.mode,
      reason: "single",
      raw,
      submission,
      candidate: submission,
      candidateRevision,
      finishReason,
      nCalls,
      truncatedCalls,
      statusClass: classify(submission, infraExhausted, truncatedCalls),
    };
  }

  let ledger: V2Ledger = {
    "task.md": problem,
    "plan.md": "",
    "tasks.json": "",
    "notes.md": "",
    "solution.py": "",
    "answer.md": "",
  };
  let rounds = 0;
  let candidateRevision = 0;
  let verification: ReferenceResult["verification"] = null;
  const strict = useStrictFormat(input);
  const publicSamples = input.publicSamples ?? [];

  async function mark(phase: ReferencePhase): Promise<void> {
    await checkpoint({ phase, ledger, rounds, candidateRevision, verification });
  }

  async function manage(tasks: readonly Task[], proposals: readonly string[], summary: string, samples: SampleResult): Promise<ManagerDecision> {
    const solution = trimPython(readText(ledger["solution.py"]));
    const { text } = await generate(manageRequest({
      problem, solution, notes: readText(ledger["notes.md"]), tasks, proposals, summary, strict,
    }));
    const decision = managerDecision(text, solution, tasks, samples);
    ledger = { ...ledger, "tasks.json": serializeTasks(decision.tasks) };
    await mark("primary_manage");
    return decision;
  }

  async function worker(task: { readonly id: number; readonly desc: string } | null) {
    const request = workerRequest({
      problem, plan: readText(ledger["plan.md"]), notes: readText(ledger["notes.md"]),
      solution: readText(ledger["solution.py"]), task,
    });
    const { text, finishReason } = await generate(request);
    const sections = parseSections(text);
    const code = extractPython(sections.get("CODE") ?? "") || extractPython(text);
    if (code && code !== ledger["solution.py"]) {
      candidateRevision += 1;
      ledger = { ...ledger, "solution.py": code };
    }
    const notes = sections.get("NOTES") ?? "";
    if (notes && finishReason !== "length") {
      ledger = { ...ledger, "notes.md": crop(notes, 0, MAX_NOTES_CHARS) + "\n" };
    }
    await mark(request.role);
    const next = parseBullets(sections.get("NEXT") ?? "").filter((item) => item.toLowerCase() !== "none");
    const topic = crop(task?.desc ?? "finalize", 0, protocol.summary.taskChars);
    let summary = "worker reported '" + (sections.get("STATUS") ?? "continue").toLowerCase() +
      "' on: " + topic + ". " + crop(notes, 0, protocol.summary.notesChars);
    if (task !== null && finishReason === "length") {
      const cutoff = cutoffRequest(stripThink(text) || text, task.desc);
      const { text: digest } = await generate(cutoff);
      await mark("cutoff_summary");
      summary = "worker EXCEEDED THE TOKEN LIMIT and was cut off before finishing task: " +
        topic + ". No complete solution was produced -- the approach was " +
        "too long to finish in one call, so prefer a simpler or different approach " +
        "next. Summary of its partial thinking: " +
        crop(stripThink(digest) || "(the cut-off attempt could not be summarized)", 0, protocol.cutoff.digestChars);
    }
    return { next, summary, wrote: Boolean(code) };
  }

  await mark("init");
  const plan = await generate(planRequest(problem, strict));
  const planSections = parseSections(plan.text);
  ledger = { ...ledger, "plan.md": crop(planSections.get("PLAN") || trimPython(plan.text), 0, MAX_PLAN_CHARS) };
  const tasks = initialTasks(parseBullets(planSections.get("TASKS") ?? ""));
  await mark("primary_plan");

  const ideation = await generate(ideationRequest(problem, readText(ledger["plan.md"]), strict));
  const ideas = parseSections(ideation.text);
  const ideasNotes = crop(stripCode(ideas.get("NOTES") || trimPython(ideation.text)), 0, MAX_NOTES_CHARS);
  ledger = { ...ledger, "notes.md": "\n## ideation\n" + ideasNotes + "\n" };
  const proposals = parseBullets(ideas.get("NEXT") ?? "").map(stripCode);
  await mark("ideation");

  let decision = await manage(tasks, proposals, "ideation complete", NO_SAMPLE_RESULT);
  let previous: string | undefined;
  let reason: ReferenceReason | undefined;

  while (decision.status === "continue" && decision.next && rounds < maxRounds) {
    const assignment = trimPython(decision.next).toLowerCase();
    if (previous === assignment) {
      reason = "repeat";
      break;
    }
    previous = assignment;
    rounds += 1;
    const { next, summary, wrote } = await worker({ id: rounds, desc: decision.next });
    let samples = NO_SAMPLE_RESULT;
    if (wrote && publicSamples.length) {
      signal.throwIfAborted();
      samples = await ports.verify(readText(ledger["solution.py"]), publicSamples, signal);
      signal.throwIfAborted();
      verification = { candidateRevision, result: samples };
      await mark("verify");
    }
    decision = await manage(decision.tasks, next, sampleFeedback(samples) + summary, samples);
  }

  if (decision.status === "done" && trimPython(readText(ledger["solution.py"]))) {
    reason = "done";
  } else {
    reason ??= decision.next ? "round_limit" : "no_next_task";
    await worker(null);
  }

  const code = readText(ledger["solution.py"]);
  const raw = code ? "\x60\x60\x60python\n" + code + "\n\x60\x60\x60" : "";
  const submission = extractSubmission(raw);
  await mark("complete");
  return {
    mode: input.mode,
    raw,
    submission,
    candidate: ledger["solution.py"],
    ledger,
    reason,
    rounds,
    finishReason,
    nCalls,
    truncatedCalls,
    verification,
    candidateRevision,
    statusClass: classify(submission, !trimPython(code) && infraExhausted, truncatedCalls),
  };
}
