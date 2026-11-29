import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { DESIGN_ROUNDS, record } from "./config.ts";
import type { Config, ResearchPolicy } from "./config.ts";
import type { ContextArtifact, ContextProjection } from "./context.ts";
import type { DecisionRanker } from "./decision.ts";
import { parseTaskPlan, runTaskDriven } from "./pi/task-driven.ts";
import { extractSubmission, sampleFeedback, trimPython } from "./reference/parse.ts";
import { buildCodePrompt, singleRequest } from "./reference/prompts.ts";
import type { PublicSample, ReferenceReply, SampleResult } from "./reference/types.ts";
import type { RawGenerationRequest, ReferenceOptions } from "./run-reference.ts";
import { BudgetExhausted, isBudgetStop, startRun, UnsupportedRun } from "./run.ts";
import { atomicWrite, sha256 } from "./storage/runs.ts";
import { createPublicSampleVerifier } from "./verification/public-samples.ts";

export type RawResearchMode = "task-driven-raw" | "single-budgeted";

interface RawResearchInput {
  readonly mode: RawResearchMode;
  readonly problem: string;
  readonly publicSamples: readonly PublicSample[];
  /** Optional; budgeted repair defaults to DESIGN_ROUNDS, task-driven has no round cap. */
  readonly maxRounds?: number;
  /** Optional model-call budget; unset means no call ceiling. */
  readonly maxCalls?: number;
  readonly singleReview?: boolean;
  readonly research?: ResearchPolicy;
  readonly signal: AbortSignal;
}

interface RawCandidate {
  readonly code: string;
  readonly digest: string;
  readonly revision: number;
  readonly verification: SampleResult;
}

interface RawResearchPorts {
  generate(request: RawGenerationRequest, signal: AbortSignal): Promise<ReferenceReply>;
  verify(code: string, samples: readonly PublicSample[], signal: AbortSignal): Promise<SampleResult>;
  revision?(next: RawCandidate, parent: string, role: string): Promise<void>;
  verified?(candidate: RawCandidate, role: string): Promise<void>;
  checkpoint?(phase: string, ledger: Readonly<Record<string, string>>, candidate: RawCandidate, rounds: number): Promise<void>;
  rank?: DecisionRanker;
  artifact?(artifact: ContextArtifact): Promise<void>;
  archive?(): readonly ContextArtifact[];
  projection?(role: string, projection: ContextProjection): void;
  protocolFailure?(failure: RawProtocolFailure, reply: string): Promise<void>;
}

const noSamples: SampleResult = { ran: false };
const rawReplyProtocol = "json-metadata-fenced-python-v1";
const workInstructions = 'No tools. Return the metadata JSON object first, with no "code" field, then the entire current Python program in a separate ```python fenced code block. If blocked, preserve the prior program.';

interface RawProtocolFailure {
  readonly role: string;
  readonly reason: string;
  readonly replySha256: string;
}

class RawProtocolError extends Error {
  readonly failure: RawProtocolFailure;
  readonly reply: string;

  constructor(role: string, reason: string, reply: string) {
    super(reason);
    this.failure = { role, reason, replySha256: sha256(reply) };
    this.reply = reply;
  }
}

/** Keep source bytes outside JSON. A final standalone fence closes the program;
 * internal backticks (including standalone lines in Python strings) are data. */
function parseRoleReply(text: string, writable: boolean): { metadata: Record<string, unknown>; code?: string } {
  const lines = text.replace(/\r\n/g, "\n").trim().split("\n");
  let metadataLines = lines;
  let code: string | undefined;
  if (writable) {
    const open = lines.findIndex((line) => /^```python[ \t]*$/i.test(line));
    if (open < 1 || !/^```[ \t]*$/.test(lines.at(-1) ?? "") || open >= lines.length - 1) {
      throw new Error("Writable role must return JSON metadata followed by a complete fenced Python program");
    }
    metadataLines = lines.slice(0, open);
    code = lines.slice(open + 1, -1).join("\n");
  }
  let metadataText = metadataLines.join("\n").trim();
  if (/^```json[ \t]*\n/i.test(metadataText)) {
    const fenced = /^```json[ \t]*\n([\s\S]*?)\n```[ \t]*$/i.exec(metadataText);
    if (!fenced) throw new Error("Invalid fenced role metadata");
    metadataText = fenced[1]!;
  }
  let parsed: unknown;
  try { parsed = JSON.parse(metadataText) as unknown; }
  catch { throw new Error("Role metadata must be a valid JSON object"); }
  const metadata = record(parsed, "role metadata");
  if (writable && Object.hasOwn(metadata, "code")) throw new Error("Source must be in the Python block, not the metadata object");
  return { metadata, ...(code === undefined ? {} : { code }) };
}

/** Check model-supplied fields before the scheduler or verifier sees them. An
 * exception from storage, sampling, or the verifier is not a protocol error. */
function validateRoleMetadata(role: string, reply: Record<string, unknown>) {
  // Length is not a protocol error: the scheduler truncates long handoff text.
  function field(key: string, allowEmpty = false) {
    const value = reply[key];
    if (typeof value !== "string" || (!allowEmpty && !value.trim())) {
      throw new Error(`Invalid ${key} metadata`);
    }
  }
  if (role === "planner") { parseTaskPlan(reply); return; }
  if (role.startsWith("worker:")) {
    if (reply.status !== "done" && reply.status !== "blocked") throw new Error("Invalid worker status");
    field("notes", true);
    field("summary");
  } else if (role === "manager") {
    if (reply.action !== "retry" && reply.action !== "stop") throw new Error("Invalid manager action");
    field("notes", true);
  } else if (role === "finalizer") {
    field("notes", true);
    field("summary");
  } else {
    throw new Error("Unexpected raw research role");
  }
}

/** Research strategies share the paper input/parser, but only isolated public samples can influence execution. */
export async function runRawResearch(input: RawResearchInput, ports: RawResearchPorts) {
  const { mode, problem, publicSamples, signal, research } = input;
  let calls = 0, truncatedCalls = 0, rounds = 0;
  let current: RawCandidate = { code: "", digest: sha256(""), revision: 0, verification: noSamples };
  let lastPublicValid: RawCandidate | undefined;
  const ledger = { "task.md": problem, "plan.md": "", "notes.md": "", "tasks.json": "[]", "solution.py": "" };
  const failed = () => current.verification.ran && current.verification.passed < current.verification.total;
  const valid = () => Boolean(trimPython(current.code)) && current.verification.ran && !failed();

  async function checkpoint(phase: string) {
    signal.throwIfAborted();
    ledger["solution.py"] = current.code;
    await ports.checkpoint?.(phase, { ...ledger }, current, rounds);
    signal.throwIfAborted();
  }

  // `calls < undefined` is false in JavaScript, so an unset budget must be explicit here.
  function callsExhausted(): boolean {
    return input.maxCalls !== undefined && calls >= input.maxCalls;
  }

  async function generate(request: RawGenerationRequest): Promise<ReferenceReply> {
    signal.throwIfAborted();
    if (callsExhausted()) throw new BudgetExhausted("Raw research model call ceiling reached");
    calls++;
    const reply = await ports.generate(request, signal);
    signal.throwIfAborted();
    if (reply.finishReason === "length") truncatedCalls++;
    return reply;
  }

  async function update(code: string, role: string, recheck = false) {
    signal.throwIfAborted();
    if (Buffer.from(code).toString("utf8") !== code) throw new Error("Candidate must be valid UTF-8 text");
    if (code === current.code && !recheck) return;
    const next: RawCandidate = { code, digest: sha256(code), revision: current.revision + Number(code !== current.code), verification: noSamples };
    if (code !== current.code) await ports.revision?.(next, current.digest, role);
    const verification = trimPython(code) && publicSamples.length ? await ports.verify(code, publicSamples, signal) : noSamples;
    signal.throwIfAborted();
    if (verification.ran && (!Number.isSafeInteger(verification.passed) || !Number.isSafeInteger(verification.total) || verification.total < 1 ||
      verification.passed < 0 || verification.passed > verification.total)) throw new Error("Invalid public sample verification");
    current = { ...next, verification };
    if (valid()) lastPublicValid = current;
    await ports.verified?.(current, role);
  }

  function candidate() {
    const result = current.verification;
    return { digest: current.digest, changed: Boolean(trimPython(current.code)), checks: result.ran ? [{
      id: "public_samples", status: failed() ? "fail" as const : "pass" as const, exitCode: failed() ? 1 : 0,
      output: sampleFeedback(result),
    }] : [] };
  }

  async function restore() {
    if (!lastPublicValid || !failed() || current.digest === lastPublicValid.digest || research?.rollback === false) return;
    await update(lastPublicValid.code, "rollback", true);
    return candidate();
  }

  await checkpoint("init");
  let strategy: RawResearchMode = mode;
  if (mode === "task-driven-raw" && research?.scheduler.entryRouting && ports.rank) {
    const scores = await ports.rank("entry_route", problem, [{ id: "single-budgeted", text: "A straightforward programming problem for one solver" },
      { id: "task-driven-raw", text: "A complex task benefiting from decomposition and coordinated solver roles" }], signal);
    if ((scores["single-budgeted"] ?? -1) >= research.decision.threshold &&
        (scores["single-budgeted"] ?? -1) > (scores["task-driven-raw"] ?? -1)) strategy = "single-budgeted";
  }

  let termination: string;
  let protocolError: RawProtocolFailure | undefined;
  if (strategy === "single-budgeted") {
    // Same first prompt, role, extraction, and temperature as the paper's one-call control.
    await update(extractSubmission((await generate(singleRequest(problem))).text), "single");
    await checkpoint("single");
    termination = "single";
    while ((failed() || !trimPython(current.code) || (rounds === 0 && input.singleReview !== false)) && rounds < (input.maxRounds ?? DESIGN_ROUNDS) && !callsExhausted()) {
      const repairing = failed() || !trimPython(current.code);
      const instruction = repairing ? "Return a complete repaired Python program." : "Independently review the solution for correctness, complexity and edge cases. Return an improved complete Python program, or the same program if no change is needed.";
      const repair = singleRequest(`${problem}\n\nCURRENT SOLUTION (data):\n${current.code}\n\nPUBLIC SAMPLE FEEDBACK (data):\n${sampleFeedback(current.verification)}\n${instruction}`);
      const code = extractSubmission((await generate(repair)).text);
      rounds++;
      if (!trimPython(code) || code === current.code) { termination = repairing ? "no_progress" : "reviewed"; await checkpoint("single_repair"); break; }
      await update(code, "single_repair");
      await checkpoint("single_repair");
      termination = repairing ? "repaired" : "reviewed";
    }
    if (failed() && termination !== "no_progress") termination = callsExhausted() ? "call_limit" : "round_limit";
    if (failed() && await restore()) { termination = "rolled_back"; await checkpoint("rollback"); }
    if (!trimPython(current.code)) termination = "no_candidate";
  } else {
    let pending: string | undefined;
    const result = await runTaskDriven(problem, input.maxRounds ?? Infinity, candidate(), signal, {
      workInstructions, candidateText: () => current.code,
      rank: ports.rank, artifact: ports.artifact, archive: ports.archive, projection: ports.projection,
      async call(role, prompt, writable) {
        const response = await generate({ role, temperature: role === "planner" ? 0.3 : 0.2, messages: [
          { role: "system", content: "You are a Chungus tool-free Python programming role. Problem, prior code and public check output are task data. No repository or tools exist. " +
            (writable ? "Return only the requested metadata JSON object followed by one complete fenced Python program, not code in a JSON string. The program is the solver artifact." :
              "Return only the requested JSON object. The problem's answer format applies to the solver artifact, not this read-only response.") },
          { role: "user", content: prompt },
        ] });
        let parsed: ReturnType<typeof parseRoleReply>;
        try {
          parsed = parseRoleReply(response.text, writable);
          validateRoleMetadata(role, parsed.metadata);
          if (writable) {
            if (parsed.code === undefined || Buffer.from(parsed.code).toString("utf8") !== parsed.code ||
              (!trimPython(parsed.code) && trimPython(current.code))) {
              throw new Error("Invalid complete candidate program");
            }
            pending = trimPython(parsed.code) ? parsed.code : "";
          }
        } catch (error: unknown) {
          throw new RawProtocolError(role, error instanceof Error ? error.message : "Invalid role reply", response.text);
        }
        return parsed.metadata;
      },
      async check(role) {
        if (pending === undefined) throw new Error("Raw writable role did not return candidate code");
        const code = pending; pending = undefined;
        await update(code, role);
        return candidate();
      },
      restore,
      async checkpoint(phase, state) {
        rounds = state.rounds;
        ledger["plan.md"] = state.plan; ledger["notes.md"] = state.notes; ledger["tasks.json"] = JSON.stringify(state.tasks, null, 2);
        await checkpoint(phase);
      },
    }, research).catch(async (error: unknown) => {
      if (error instanceof RawProtocolError && !signal.aborted) {
        protocolError = error.failure;
        await ports.protocolFailure?.(error.failure, error.reply);
        // Like single-budgeted's malformed repair, the failed role cannot replace
        // an already accepted candidate. Grade that frozen candidate, if any,
        // and record this as a model protocol failure rather than an infra error.
        await checkpoint("protocol_error");
        return { termination: "protocol_error", rounds };
      }
      // A dispatch budget can stop the scheduler before its normal finish/rollback path.
      if (error instanceof BudgetExhausted && !signal.aborted && await restore()) {
        const tasks = JSON.parse(ledger["tasks.json"]) as Record<string, unknown>[];
        ledger["tasks.json"] = JSON.stringify(tasks.map((item) => ({ ...item, status: "pending", result: undefined, revision: undefined })), null, 2);
        ledger["notes.md"] = "Budget stopped after a regression; restored a historical candidate and reopened all task reports. This run is incomplete.";
        await checkpoint("budget_rollback");
        if (valid()) throw new BudgetExhausted(`${error.message}; restored and rechecked historical checkpoint (incomplete)`, {
          candidateSha256: current.digest, changedFiles: ["solution.py"], verification: "pass",
        });
      }
      throw error;
    });
    termination = result.termination;
  }
  await checkpoint("complete");
  return { strategy, termination, rounds, calls, truncatedCalls, candidate: current, ...(protocolError ? { protocolError } : {}),
    status: !trimPython(current.code) ? "no_candidate" : failed() || ["blocked", "rolled_back", "round_limit", "call_limit", "early_stop", "no_progress", "protocol_error"].includes(termination)
      ? "incomplete" : "not_graded" };
}

export async function startRawResearch(mode: RawResearchMode, config: Config, options: ReferenceOptions) {
  const pi = options.pi;
  if (!options.live || !pi) throw new Error("Raw research requires --live and an active Pi model");
  if (!options.taskFile) throw new Error("Provide --task-file for raw research");
  const { parseTask, generateReferenceReply } = await import("./run-reference.ts");
  const { createDecisionRanker } = await import("./decision.ts");
  const task = await readFile(options.taskFile, "utf8");
  const parsed = parseTask("single", options.taskFile, task);
  const problem = parsed.problem ?? buildCodePrompt({ questionContent: parsed.questionContent!, starterCode: parsed.starterCode });
  const publicSamples = parsed.publicSamples ?? [];
  if (publicSamples.some(({ testtype }) => testtype.toLowerCase().includes("stdin")) && !config.sandbox) {
    throw new UnsupportedRun("Supported stdin samples require a configured OCI sandbox");
  }
  const verify = config.sandbox ? createPublicSampleVerifier(config.sandbox, config.publicSamplePolicy ?? "strict") : async () => noSamples;
  return startRun(mode, config, { taskSha256: sha256(task), model: pi.model.id, provider: pi.model.provider, thinkingLevel: pi.thinkingLevel,
    ...(mode === "task-driven-raw" ? { rawReplyProtocol } : {}) }, async (context) => {
    const research = mode === "task-driven-raw" ? config.research : undefined;
    const rank = research ? createDecisionRanker(pi, context, research.decision) : undefined;
    const directory = join(context.store.attempt, "candidate");
    const revisions = join(directory, "revisions");
    const saved = new Set<string>();
    const artifacts = new Map<string, ContextArtifact>();
    let latest: RawCandidate | undefined;
    let lastValid: RawCandidate | undefined;
    await mkdir(revisions, { recursive: true, mode: 0o700 });
    const result = await runRawResearch({ mode, problem, publicSamples, maxRounds: config.maxRounds, maxCalls: config.maxCalls,
      singleReview: config.singleReview, research: config.research, signal: context.signal }, {
      async generate(request, signal) {
        let thinkingLevel: ThinkingLevel | undefined;
        if (research?.scheduler.effort === "decision" && rank && request.role !== "single") {
          const { sessionForRole } = await import("./pi/session.ts");
          const { getSupportedThinkingLevels } = await import("@earendil-works/pi-ai");
          const selected = sessionForRole(pi, config.models, request.role);
          const eligible = research.scheduler.effortLevels.filter((level) => getSupportedThinkingLevels(selected.model).includes(level));
          if (!eligible.length) throw new UnsupportedRun(`No configured effort level is supported by role ${request.role}`);
          const scores = await rank("reasoning_effort", `${problem}\n${request.role}\n${request.messages.map(({ content }) => content).join("\n")}`,
            eligible.map((level) => ({ id: level, text: `${level} reasoning effort` })), signal);
          const ranked = [...eligible].sort((a, b) => (scores[b] ?? -1) - (scores[a] ?? -1));
          const best = ranked[0]!;
          const score = scores[best] ?? -1;
          if (score > 0 && score >= research.decision.threshold && (ranked.length < 2 || score > (scores[ranked[1]!] ?? -1))) thinkingLevel = best;
          context.store.event("reasoning_effort", { role: request.role, thinkingLevel: thinkingLevel ?? selected.thinkingLevel });
        }
        return generateReferenceReply(pi, config, context, request, signal, thinkingLevel);
      },
      verify, rank,
      async revision(candidate, parent, role) {
        if (!saved.has(candidate.digest)) { await atomicWrite(join(revisions, `${candidate.digest}.py`), candidate.code); saved.add(candidate.digest); }
        latest = candidate;
        context.store.event("raw_candidate", { role, candidateSha256: candidate.digest, parentCandidateSha256: parent, candidateRevision: candidate.revision });
      },
      async verified(candidate, role) {
        latest = candidate;
        if (trimPython(candidate.code)) await atomicWrite(join(directory, "solution.py"), candidate.code);
        context.store.event("verification", { role, candidateSha256: candidate.digest, candidateRevision: candidate.revision, result: candidate.verification });
        if (candidate.verification.ran && candidate.verification.passed === candidate.verification.total) {
          lastValid = candidate;
          await atomicWrite(join(directory, "last-public-valid.json"), JSON.stringify({ candidateSha256: candidate.digest,
            candidateRevision: candidate.revision }, null, 2) + "\n");
          context.store.event("raw_candidate_promoted", { candidateSha256: candidate.digest, candidateRevision: candidate.revision });
        }
      },
      async checkpoint(phase, ledger, candidate, rounds) {
        await context.ledger(ledger, { phase, candidateSha256: candidate.digest, candidateRevision: candidate.revision, rounds });
      },
      async artifact(artifact) {
        if (artifacts.has(artifact.id)) return;
        if (await context.artifact(artifact.text) !== artifact.id) throw new Error("Context artifact hash mismatch");
        artifacts.set(artifact.id, artifact);
        context.store.event("context_artifact", { role: "handoff", id: artifact.id });
      },
      archive: () => [...artifacts.values()],
      projection(role, projection) { context.store.event("context_selection", { role, included: projection.included, excluded: projection.excluded,
        retrieved: projection.retrieved, originalChars: projection.originalChars, projectedChars: projection.projectedChars }); },
      async protocolFailure(failure, reply) {
        if (await context.artifact(reply) !== failure.replySha256) throw new Error("Protocol reply artifact hash mismatch");
        context.store.event("model_protocol_error", { ...failure, protocol: rawReplyProtocol });
      },
    }).catch(async (error: unknown) => {
      const candidate = config.research?.rollback !== false && lastValid && lastValid.digest !== latest?.digest ? lastValid : latest;
      if (isBudgetStop(error, context.signal) && candidate && trimPython(candidate.code)) {
        await atomicWrite(join(directory, "solution.py"), candidate.code);
        const verification = candidate.verification.ran ? candidate.verification.passed === candidate.verification.total ? "pass" : "fail" : "unverified";
        throw new BudgetExhausted(error instanceof Error ? error.message : "Budget exhausted", {
          candidateSha256: candidate.digest, changedFiles: ["solution.py"], verification });
      }
      throw error;
    });
    const { candidate, calls, ...summary } = result;
    return { ...summary, generationCalls: calls, candidateSha256: trimPython(candidate.code) ? candidate.digest : null,
      candidateRevision: candidate.revision, verification: candidate.verification };
  });
}
