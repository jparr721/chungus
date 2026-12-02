import {
  crop,
  extractPython,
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
import { fill, protocol } from "./protocol.ts";
import { cutoffRequest, ideationRequest, manageRequest, planRequest, useStrictFormat, workerRequest } from "./prompts.ts";
import type {
  ReferenceCheckpoint,
  ReferencePhase,
  ReferenceRequest,
  ReferenceRole,
  ReferenceVerification,
  SampleResult,
  V2Ledger,
} from "./types.ts";

export type GorillaReason = "done" | "repeat" | "no_next_task" | "round_limit";

export interface GorillaInput {
  readonly problem: string;
  /** Worker rounds; unset is the paper's protocol.maxRounds. */
  readonly maxRounds?: number;
  /** The model id that strict-format detection reads (protocol.strictFormat). */
  readonly model?: string;
  readonly strictFormat?: "auto" | "0" | "1" | boolean;
  /** Whether checks verify the candidate. Without checks the paper's verifier step never runs. */
  readonly hasChecks: boolean;
  /** Whether worker and finalize edit files with tools. Without tools, the CODE section of their reply is the solution file. */
  readonly writerTools: boolean;
  readonly signal?: AbortSignal;
}

export interface GorillaReply {
  readonly text: string;
  /** "length" marks a reply cut off at the token limit. */
  readonly finishReason: string | null;
}

export interface GorillaPorts {
  /** One role call. A provider failure throws; the run then ends as an infrastructure failure. */
  call(request: ReferenceRequest, signal: AbortSignal): Promise<GorillaReply>;
  /** After a worker or finalizer reply: save `code` (the paper's CODE rule; "" when the reply had none)
   * and record the candidate. Resolves whether the candidate changed, and whether the checks ran again: they also do when
   * only a shell command changed what they see. */
  settle(role: ReferenceRole, code: string, signal: AbortSignal): Promise<{ readonly changed: boolean; readonly checked: boolean }>;
  /** The current solution the roles are shown. */
  solution(signal: AbortSignal): Promise<string>;
  /** Verify the current candidate. Called only when `hasChecks` and the worker wrote or the checks ran again. */
  verify(signal: AbortSignal): Promise<SampleResult>;
  checkpoint?(checkpoint: ReferenceCheckpoint): void | Promise<void>;
}

export interface GorillaResult {
  readonly reason: GorillaReason;
  readonly rounds: number;
  readonly ledger: V2Ledger;
  readonly candidateRevision: number;
  readonly verification: ReferenceVerification | null;
  readonly finishReason: string | null;
  readonly nCalls: number;
  readonly truncatedCalls: number;
}

/** upstream run_bench.py _classify_status. Its "infra" class is a Chungus run state (infra_error), not a result. */
export function classify(submission: string, truncatedCalls: number): "ok" | "truncated" | "empty_stop" {
  if (trimPython(submission)) return "ok";
  return truncatedCalls ? "truncated" : "empty_stop";
}

export function readText(bytes: string): string {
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
    if (tasks.length === protocol.maxTasks) break;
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
    next = protocol.tasks.implement;
  }
  if (status === "done" && samples.ran && samples.passed < samples.total) {
    status = "continue";
    next ||= protocol.tasks.repair;
  }
  return { status, next, tasks: nextTasks };
}

const NO_SAMPLE_RESULT: SampleResult = { ran: false };

/** Chungus Gorilla: the GVS5H v2 loop (plan, ideation, then manager-assigned worker rounds and a finalizer) in Chungus's wording.
 * The ports carry every effect, so the same loop runs on a replayed fixture, a Pi session or a repository. */
export async function runGorilla(input: GorillaInput, ports: GorillaPorts): Promise<GorillaResult> {
  const signal = input.signal ?? new AbortController().signal;
  signal.throwIfAborted();
  const { problem } = input;
  const maxRounds = input.maxRounds ?? protocol.maxRounds;

  let finishReason: string | null = null;
  let nCalls = 0;
  let truncatedCalls = 0;

  async function generate(request: ReferenceRequest): Promise<GorillaReply> {
    signal.throwIfAborted();
    const reply = await ports.call(request, signal);
    signal.throwIfAborted();
    nCalls += 1;
    finishReason = reply.finishReason;
    if (finishReason === "length") truncatedCalls += 1;
    return reply;
  }

  async function checkpoint(state: ReferenceCheckpoint): Promise<void> {
    signal.throwIfAborted();
    await ports.checkpoint?.(state);
    signal.throwIfAborted();
  }

  let ledger: V2Ledger = {
    "task.md": problem,
    "plan.md": "",
    "tasks.json": "",
    "notes.md": "",
    "solution.py": await ports.solution(signal),
    "answer.md": "",
  };
  let rounds = 0;
  let candidateRevision = 0;
  let verification: ReferenceVerification | null = null;
  const strict = useStrictFormat(input);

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
      solution: readText(ledger["solution.py"]), task, tools: input.writerTools,
    });
    const { text, finishReason } = await generate(request);
    const sections = parseSections(text);
    // A writer with tools made its changes with them: a fenced block in its reply is not code it wrote.
    const code = input.writerTools ? "" : extractPython(sections.get("CODE") ?? "") || extractPython(text);
    const { changed, checked } = await ports.settle(request.role, code, signal);
    signal.throwIfAborted();
    const solution = await ports.solution(signal);
    // A new candidate is a new revision even when the file the roles are shown did not change (an edit elsewhere).
    if (changed || solution !== ledger["solution.py"]) candidateRevision += 1;
    if (solution !== ledger["solution.py"]) ledger = { ...ledger, "solution.py": solution };
    const notes = sections.get("NOTES") ?? "";
    if (notes && finishReason !== "length") {
      ledger = { ...ledger, "notes.md": crop(notes, 0, protocol.maxNotesChars) + "\n" };
    }
    await mark(request.role);
    const next = parseBullets(sections.get("NEXT") ?? "").filter((item) => item.toLowerCase() !== "none");
    const topic = crop(task?.desc ?? "finalize", 0, protocol.summary.taskChars);
    let summary = fill(protocol.summaries.worker, {
      // "continue" is the paper's status word, the same token managerDecision parses.
      status: (sections.get("STATUS") ?? "continue").toLowerCase(),
      topic,
      notes: crop(notes, 0, protocol.summary.notesChars),
    });
    if (task !== null && finishReason === "length") {
      const cutoff = cutoffRequest(stripThink(text) || text, task.desc);
      const { text: digest } = await generate(cutoff);
      await mark("cutoff_summary");
      summary = fill(protocol.summaries.cutoff, {
        topic,
        digest: crop(stripThink(digest) || protocol.empty.digest, 0, protocol.cutoff.digestChars),
      });
    }
    // The paper verifies whenever the reply carried code, so an identical write is verified again; so is a folder a shell
    // command changed, which the checks ran on again.
    return { next, summary, verify: Boolean(code) || changed || checked };
  }

  await mark("init");
  const plan = await generate(planRequest(problem, strict));
  const planSections = parseSections(plan.text);
  ledger = { ...ledger, "plan.md": crop(planSections.get("PLAN") || trimPython(plan.text), 0, protocol.maxPlanChars) };
  const tasks = initialTasks(parseBullets(planSections.get("TASKS") ?? ""));
  await mark("primary_plan");

  const ideation = await generate(ideationRequest(problem, readText(ledger["plan.md"]), strict));
  const ideas = parseSections(ideation.text);
  const ideasNotes = crop(stripCode(ideas.get("NOTES") || trimPython(ideation.text)), 0, protocol.maxNotesChars);
  ledger = { ...ledger, "notes.md": fill(protocol.notes.ideation, { notes: ideasNotes }) };
  const proposals = parseBullets(ideas.get("NEXT") ?? "").map(stripCode);
  await mark("ideation");

  let decision = await manage(tasks, proposals, protocol.summaries.ideation, NO_SAMPLE_RESULT);
  let previous: string | undefined;
  let reason: GorillaReason | undefined;

  while (decision.status === "continue" && decision.next && rounds < maxRounds) {
    const assignment = trimPython(decision.next).toLowerCase();
    if (previous === assignment) {
      reason = "repeat";
      break;
    }
    previous = assignment;
    rounds += 1;
    const { next, summary, verify } = await worker({ id: rounds, desc: decision.next });
    let samples = NO_SAMPLE_RESULT;
    if (verify && input.hasChecks) {
      signal.throwIfAborted();
      samples = await ports.verify(signal);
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

  await mark("complete");
  return { reason, rounds, ledger, candidateRevision, verification, finishReason, nCalls, truncatedCalls };
}
