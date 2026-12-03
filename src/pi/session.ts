import { randomUUID } from "node:crypto";
import { Agent } from "@earendil-works/pi-agent-core";
import type { AgentEvent, AgentInitialState, ThinkingLevel } from "@earendil-works/pi-agent-core";
import { clampThinkingLevel, getSupportedThinkingLevels, retryDelayMs } from "@earendil-works/pi-ai";
import type { Api, AssistantMessage, AssistantMessageEventStream, Context, Model, ModelCost, StopReason } from "@earendil-works/pi-ai";
import type { ModelRegistry, SettingsManager } from "@earendil-works/pi-coding-agent";
import { forRole } from "../config.ts";
import type { ModelPolicy, ModelSpec } from "../config.ts";
import { estimateRequestTokens, fitContextWindow } from "../context-window.ts";
import { abortableDelay, isTransientFailure, PI_RECOVERY } from "../provider-recovery.ts";
import type { ProviderRecovery } from "../provider-recovery.ts";
import { ProviderFailure } from "../run.ts";
import type { RunContext } from "../run.ts";
import type { RunStore } from "../storage/runs.ts";
import { describeUsage } from "../usage.ts";

export type RoleTools = NonNullable<AgentInitialState["tools"]>;
type Registry = Pick<ModelRegistry, "find" | "streamSimple">;

/** Pi's own shell settings (shellCommandPrefix and shellPath), which its bash runs with. */
export interface ShellSettings {
  readonly commandPrefix?: string;
  readonly shellPath?: string;
}

export interface PiSession {
  readonly model: Model<Api>;
  readonly thinkingLevel: ThinkingLevel;
  readonly stream: ModelRegistry["streamSimple"];
  readonly registry?: Registry;
  readonly shell?: ShellSettings;
}

export function createPiSession(registry: Registry, model: Model<Api>, thinkingLevel: ThinkingLevel,
  settings?: Pick<SettingsManager, "getShellCommandPrefix" | "getShellPath">): PiSession {
  const commandPrefix = settings?.getShellCommandPrefix(), shellPath = settings?.getShellPath();
  return { model, thinkingLevel, stream: registry.streamSimple.bind(registry), registry,
    ...(commandPrefix || shellPath ? { shell: { ...(commandPrefix ? { commandPrefix } : {}), ...(shellPath ? { shellPath } : {}) } } : {}) };
}

/** Resolve only explicit overrides through Pi; never substitute an unavailable configured model. */
export function resolvePiSession(host: PiSession, spec?: ModelSpec): PiSession {
  if (!spec) return host;
  const model = spec.id === host.model.id && spec.provider === host.model.provider
    ? host.model : host.registry?.find(spec.provider, spec.id);
  if (!model) throw new Error(`Configured chat model ${spec.provider}/${spec.id} is not in Pi's catalog`);
  if (spec.thinkingLevel && !getSupportedThinkingLevels(model).includes(spec.thinkingLevel)) {
    throw new Error(`Thinking level ${spec.thinkingLevel} is not supported by ${spec.provider}/${spec.id}`);
  }
  return { ...host, model, thinkingLevel: spec.thinkingLevel ?? clampThinkingLevel(model, host.thinkingLevel) };
}

export function sessionForRole(host: PiSession, models: ModelPolicy | undefined, role: string): PiSession {
  const spec = forRole(models?.roles, role) ?? models?.default;
  return resolvePiSession(host, spec);
}

export interface RoleSessionInput {
  readonly role: string;
  readonly prompt: string;
  /** The role's system prompt, sent as given; the project's instructions follow it. */
  readonly systemPrompt?: string;
  readonly instructions: readonly string[];
  readonly tools: readonly RoleTools[number][];
  readonly signal: AbortSignal;
  /** Sampling temperature requested from Pi; the provider adapter may drop it (e.g. Anthropic with thinking). */
  readonly temperature?: number;
  /** Why the mode's default temperature was not requested, for the run record. */
  readonly temperatureLeftOut?: "reasoning model";
}

/** How a finished reply ended. Any other stop reason (error, aborted, deferred, pending) is not a settled reply. */
export type SettledStopReason = Extract<StopReason, "stop" | "length" | "toolUse">;

function settled(reason: StopReason): reason is SettledStopReason {
  return reason === "stop" || reason === "length" || reason === "toolUse";
}

export interface RoleReply {
  /** The final assistant message's text parts, untrimmed. */
  readonly text: string;
  /** `stop`: the model finished; `length`: cut off by the output limit; `toolUse`: the loop ended on a tool call. */
  readonly stopReason: SettledStopReason;
}

export type RunRole = (input: RoleSessionInput) => Promise<RoleReply>;

/** A tool result exactly as the model receives it: its one text part as text, any other content as its JSON. */
function resultText(content: unknown): { text: string; format: "text" | "json" } {
  const [part] = Array.isArray(content) && content.length === 1 ? content as unknown[] : [];
  if (part && typeof part === "object" && "type" in part && part.type === "text" && "text" in part && typeof part.text === "string") {
    return { text: part.text, format: "text" };
  }
  return { text: JSON.stringify(content ?? []), format: "json" };
}

/** Provider error text for diagnostics, with anything key- or token-like removed and bounded in length. */
function redactCredentials(text: string): string {
  return text.replace(/\b(sk|pk|rk)-[A-Za-z0-9_*.-]+/g, "$1-[redacted]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]").slice(0, 500);
}

/** An assistant message's text parts, untrimmed. */
function replyText(message: AssistantMessage): string {
  return message.content.flatMap((content) => content.type === "text" ? [content.text] : []).join("");
}

/** One model call's receipt: the model that answered, how the reply ended, and its usage. */
export function describePiReply(message: AssistantMessage, catalogCost?: ModelCost): Record<string, unknown> {
  return { model: message.model, provider: message.provider, responseModel: message.responseModel ?? null,
    responseId: message.responseId ?? null, finishReason: message.stopReason, durationMs: message.durationMs ?? null,
    errorMessage: message.errorMessage ? redactCredentials(message.errorMessage) : null,
    reportedThinkingLevel: message.thinkingLevel ?? null, providerThinkingLevel: message.providerThinkingLevel ?? null,
    usage: describeUsage(message.usage, catalogCost) };
}

function errorText(error: unknown): string {
  return redactCredentials(error instanceof Error ? error.message : String(error));
}

/**
 * Records one role session and every tool call in it, the same way in every mode: the role and session,
 * each call's full arguments, start and end, outcome and error text, and its whole result as a
 * content-addressed artifact, repeats included. It only observes: it never changes a prompt, a tool, a
 * result or a decision, and a recording failure is recorded when it can be and never reaches the model.
 */
export class RoleSessionRecorder {
  readonly session = randomUUID();
  readonly #store: RunStore;
  readonly #role: string;
  readonly #open = new Map<string, { index: number; startedAt: string; started: number }>();
  #calls = 0;
  #requests = 0;

  constructor(store: RunStore, role: string) {
    this.#store = store;
    this.#role = role;
  }

  async start(offered: { provider: string; model: string; thinkingLevel: ThinkingLevel; temperature?: number;
    temperatureLeftOut?: string; systemPrompt: string; prompt: string; tools: readonly RoleTools[number][] }): Promise<void> {
    await this.#safely("role_session_start", async () => {
      const { systemPrompt, prompt, tools, ...model } = offered;
      const definitions = tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
      this.#store.event("role_session_start", { role: this.#role, session: this.session, ...model,
        tools: tools.map(({ name }) => name), toolsSha256: (await this.#store.artifact(JSON.stringify(definitions))).sha256,
        systemPromptSha256: (await this.#store.artifact(systemPrompt)).sha256, promptSha256: (await this.#store.artifact(prompt)).sha256 });
    });
  }

  async observe(event: AgentEvent): Promise<void> {
    if (event.type === "tool_execution_start") {
      const started = performance.now(), startedAt = new Date().toISOString(), index = ++this.#calls;
      await this.#safely("tool_call_start", () => {
        this.#open.set(event.toolCallId, { index, startedAt, started });
        this.#store.event("tool_call_start", { role: this.#role, session: this.session, index, toolCallId: event.toolCallId,
          toolName: event.toolName, arguments: event.args, startedAt });
      });
    } else if (event.type === "tool_execution_end") {
      const ended = performance.now(), endedAt = new Date().toISOString();
      await this.#safely("tool_call_end", async () => {
        const call = this.#open.get(event.toolCallId);
        this.#open.delete(event.toolCallId);
        const { text, format } = resultText((event.result as { content?: unknown } | undefined)?.content);
        const stored = await this.#store.artifact(text);
        this.#store.event("tool_call_end", { role: this.#role, session: this.session, index: call?.index ?? null,
          toolCallId: event.toolCallId, toolName: event.toolName, startedAt: call?.startedAt ?? null, endedAt,
          wallMs: call ? Math.round(ended - call.started) : null, executeMs: event.durationMs ?? null,
          status: event.isError ? "error" : "ok", error: event.isError ? text : null,
          resultFormat: format, resultSha256: stored.sha256, resultBytes: stored.bytes });
      });
    }
  }

  /** Number each model request; when one carries other content than a recorded tool result, name those calls. */
  request(original: Context, sent: Context, changed: boolean): void {
    const request = ++this.#requests;
    if (!changed) return;
    void this.#safely("tool_results_projected", () => {
      const results = (context: Context) => new Map(context.messages.flatMap((message) =>
        message.role === "toolResult" ? [[message.toolCallId, JSON.stringify(message.content)] as const] : []));
      const delivered = results(sent);
      const toolCallIds = [...results(original)].flatMap(([id, content]) => delivered.get(id) === content ? [] : [id]);
      if (toolCallIds.length) this.#store.event("tool_results_projected", { role: this.#role, session: this.session, request, toolCallIds });
    });
  }

  end(failure?: { error: unknown }): void {
    void this.#safely("role_session_end", () => {
      this.#store.event("role_session_end", { role: this.#role, session: this.session, toolCalls: this.#calls,
        unfinishedToolCalls: [...this.#open.keys()], outcome: failure ? "error" : "reply", error: failure ? errorText(failure.error) : null });
    });
  }

  async #safely(stage: string, record: () => void | Promise<void>): Promise<void> {
    try { await record(); } catch (error) {
      try { this.#store.event("recording_error", { role: this.#role, session: this.session, stage, error: errorText(error) }); }
      catch { /* The run store itself is unavailable; the role continues exactly as it would unrecorded. */ }
    }
  }
}

export function createPiRoleRunner(host: PiSession, run: RunContext, models?: ModelPolicy, disableRetries = false,
  recovery: ProviderRecovery = PI_RECOVERY): RunRole {
  return async (input) => {
    const roleSignal = AbortSignal.any([run.signal, input.signal]);
    roleSignal.throwIfAborted();
    const selected = sessionForRole(host, models, input.role);
    const systemPrompt = [...(input.systemPrompt === undefined ? [] : [input.systemPrompt]), ...input.instructions].join("\n\n");
    const prompt = input.prompt;
    // A role without a temperature requests none, and no record carries one: the provider default applies.
    const temperature = input.temperature === undefined ? {} : { temperature: input.temperature };
    const requestedTemperature = input.temperature === undefined ? {} : { requestedTemperature: input.temperature };
    const recorder = new RoleSessionRecorder(run.store, input.role);
    let settlement = Promise.resolve();
    let dispatchFailure: { error: unknown } | undefined;

    const agent = new Agent({
      initialState: { model: selected.model, thinkingLevel: selected.thinkingLevel, systemPrompt, tools: [...input.tools] },
      toolExecution: "sequential",
      async beforeToolCall() {
        await settlement;
        if (dispatchFailure || roleSignal.aborted) return { block: true, terminate: true, reason: "Inference or budget gate stopped this role" };
      },
      async streamFn(model, context, options) {
        await settlement;
        if (dispatchFailure) throw dispatchFailure.error;
        const signal = options?.signal ? AbortSignal.any([roleSignal, options.signal]) : roleSignal;
        // Agent's StreamFn receives a normalized TranscriptContext; the Agent's full history is never changed.
        let projected: Context = context;
        let changed = false;
        try {
          signal.throwIfAborted();
          // Like Pi's auto-compaction trigger: only a request that would overflow the window is changed.
          const fitted = fitContextWindow(projected.messages, model.contextWindow,
            estimateRequestTokens([projected.systemPrompt ?? "", projected.tools ?? []]));
          if (fitted.changed) {
            projected = { ...projected, messages: [...fitted.messages] };
            changed = true;
            run.store.event("context_window_guard", { role: input.role, session: recorder.session, contextWindow: model.contextWindow,
              beforeTokens: fitted.beforeTokens, afterTokens: fitted.afterTokens });
          }
          signal.throwIfAborted();
        } catch (error) {
          // Agent can turn a StreamFn failure into an error message. Retain the original gate/cancellation error.
          dispatchFailure = { error };
          throw error;
        }
        recorder.request(context, projected, changed);
        // Let Pi consume the original stream as soon as the run admits the request.
        return new Promise<AssistantMessageEventStream>((resolve, reject) => {
          settlement = run.dispatch(input.role, async () => {
            signal.throwIfAborted();
            let message: AssistantMessage;
            try {
              const stream = selected.stream(model, projected, { ...options, signal, ...temperature,
                ...(disableRetries ? { maxRetries: 0 } : {}),
                ...(changed ? { disableContinuation: true } : {}) });
              resolve(stream);
              message = await stream.result();
            } catch (error) {
              signal.throwIfAborted();
              const detail = error instanceof Error && error.message ? `: ${redactCredentials(error.message)}` : "";
              throw new Error(`Pi model request failed${detail}`);
            }
            // Every reply with text is saved for reading after the run, settled or not. Failing to save it fails the run.
            const text = replyText(message);
            return { message, replyPath: text ? await run.store.reply(input.role, text) : undefined };
          }, ({ message, replyPath }) => ({ ...describePiReply(message, model.cost), requestedThinkingLevel: selected.thinkingLevel,
            ...requestedTemperature, ...(replyPath === undefined ? {} : { replyPath }),
            // A provider stream that did not settle (failed, aborted, or deferred and never resolved) is
            // infrastructure, not a successfully graded model budget cutoff.
            transportFailure: !settled(message.stopReason) })).then(() => {}, (error: unknown) => {
            dispatchFailure = { error };
            reject(error);
          });
        });
      },
    });
    agent.subscribe((event) => recorder.observe(event));
    const abort = () => { agent.abort(); };
    roleSignal.addEventListener("abort", abort, { once: true });
    let failure: { error: unknown } | undefined;
    try {
      await recorder.start({ provider: selected.model.provider, model: selected.model.id, thinkingLevel: selected.thinkingLevel,
        ...temperature, ...(input.temperatureLeftOut === undefined ? {} : { temperatureLeftOut: input.temperatureLeftOut }),
        systemPrompt, prompt, tools: input.tools });
      roleSignal.throwIfAborted();
      await agent.prompt(prompt);
      await settlement;
      // Consecutive transient failures, reset by any successful reply in between, as in Pi's AgentSession.
      for (let failures = 0, from = 0; ;) {
        roleSignal.throwIfAborted();
        if (dispatchFailure) throw dispatchFailure.error;
        const messages = agent.state.messages;
        const failed = messages.at(-1);
        if (failed?.role !== "assistant" || !isTransientFailure(failed, selected.model.contextWindow)) break;
        if (messages.slice(from, -1).some((message) => message.role === "assistant" && message.stopReason !== "error")) failures = 0;
        if (++failures > recovery.maxRetries) break;
        const delayMs = retryDelayMs(recovery, failures);
        run.store.event("provider_retry", { role: input.role, session: recorder.session, attempt: failures, maxRetries: recovery.maxRetries, delayMs,
          errorMessage: failed.errorMessage ? redactCredentials(failed.errorMessage) : null });
        await abortableDelay(delayMs, roleSignal);
        // Keep the failed request's receipt, but never send the failed reply back to the model.
        agent.state.messages = messages.slice(0, -1);
        from = agent.state.messages.length;
        await agent.continue();
        await settlement;
      }
      roleSignal.throwIfAborted();
      const reply = agent.state.messages.findLast((message) => message.role === "assistant");
      if (reply?.role !== "assistant" || !settled(reply.stopReason)) {
        // Keep the stop reason and the provider's own explanation (e.g. a 401 or a blocked connection) for diagnosis.
        const reason = reply?.role === "assistant" ? ` (stopReason: ${reply.stopReason})` : "";
        const detail = reply?.role === "assistant" && reply.errorMessage ? `: ${redactCredentials(reply.errorMessage)}` : "";
        // A transient failure here means its retries ran out (the loop above leaves on one only then).
        const spent = reply?.role === "assistant" && isTransientFailure(reply, selected.model.contextWindow);
        throw new (spent ? ProviderFailure : Error)(`Pi role did not settle with a usable response${reason}${detail}`);
      }
      return { text: replyText(reply), stopReason: reply.stopReason };
    } catch (error) {
      failure = { error };
      throw error;
    } finally {
      roleSignal.removeEventListener("abort", abort);
      recorder.end(failure);
    }
  };
}
