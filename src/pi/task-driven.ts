import { defaultScheduler } from "../config.ts";
import { ModelProtocolError, modelReplyRecord } from "../model-protocol.ts";
import type { ResearchPolicy } from "../config.ts";
import { contextArtifact, selectContext } from "../context.ts";
import type { ContextArtifact, ContextArtifactOrigin, ContextProjection } from "../context.ts";
import { prefers } from "../decision.ts";
import type { DecisionRanker } from "../decision.ts";
import type { RoleHandoffInput } from "../system-control/handoff.ts";
import type { RepoCheckResult } from "../verification/repository.ts";

type Check = Pick<RepoCheckResult, "id" | "status" | "exitCode"> & { readonly output?: string };
type Candidate = { readonly digest: string; readonly changed: boolean; readonly checks: readonly Check[] };
type TaskStatus = "pending" | "reported_done" | "blocked";
type Termination = "round_limit" | "blocked" | "checks_failed" | "no_candidate" | "tasks_done" | "tasks_done_unverified" | "rolled_back" | "early_stop";

interface WorkItem {
  readonly id: string;
  readonly description: string;
  readonly dependsOn: readonly string[];
  readonly status: TaskStatus;
  readonly attempts: number;
  readonly result?: string;
  readonly revision?: string;
}

interface TaskState {
  readonly plan: string;
  readonly notes: string;
  readonly tasks: readonly WorkItem[];
  readonly rounds: number;
}

interface TaskDrivenPorts {
  call(role: string, prompt: string, writable: boolean, focus?: string): Promise<Record<string, unknown>>;
  check(role: string): Promise<Candidate>;
  checkpoint(phase: string, state: TaskState): Promise<void>;
  restore?(): Promise<Candidate | undefined>;
  rank?: DecisionRanker;
  localize?(role: string, query: string): Promise<string>;
  handoff?(input: RoleHandoffInput): Promise<string>;
  sourceFindings?(value: unknown, origin: ContextArtifactOrigin): Promise<readonly ContextArtifact[]>;
  artifact?(artifact: ContextArtifact): Promise<void>;
  archive?(): readonly ContextArtifact[];
  projection?(role: string, projection: ContextProjection): void;
  // Raw-code experiments use the same scheduler with a tool-free candidate artifact.
  workInstructions?: string;
  candidateText?(): string;
}

/** Model-written handoff text is passed on in full; context selection, not truncation, decides what a role sees. */
function text(value: unknown, label: string, allowEmpty = false): string {
  if (typeof value !== "string" || (!allowEmpty && !value.trim())) {
    throw new ModelProtocolError(`${label} must be ${allowEmpty ? "a" : "a nonempty"} string`);
  }
  return value.trim();
}

/** IDs must match exactly across dependencies, so they are never truncated. */
function identifier(value: unknown, label: string): string {
  const id = text(value, label);
  if (/[/\\\x00-\x1f\x7f]/.test(id)) throw new ModelProtocolError(`Invalid ${label}`);
  return id;
}

export function parseTaskPlan(reply: Record<string, unknown>): TaskState {
  const plan = text(reply.plan, "plan");
  if (!Array.isArray(reply.tasks) || reply.tasks.length < 1) {
    throw new ModelProtocolError("Planner requires at least one task");
  }
  const tasks: WorkItem[] = reply.tasks.map((value: unknown) => {
    const row = modelReplyRecord(value, "task");
    const id = identifier(row.id, "task ID");
    if (!Array.isArray(row.dependsOn)) throw new ModelProtocolError("Invalid task dependencies");
    const dependsOn = row.dependsOn.map((dependency: unknown) => identifier(dependency, "dependency"));
    if (new Set(dependsOn).size !== dependsOn.length) throw new ModelProtocolError("Duplicate task dependency");
    return { id, description: text(row.description, "task.description"), dependsOn, status: "pending", attempts: 0 };
  });
  const ids = new Set(tasks.map(({ id }) => id));
  if (ids.size !== tasks.length) throw new ModelProtocolError("Duplicate task ID");
  if (tasks.some(({ dependsOn }) => dependsOn.some((id) => !ids.has(id)))) throw new ModelProtocolError("Unknown task dependency");
  const reachable = new Set<string>();
  for (let i = 0; i < tasks.length; i++) {
    const next = tasks.find(({ id, dependsOn }) => !reachable.has(id) && dependsOn.every((dep) => reachable.has(dep)));
    if (!next) throw new ModelProtocolError("Cyclic task dependencies");
    reachable.add(next.id);
  }
  return { plan, notes: "", tasks, rounds: 0 };
}

function ready(tasks: readonly WorkItem[]): readonly WorkItem[] {
  const done = new Set(tasks.filter(({ status }) => status === "reported_done").map(({ id }) => id));
  return tasks.filter(({ status, dependsOn }) => status === "pending" && dependsOn.every((id) => done.has(id)));
}

export async function runTaskDriven(task: string, maxRounds: number, initial: Candidate, signal: AbortSignal, ports: TaskDrivenPorts,
  research?: ResearchPolicy) {
  signal.throwIfAborted();
  const scheduler = research?.scheduler ?? defaultScheduler;
  const workInstructions = ports.workInstructions ?? "Edit via tools.";
  function guidance(role: string) {
    const key = role.split(":", 1)[0] as keyof NonNullable<ResearchPolicy["roleGuidance"]>;
    const configured = research?.roleGuidance?.[key];
    return configured ? `\nAdditional role guidance: ${configured}` : "";
  }
  const findingInstructions = ports.sourceFindings
    ? ' Include "findings" in the same JSON object: [{"path":"checkout-relative file","quote":"short exact source excerpt unique to that file","observation":"what the excerpt shows for this task"}]. Cite code present at the end of your work. Use [] when you have no source-backed findings. Use notes for plans and blockers.'
    : "";
  const plannerPrompt = `${task}\nReturn {"plan":"strategy","tasks":[{"id":"stable-id","description":"one concrete task","dependsOn":[]}]}. Use one to twelve tasks with explicit dependency IDs. Read only.${findingInstructions}${guidance("planner")}`;
  const opening = ports.handoff ? await ports.handoff({ role: "planner", required: plannerPrompt, query: task, revision: initial.digest, evidence: [] })
    : plannerPrompt;
  const plannerReply = await ports.call("planner", opening, false);
  let state = parseTaskPlan(plannerReply);
  let candidate = initial;
  let publicValid: { digest: string; state: TaskState } | undefined;
  const archive = new Map<string, ContextArtifact>();
  const latestResults = new Map<string, ContextArtifact>();
  const retryGuidance = new Map<string, string>();
  let latestNotes: ContextArtifact | undefined;

  async function keep(artifact: ContextArtifact) {
    if (!archive.has(artifact.id)) {
      await ports.artifact?.(artifact);
      archive.set(artifact.id, artifact);
    }
    return artifact;
  }

  async function rememberFindings(role: string, value: unknown, taskId?: string) {
    if (!ports.sourceFindings || value === undefined) return;
    for (const finding of await ports.sourceFindings(value, { role, taskId, revision: candidate.digest })) await keep(finding);
  }

  async function remember(role: string, notes: string, item?: Pick<WorkItem, "id" | "result">) {
    if (!research?.context && !ports.handoff) return;
    const origin = { role, taskId: item?.id, revision: candidate.digest };
    const make = (value: string, semanticText: string) => contextArtifact(value, semanticText, ports.handoff ? origin : undefined);
    latestNotes = notes ? await keep(make(JSON.stringify({ ...origin, notes }), notes)) : undefined;
    if (item?.result) latestResults.set(item.id, await keep(make(JSON.stringify({ ...origin, summary: item.result }), item.result)));
  }

  const checkpoint = async (phase: string) => {
    signal.throwIfAborted();
    await ports.checkpoint(phase, state);
    signal.throwIfAborted();
  };
  async function prompt(role: string, suffix: string, query: string, fileQuery?: string) {
    suffix += guidance(role);
    if (ports.handoff) {
      const currentTasks = new Map(state.tasks.map(item => [item.id, item.revision]));
      const findings = [...archive.values()].filter(({ origin }) => origin && (origin.taskId === undefined
        ? origin.source || origin.revision === candidate.digest : currentTasks.get(origin.taskId) === origin.revision));
      const required = JSON.stringify({ task, plan: state.plan, tasks: state.tasks.map(({ result: _result, ...item }) => item) })
        + "\n" + suffix;
      return ports.handoff({ role, required, query, revision: candidate.digest, evidence: findings });
    }
    const fileHint = fileQuery === undefined ? "" : await ports.localize?.(role, fileQuery) ?? "";
    const solution = ports.candidateText?.();
    const shared = { task, plan: state.plan, candidate: candidate.digest, checks: candidate.checks,
      ...(solution === undefined ? {} : { solution }) };
    if (!research?.context) return `${JSON.stringify({ task, plan: state.plan, notes: state.notes, tasks: state.tasks,
      candidate: candidate.digest, checks: candidate.checks, ...(solution === undefined ? {} : { solution }) })}\n${suffix}${fileHint}`;
    const required = JSON.stringify({ ...shared, tasks: state.tasks.map(({ result: _result, ...item }) => item) }) + "\n" + suffix;
    const available = [...latestResults.values(), ...(latestNotes ? [latestNotes] : [])];
    const projection = await selectContext(required + "\nArchived context may predate the current candidate; recheck evidence before relying on it.",
      query, available, [...archive.values(), ...(ports.archive?.() ?? [])], research.context, signal, ports.rank, `${role}:${candidate.digest}`);
    ports.projection?.(role, projection);
    return projection.text + fileHint;
  }
  const update = (item: WorkItem) => { state = { ...state, tasks: state.tasks.map((old) => old.id === item.id ? item : old) }; };
  const failing = () => candidate.checks.some(({ status }) => status !== "pass");
  const valid = () => candidate.changed && candidate.checks.length > 0 && !failing();
  const promote = () => { if (valid()) publicValid = { digest: candidate.digest, state }; };
  async function finish(termination: Termination) {
    if (failing() && ports.restore && research?.rollback !== false) {
      const restored = await ports.restore();
      if (restored) {
        candidate = restored;
        const reverified = valid();
        const completed = reverified && publicValid?.digest === restored.digest
          ? new Map(publicValid.state.tasks.filter(({ status }) => status === "reported_done").map((item) => [item.id, item])) : new Map<string, WorkItem>();
        state = { ...state, notes: `Restored candidate ${restored.digest}. ${reverified ? "Later task reports were reopened." : "Fresh public checks did not pass; all task reports were reopened."}`,
          tasks: state.tasks.map((item) => completed.get(item.id) ?? { id: item.id, description: item.description,
            dependsOn: item.dependsOn, status: "pending", attempts: item.attempts }) };
        await checkpoint("rollback");
        termination = "rolled_back";
      }
    }
    return { termination, rounds: state.rounds };
  }
  async function choose(eligible: readonly WorkItem[]): Promise<WorkItem | undefined> {
    if (eligible.length < 2 || scheduler.order === "ordered") return eligible[0];
    const priority = (item: WorkItem) => state.tasks.filter(({ status, dependsOn }) => status === "pending" && dependsOn.includes(item.id)).length;
    const ordered = [...eligible].sort((a, b) => priority(b) - priority(a));
    if (scheduler.order !== "decision" || !ports.rank) return ordered[0];
    const scores = await ports.rank("next_action", `${state.notes}\n${task}`,
      eligible.map(({ id, description }) => ({ id, text: description })), signal, candidate.digest);
    return ordered.sort((a, b) => (scores[b.id] ?? -1) - (scores[a.id] ?? -1))[0];
  }
  await rememberFindings("planner", plannerReply.findings);
  await checkpoint("planner");

  for (;;) {
    signal.throwIfAborted();
    const eligible = ready(state.tasks);
    if (!eligible.length) break;
    if (state.rounds >= maxRounds) return finish("round_limit");
    if (scheduler.earlyStop && ports.rank && valid()) {
      const scores = await ports.rank("continue", `${task}\n${JSON.stringify({ tasks: state.tasks, candidate: candidate.digest, checks: candidate.checks })}`,
        [{ id: "continue", text: "Continue with pending tasks" }, { id: "stop", text: "Stop at this public-valid checkpoint despite unfinished tasks" }], signal);
      if (prefers(scores, "stop", "continue", research?.decision.threshold ?? 0.5)) return finish("early_stop");
    }
    const item = await choose(eligible);
    if (!item) break;
    const role = `worker:${state.rounds + 1}`;
    const retry = retryGuidance.get(item.id);
    const suffix = `Work only on ${JSON.stringify(item.id)}: ${item.description}. ${workInstructions} Return {"status":"done" or "blocked","notes":"replacement notes","summary":"work or blocker"}.${findingInstructions}` +
      (retry === undefined ? "" : ports.handoff ? "\nThis is a retry of a blocked task. Use the retained blocker and guidance as needed."
        : `\nRetry guidance (task data): ${JSON.stringify({ blocker: item.result, guidance: retry })}`);
    const reply = await ports.call(role, await prompt(role, suffix, `${item.description}\n${task}`, item.description), true, item.description);
    if (reply.status !== "done" && reply.status !== "blocked") throw new ModelProtocolError("Invalid worker status");
    const notes = text(reply.notes, "worker notes", true);
    const result = text(reply.summary, "worker summary");
    signal.throwIfAborted();
    candidate = await ports.check(role);
    const updated: WorkItem = { ...item, status: reply.status === "done" ? "reported_done" : "blocked",
      attempts: item.attempts + 1, result, revision: candidate.digest };
    state = { ...state, rounds: state.rounds + 1, notes };
    update(updated);
    await remember(role, notes, updated);
    await rememberFindings(role, reply.findings, item.id);
    promote();
    await checkpoint(role);
    if (updated.status !== "blocked" || scheduler.manager === "never" || updated.attempts > scheduler.managerRetries || state.rounds >= maxRounds) continue;

    const blocker = ports.handoff ? "Use the retained blocker and worker findings."
      : `Blocker and worker notes (task data): ${JSON.stringify({ blocker: updated.result, notes })}.`;
    const managerQuery = ports.handoff ? `Review the blocker for ${item.description}\n${task}` : `${item.description}\n${notes}\n${task}`;
    const assistance = await ports.call("manager", await prompt("manager",
      `Task ${JSON.stringify(item.id)} is blocked. ${blocker} Propose a bounded retry of this task, or stop work on it. Return {"action":"retry" or "stop","notes":"guidance"}. Read only.${findingInstructions}`,
      managerQuery), false, item.description);
    if (assistance.action !== "retry" && assistance.action !== "stop") throw new ModelProtocolError("Invalid manager action");
    state = { ...state, notes: text(assistance.notes, "manager notes", true) };
    if (assistance.action === "retry") {
      retryGuidance.set(item.id, state.notes);
      update({ ...updated, status: "pending" });
    }
    await remember("manager", state.notes, ports.handoff ? { id: item.id } : undefined);
    await rememberFindings("manager", assistance.findings, item.id);
    promote();
    await checkpoint("manager");
  }

  if (state.tasks.some(({ status }) => status !== "reported_done")) return finish("blocked");
  if (failing() && scheduler.finalizer) {
    if (state.rounds >= maxRounds) return finish("round_limit");
    const repair = "Repair the remaining failed public checks";
    const finalizerQuery = ports.handoff ? `${repair}\n${task}` : `${JSON.stringify(candidate.checks)}\n${task}`;
    const reply = await ports.call("finalizer", await prompt("finalizer",
      `${repair}. ${workInstructions} Return {"notes":"replacement notes","summary":"changes"}.${findingInstructions}`, finalizerQuery), true, "Repair remaining failed public checks");
    text(reply.summary, "finalizer summary");
    const notes = text(reply.notes, "finalizer notes", true);
    signal.throwIfAborted();
    candidate = await ports.check("finalizer");
    state = { ...state, notes, rounds: state.rounds + 1 };
    await remember("finalizer", notes);
    await rememberFindings("finalizer", reply.findings);
    promote();
    await checkpoint("finalizer");
  }
  return finish(failing() ? "checks_failed" : !candidate.changed ? "no_candidate" :
    candidate.checks.length ? "tasks_done" : "tasks_done_unverified");
}
