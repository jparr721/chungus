import { randomUUID } from "node:crypto";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { Api, AssistantMessage, Model, ToolCall } from "@earendil-works/pi-ai";
import type { PiSession } from "../../src/pi/session.ts";

export const deepSeekModel: Model<"openai-completions"> = {
  id: "deepseek/deepseek-v4.1-flash-1017", name: "DeepSeek", api: "openai-completions", provider: "openrouter",
  baseUrl: "https://openrouter.ai/api/v1", input: ["text"], reasoning: true,
  contextWindow: 1_048_576, maxTokens: 393_216,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

export function piSession(stream: PiSession["stream"]): PiSession {
  return { model: deepSeekModel, thinkingLevel: "high", stream };
}

function assistantMessage(model: Model<Api>, status: AssistantMessage["stopReason"]): AssistantMessage {
  return {
    role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
    usage: {
      input: 25, output: 12, cacheRead: 0, cacheWrite: 0, totalTokens: 37,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: status,
  };
}

export function assistantReply(model: Model<Api>, reply: string | Pick<ToolCall, "name" | "arguments">) {
  const stream = createAssistantMessageEventStream();
  const partial = assistantMessage(model, "pending");
  stream.push({ type: "start", partial });
  if (typeof reply === "string") {
    stream.push({ type: "done", reason: "stop", message: {
      ...partial, stopReason: "stop", content: [{ type: "text", text: reply }],
    } });
  } else {
    stream.push({ type: "done", reason: "toolUse", message: {
      ...partial, stopReason: "toolUse", content: [{ type: "toolCall", id: randomUUID(), ...reply }],
    } });
  }
  return stream;
}

export function waitForAssistantAbort(model: Model<Api>, signal: AbortSignal) {
  const stream = createAssistantMessageEventStream();
  const partial = assistantMessage(model, "pending");
  stream.push({ type: "start", partial });
  const abort = () => stream.push({ type: "error", reason: "aborted",
    error: { ...partial, stopReason: "aborted", errorMessage: "Mock native stream aborted" } });
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  return stream;
}
