import { crop } from "./parse.ts";
import { fill, protocol } from "./protocol.ts";
import type { Task } from "./parse.ts";
import type { ReferenceInput, ReferenceRequest, ReferenceRole } from "./types.ts";

// Prompt strings ported from GVS5H (MIT) live in gvs5h-v2.json. reference/manifest.json pins the upstream commit;
// tests/reference-parity.test.ts checks the rendered requests byte for byte against that commit.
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

export function buildCodePrompt({ questionContent, starterCode }: {
  readonly questionContent: string;
  readonly starterCode?: string;
}): string {
  const question = fill(user.codeQuestion, { question: questionContent });
  if (starterCode) return question + fill(user.codeStarter, { format: prompts.formatStarter, starter: starterCode });
  return question + fill(user.codeStdin, { format: prompts.formatStdin });
}

export function useStrictFormat(input: Pick<ReferenceInput, "model" | "strictFormat">): boolean {
  const format = input.strictFormat ?? protocol.strictFormat.default;
  const model = (input.model ?? "").toLowerCase();
  return format === true || format === "1" ||
    (format === "auto" && protocol.strictFormat.modelSubstrings.some((name) => model.includes(name)));
}

export function singleRequest(problem: string): ReferenceRequest {
  return request("single", prompts.solver, problem);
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

export function workerRequest({ problem, plan, notes, solution, task }: {
  readonly problem: string;
  readonly plan: string;
  readonly notes: string;
  readonly solution: string;
  readonly task: { readonly id: number; readonly desc: string } | null;
}): ReferenceRequest {
  const goal = task === null ? taskText.finalize : fill(taskText.assigned, { task: task.desc });
  const userText = fill(user.worker, { problem, plan, notes, solution: solution || empty.solution, goal });
  const role: ReferenceRole = task === null ? "finalize" : `worker:${task.id}`;
  return request(role, fill(prompts.worker, { solver: prompts.solver }), userText);
}

export function cutoffRequest(attempt: string, task: string): ReferenceRequest {
  const { fullChars, headChars, tailChars } = protocol.cutoff;
  const snippet = [...attempt].length <= fullChars
    ? attempt
    : crop(attempt, 0, headChars) + user.cutoffOmitted + crop(attempt, -tailChars);
  return request("cutoff_summary", prompts.cutoff, fill(user.cutoff, { task, attempt: snippet }));
}
