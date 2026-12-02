import { crop } from "./parse.ts";
import { fill, protocol } from "./protocol.ts";
import type { Task } from "./parse.ts";
import type { ReferenceRequest, ReferenceRole } from "./types.ts";

// The prompt strings live in protocol.json: GVS5H's (MIT) prompts in Chungus's own wording. reference/manifest.json pins the
// upstream commit; tests/gorilla-parity.test.ts checks the rendered requests against that commit, wording differences listed.
const { prompts, roles, user, empty, tasks: taskText } = protocol;
type PaperRole = keyof typeof roles;

function formatRule(sections: readonly string[]): string {
  const [first, ...rest] = sections;
  return fill(prompts.formatRule, { first: first!, rest: rest.map((header) => fill(prompts.formatRuleNext, { header })).join("") });
}

function system(kind: PaperRole, base: string, strict: boolean): string {
  const sections = roles[kind].strictSections;
  return base + (strict && sections?.length ? formatRule(sections) : "");
}

const isPaperRole = (kind: string): kind is PaperRole => Object.hasOwn(roles, kind);

function request(role: ReferenceRole, systemText: string, userText: string): ReferenceRequest {
  // A numbered role such as worker:3 uses the settings of its kind, worker.
  const kind = role.split(":", 1)[0]!;
  if (!isPaperRole(kind)) throw new Error(`The protocol has no settings for role ${role}`);
  return { role, messages: [{ role: "system", content: systemText }, { role: "user", content: userText }], temperature: roles[kind].temperature };
}

export function useStrictFormat(input: { readonly model?: string; readonly strictFormat?: "auto" | "0" | "1" | boolean }): boolean {
  const format = input.strictFormat ?? protocol.strictFormat.default;
  const model = (input.model ?? "").toLowerCase();
  return format === true || format === "1" ||
    (format === "auto" && protocol.strictFormat.modelSubstrings.some((name) => model.includes(name)));
}

export function planRequest(problem: string, strict: boolean): ReferenceRequest {
  return request("primary_plan", system("primary_plan", prompts.plan, strict), problem);
}

export function ideationRequest(problem: string, plan: string, strict: boolean): ReferenceRequest {
  return request("ideation", system("ideation", prompts.ideation, strict), fill(user.ideation, { problem, plan }));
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
  const taskLines = tasks.map((task) => fill(task.status === "done" ? user.taskDone : user.taskTodo, { task: task.desc })).join("\n");
  const proposalLines = proposals.map((proposal) => fill(user.proposal, { proposal })).join("\n");
  const userText = fill(user.manage, {
    problem,
    solution: solution || empty.solution,
    notes,
    tasks: taskLines || empty.list,
    summary,
    proposals: proposalLines || empty.list,
  });
  return request("primary_manage", system("primary_manage", prompts.manage, strict), userText);
}

export function workerRequest({ problem, plan, notes, solution, task, tools }: {
  readonly problem: string;
  readonly plan: string;
  readonly notes: string;
  readonly solution: string;
  readonly task: { readonly id: number; readonly desc: string } | null;
  /** The writer edits files with tools, so its reply carries no code; without tools its CODE section is the solution file. */
  readonly tools: boolean;
}): ReferenceRequest {
  const goal = task === null ? taskText.finalize : fill(taskText.assigned, { task: task.desc });
  const userText = fill(user.worker, { problem, plan, notes, solution: solution || empty.solution, goal });
  const role: ReferenceRole = task === null ? "finalize" : `worker:${task.id}`;
  const system = fill(prompts.worker, { solver: tools ? prompts.solverTools : prompts.solver, code: tools ? "" : prompts.workerCode });
  return request(role, system, userText);
}

export function cutoffRequest(attempt: string, task: string): ReferenceRequest {
  const { fullChars, headChars, tailChars } = protocol.cutoff;
  const snippet = [...attempt].length <= fullChars
    ? attempt
    : crop(attempt, 0, headChars) + user.cutoffOmitted + crop(attempt, -tailChars);
  return request("cutoff_summary", prompts.cutoff, fill(user.cutoff, { task, attempt: snippet }));
}
