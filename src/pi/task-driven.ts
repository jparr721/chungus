import { record } from "../config.ts";
import type { RepoCheckResult } from "../verification/repository.ts";

type Check = Pick<RepoCheckResult, "id" | "status" | "exitCode">;
type Candidate = { readonly digest: string; readonly changed: boolean; readonly checks: readonly Check[] };
type TaskStatus = "pending" | "reported_done" | "blocked";
type Termination = "round_limit" | "blocked" | "checks_failed" | "no_candidate" | "tasks_done" | "tasks_done_unverified";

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
  call(role: string, prompt: string, writable: boolean): Promise<Record<string, unknown>>;
  check(role: string): Promise<Candidate>;
  checkpoint(phase: string, state: TaskState): Promise<void>;
}

function text(value: unknown, label: string, limit: number, allowEmpty = false): string {
  if (typeof value !== "string" || value.length > limit || (!allowEmpty && !value.trim())) {
    throw new Error(`${label} must be ${allowEmpty ? "a" : "a nonempty"} string of at most ${limit} characters`);
  }
  return value.trim();
}

export function parseTaskPlan(reply: Record<string, unknown>): TaskState {
  const plan = text(reply.plan, "plan", 4000);
  if (!Array.isArray(reply.tasks) || reply.tasks.length < 1 || reply.tasks.length > 12) {
    throw new Error("Planner requires one to twelve tasks");
  }
  const tasks: WorkItem[] = reply.tasks.map((value: unknown) => {
    const row = record(value, "task");
    const id = text(row.id, "task.id", 40);
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error("Invalid task ID");
    if (!Array.isArray(row.dependsOn) || row.dependsOn.length > 11) throw new Error("Invalid task dependencies");
    const dependsOn = row.dependsOn.map((dependency: unknown) => text(dependency, "dependency", 40));
    if (new Set(dependsOn).size !== dependsOn.length) throw new Error("Duplicate task dependency");
    return { id, description: text(row.description, "task.description", 500), dependsOn, status: "pending", attempts: 0 };
  });
  const ids = new Set(tasks.map(({ id }) => id));
  if (ids.size !== tasks.length) throw new Error("Duplicate task ID");
  if (tasks.some(({ dependsOn }) => dependsOn.some((id) => !ids.has(id)))) throw new Error("Unknown task dependency");
  const reachable = new Set<string>();
  for (let i = 0; i < tasks.length; i++) {
    const next = tasks.find(({ id, dependsOn }) => !reachable.has(id) && dependsOn.every((dep) => reachable.has(dep)));
    if (!next) throw new Error("Cyclic task dependencies");
    reachable.add(next.id);
  }
  return { plan, notes: "", tasks, rounds: 0 };
}

function ready(tasks: readonly WorkItem[]): WorkItem | undefined {
  const done = new Set(tasks.filter(({ status }) => status === "reported_done").map(({ id }) => id));
  return tasks.find(({ status, dependsOn }) => status === "pending" && dependsOn.every((id) => done.has(id)));
}

export async function runTaskDriven(task: string, maxRounds: number, initial: Candidate, signal: AbortSignal, ports: TaskDrivenPorts) {
  signal.throwIfAborted();
  let state = parseTaskPlan(await ports.call("planner", `${task}\nReturn {"plan":"strategy","tasks":[{"id":"stable-id","description":"one concrete task","dependsOn":[]}]}. Use one to twelve tasks with explicit dependency IDs. Read only.`, false));
  let candidate = initial;
  const checkpoint = async (phase: string) => {
    signal.throwIfAborted();
    await ports.checkpoint(phase, state);
    signal.throwIfAborted();
  };
  const context = () => JSON.stringify({ task, plan: state.plan, notes: state.notes, tasks: state.tasks,
    candidate: candidate.digest, checks: candidate.checks });
  const update = (item: WorkItem) => { state = { ...state, tasks: state.tasks.map((old) => old.id === item.id ? item : old) }; };
  const finish = (termination: Termination) => ({ termination, rounds: state.rounds });
  const failing = () => candidate.checks.some(({ status }) => status !== "pass");
  await checkpoint("planner");

  for (;;) {
    signal.throwIfAborted();
    const item = ready(state.tasks);
    if (!item) break;
    if (state.rounds >= maxRounds) return finish("round_limit");
    const role = `worker:${state.rounds + 1}`;
    const reply = await ports.call(role, `${context()}\nWork only on ${JSON.stringify(item.id)}: ${item.description}. Edit via tools. Return {"status":"done" or "blocked","notes":"replacement notes","summary":"work or blocker"}.`, true);
    if (reply.status !== "done" && reply.status !== "blocked") throw new Error("Invalid worker status");
    const notes = text(reply.notes, "worker notes", 8000, true);
    const result = text(reply.summary, "worker summary", 1000);
    signal.throwIfAborted();
    candidate = await ports.check(role);
    const updated: WorkItem = { ...item, status: reply.status === "done" ? "reported_done" : "blocked",
      attempts: item.attempts + 1, result, revision: candidate.digest };
    state = { ...state, rounds: state.rounds + 1, notes };
    update(updated);
    await checkpoint(role);
    if (updated.status !== "blocked" || updated.attempts > 1 || state.rounds >= maxRounds) continue;

    const assistance = await ports.call("manager", `${context()}\nTask ${JSON.stringify(item.id)} is blocked. Propose a bounded retry of this task, or stop work on it. Return {"action":"retry" or "stop","notes":"guidance"}. Read only.`, false);
    if (assistance.action !== "retry" && assistance.action !== "stop") throw new Error("Invalid manager action");
    state = { ...state, notes: text(assistance.notes, "manager notes", 8000, true) };
    if (assistance.action === "retry") update({ ...updated, status: "pending" });
    await checkpoint("manager");
  }

  if (state.tasks.some(({ status }) => status !== "reported_done")) return finish("blocked");
  if (failing()) {
    if (state.rounds >= maxRounds) return finish("round_limit");
    const reply = await ports.call("finalizer", `${context()}\nRepair the remaining failed public checks. Edit via tools. Return {"notes":"replacement notes","summary":"changes"}.`, true);
    text(reply.summary, "finalizer summary", 1000);
    const notes = text(reply.notes, "finalizer notes", 8000, true);
    signal.throwIfAborted();
    candidate = await ports.check("finalizer");
    state = { ...state, notes, rounds: state.rounds + 1 };
    await checkpoint("finalizer");
  }
  return finish(failing() ? "checks_failed" : !candidate.changed ? "no_candidate" :
    candidate.checks.length ? "tasks_done" : "tasks_done_unverified");
}
