import { crop } from "./parse.ts";
import { protocol } from "./protocol.ts";
import type { Task } from "./parse.ts";
import type { ReferenceInput, ReferenceRequest, ReferenceRole } from "./types.ts";

// Prompt strings ported from GVS5H (MIT). reference/manifest.json pins the upstream commit;
// tests/reference-parity.test.ts checks them byte for byte against that commit.
const SOLVER_SYSTEM =
  "You are an elite competitive programmer. Solve the given problem in Python. " +
  "Think carefully about algorithmic complexity and edge cases. " +
  "Output EXACTLY ONE complete, self-contained Python program inside a single " +
  "\x60\x60\x60python ...\x60\x60\x60 fenced block, and nothing else after it.";

const FORMAT_STARTER =
  "You will use the following starter code to write the solution to the " +
  "problem and enclose your code within delimiters.";
const FORMAT_STDIN =
  "Read the inputs from stdin solve the problem and write the answer to stdout " +
  "(do not directly test on the sample inputs). Enclose your code within " +
  "delimiters as follows. Ensure that when the python program runs, it reads " +
  "the inputs, runs the algorithm and writes output to STDOUT.";

const PLAN_SYSTEM =
  "You are the PRIMARY orchestrator (manager) of a small team of workers, all " +
  "expert at competitive programming. " +
  "Given a problem, produce a short overarching plan to solve it, then a task list " +
  "the workers can pick up. Respond with EXACTLY these sections:\n" +
  "### PLAN\n<3-6 sentence strategy>\n" +
  "### TASKS\n<3-6 bullet tasks, each a concrete unit of work>";

const IDEATION_SYSTEM =
  "You are the FIRST WORKER. Do NOT solve the problem and do NOT write any code. " +
  "Just think about it: identify the core difficulty, then list SEVERAL DISTINCT " +
  "candidate approaches (genuinely different algorithms / data structures / problem " +
  "reductions, not variations of one idea), and note pitfalls for each. Describe each " +
  "approach in prose only -- absolutely no code blocks; a later worker will implement. " +
  "Respond with EXACTLY:\n### NOTES\n<your analysis>\n" +
  "### NEXT\n<bullet list of distinct approaches to try next>";

const MANAGE_SYSTEM =
  "You are the PRIMARY orchestrator and manager. You OWN the task list and decide " +
  "when the problem is solved. Review the current progress and the latest worker's " +
  "result, then:\n" +
  "- The LATEST WORKER RESULT may include a SAMPLE TESTS verdict from actually running " +
  "the code. Treat it as ground truth: only set STATUS 'done' if the solution PASSED the " +
  "sample tests; if it FAILED, you MUST set STATUS 'continue' and choose a task that " +
  "fixes the failing case or switches to a different approach.\n" +
  "- If the current solution/answer is complete and correct, set STATUS to 'done'.\n" +
  "- Otherwise CURATE the task list: merge duplicates, drop finished or irrelevant " +
  "items, mark completed ones [done], and fold in ONLY genuinely new sub-tasks from " +
  "the proposals. Then choose the single most valuable next task.\n" +
  "- IMPORTANT: if the current solution keeps failing, or the last worker made no real " +
  "progress, do NOT keep refining the same idea. Switch to a DIFFERENT approach " +
  "(a different algorithm / data structure / reduction) from the notes, or ask for a " +
  "new one. You have many rounds -- use them to try distinct approaches, not to polish " +
  "a stuck one.\n" +
  "Respond with EXACTLY these sections:\n" +
  "### STATUS\n<done|continue>\n" +
  "### NEXT\n<exact text of the ONE task to do next; omit if done>\n" +
  "### TASKS\n<curated list, one per line, each '- [done] ...' or '- [todo] ...'>";

const WORKER_SYSTEM =
  "You are a WORKER subagent, " + SOLVER_SYSTEM + " " +
  "You share a workspace with the team. Build on the current work and notes where " +
  "useful -- but if your task is to try a different approach, write a FRESH solution " +
  "for that approach instead of patching the stuck one. " +
  "Respond with EXACTLY these sections:\n" +
  "### CODE\n\x60\x60\x60python\n<the FULL updated self-contained program>\n\x60\x60\x60\n" +
  "### NOTES\n<the COMPLETE notes file, rewritten. You are shown the current NOTES " +
  "above: fold your findings into them, keep what still matters, and DELETE anything " +
  "superseded, disproven, or now obvious. This REPLACES the file, so whatever you omit " +
  "is gone. Organise it as '- **Topic:** ...' bullets, under ~800 words. Do NOT use " +
  "markdown headings (#, ##), bold-only lines, or ALLCAPS: lines anywhere inside this " +
  "section -- the reply is split on those, so they would truncate your notes.>\n" +
  "### NEXT\n<bullet list of remaining steps, or 'none'>\n### STATUS\n<solved|continue>";

const CUTOFF_SYSTEM =
  "A worker's solution attempt was CUT OFF when it hit the token limit. Summarize its " +
  "partial attempt in 3-5 sentences: which approach it was pursuing, what it established " +
  "or ruled out, how far it got, and what remained unfinished. Be concrete so another " +
  "worker can resume or judge it. Do NOT try to finish the solution yourself.";

function formatRule(first: string, ...rest: string[]): string {
  const others = rest.map((header) => ", then the literal line '### " + header + "'").join("");
  return "\n\nTHE FORMAT IS MANDATORY AND YOUR REPLY IS PARSED BY A PROGRAM. " +
    "Begin your reply with the literal line '### " + first + "'" + others + ". " +
    "Write nothing before the first header and nothing outside these sections. " +
    "Do NOT solve the problem and do NOT write code -- a later worker does that. " +
    "A reply without these exact header lines is discarded.";
}

function request(role: ReferenceRole, system: string, user: string, temperature: number): ReferenceRequest {
  return { role, messages: [{ role: "system", content: system }, { role: "user", content: user }], temperature };
}

export function buildCodePrompt({ questionContent, starterCode }: {
  readonly questionContent: string;
  readonly starterCode?: string;
}): string {
  const question = "### Question\n" + questionContent + "\n\n";
  if (starterCode) {
    return question + "### Format: " + FORMAT_STARTER + "\n\x60\x60\x60python\n" + starterCode + "\n\x60\x60\x60\n\n";
  }
  return question + "### Format: " + FORMAT_STDIN + "\n\n";
}

export function useStrictFormat(input: Pick<ReferenceInput, "model" | "strictFormat">): boolean {
  const format = input.strictFormat ?? protocol.strictFormat.default;
  const model = (input.model ?? "").toLowerCase();
  return format === true || format === "1" ||
    (format === "auto" && protocol.strictFormat.modelSubstrings.some((name) => model.includes(name)));
}

export function singleRequest(problem: string): ReferenceRequest {
  return request("single", SOLVER_SYSTEM, problem, 0.2);
}

export function planRequest(problem: string, strict: boolean): ReferenceRequest {
  const system = PLAN_SYSTEM + (strict ? formatRule("PLAN", "TASKS") : "");
  return request("primary_plan", system, problem, 0.3);
}

export function ideationRequest(problem: string, plan: string, strict: boolean): ReferenceRequest {
  const system = IDEATION_SYSTEM + (strict ? formatRule("NOTES", "NEXT") : "");
  return request("ideation", system, "PROBLEM:\n" + problem + "\n\nPLAN:\n" + plan, 0.4);
}

export function manageRequest({ problem, solution, notes, tasks, proposals, summary, strict }: {
  readonly problem: string;
  readonly solution: string;
  readonly notes: string;
  readonly tasks: readonly Task[];
  readonly proposals: readonly string[];
  readonly summary: string;
  readonly strict: boolean;
}): ReferenceRequest {
  const system = MANAGE_SYSTEM + (strict ? formatRule("STATUS", "NEXT", "TASKS") : "");
  const taskLines = tasks.map((task) => "- [" + (task.status === "done" ? "done" : "todo") + "] " + task.desc).join("\n");
  const proposalLines = proposals.map((proposal) => "- " + proposal).join("\n");
  const user =
    "PROBLEM:\n" + problem + "\n\nCURRENT SOLUTION:\n" + (solution || "(none yet)") +
    "\n\nNOTES:\n" + notes + "\n\nCURRENT TASK LIST:\n" + (taskLines || "(none)") +
    "\n\nLATEST WORKER RESULT: " + summary + "\n\nPROPOSED NEW STEPS:\n" + (proposalLines || "(none)");
  return request("primary_manage", system, user, 0.2);
}

export function workerRequest({ problem, plan, notes, solution, task }: {
  readonly problem: string;
  readonly plan: string;
  readonly notes: string;
  readonly solution: string;
  readonly task: { readonly id: number; readonly desc: string } | null;
}): ReferenceRequest {
  const goal = task === null
    ? "Produce the DEFINITIVE final solution now, using all notes and current work."
    : "Complete this task: " + task.desc;
  const user =
    "PROBLEM:\n" + problem + "\n\nPLAN:\n" + plan + "\n\nNOTES:\n" + notes +
    "\n\nCURRENT WORK:\n" + (solution || "(none yet)") + "\n\nYOUR TASK: " + goal;
  const role: ReferenceRole = task === null ? "finalize" : `worker:${task.id}`;
  return request(role, WORKER_SYSTEM, user, 0.2);
}

export function cutoffRequest(attempt: string, task: string): ReferenceRequest {
  const { fullChars, headChars, tailChars } = protocol.cutoff;
  const snippet = [...attempt].length <= fullChars
    ? attempt
    : crop(attempt, 0, headChars) + "\n...[middle omitted]...\n" + crop(attempt, -tailChars);
  return request("cutoff_summary", CUTOFF_SYSTEM, "TASK: " + task + "\n\nCUT-OFF ATTEMPT:\n" + snippet, 0.2);
}
