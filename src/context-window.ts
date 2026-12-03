import { createHash } from "node:crypto";

type MessageLike = { readonly role: string; readonly content: unknown };
type TextResult = MessageLike & { role: "toolResult"; toolCallId: string; isError: false; content: { type: "text"; text: string }[] };

/** Pi's auto-compaction reserve: act only when a request would exceed contextWindow - reserveTokens. */
const CONTEXT_RESERVE_TOKENS = 16_384;
/** The most characters a masked tool output keeps: a note of its size, then its head and tail. */
const MASKED_CHARS = 1000;

/** Conservative token estimate for request data, about four characters per token as Pi estimates text. */
export function estimateRequestTokens(value: unknown): number {
  return Math.ceil(JSON.stringify(value).length / 4);
}

/** Lets a long role continue past the model's context window instead of failing. Below the threshold it
 * changes nothing. Above it, the oldest tool outputs are masked (head and tail kept, marked with the SHA-256 of
 * their content) until the request fits; the newest outputs, roles and tool-call IDs are always kept. */
export function fitContextWindow<T extends MessageLike>(messages: readonly T[], contextWindow: number | undefined, fixedTokens = 0) {
  const beforeTokens = fixedTokens + estimateRequestTokens(messages);
  const budget = (contextWindow ?? 0) - CONTEXT_RESERVE_TOKENS;
  let fitted: readonly T[] = messages, afterTokens = beforeTokens, changed = false;
  if (!contextWindow || budget <= 0 || beforeTokens <= budget) return { messages: fitted, changed, beforeTokens, afterTokens };
  const observations = messages.filter((message) => message.role === "toolResult").length;
  for (let recent = observations - 1; recent >= 0 && afterTokens > budget; recent--) {
    const masked = maskObservations(messages, recent);
    if (!masked) continue;
    fitted = masked;
    changed = true;
    afterTokens = fixedTokens + estimateRequestTokens(fitted);
  }
  return { messages: fitted, changed, beforeTokens, afterTokens };
}

function object(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function textResult(message: MessageLike): message is TextResult {
  return message.role === "toolResult" && "toolCallId" in message && typeof message.toolCallId === "string" &&
    "isError" in message && message.isError === false && Array.isArray(message.content) && message.content.length > 0 &&
    message.content.every((part: unknown) => object(part) && part.type === "text" && typeof part.text === "string" && !part.textSignature);
}

function latestCalls(messages: readonly MessageLike[]): Set<string> {
  for (const message of [...messages].reverse()) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    const calls = message.content.filter((part: unknown) => object(part) && part.type === "toolCall" && typeof part.id === "string");
    if (calls.length) return new Set(calls.map((part: { id: string }) => part.id));
  }
  return new Set();
}

function mask(id: string, plain: string): string | undefined {
  const label = `[Observation masked; original ${plain.length} chars. Artifact ID: ${id}.]`;
  if (label.length > MASKED_CHARS || label.length >= plain.length) return undefined;
  const separator = "\n…\n";
  const room = MASKED_CHARS - label.length - separator.length * 2;
  const head = room > 0 ? plain.slice(0, Math.ceil(room / 2)).replace(/[\uD800-\uDBFF]$/, "") : "";
  const tailSize = Math.floor(room / 2);
  const tail = tailSize > 0 ? plain.slice(-tailSize).replace(/^[\uDC00-\uDFFF]/, "") : "";
  const value = `${label}${head ? separator + head : ""}${tail ? separator + tail : ""}`;
  return value.length <= MASKED_CHARS && value.length < plain.length ? value : undefined;
}

/** The messages with every long text tool output masked except the `recent` newest and the latest calls' results, or
 * undefined when none is masked. Every message role and tool-call ID is kept; the original transcript is not changed. */
function maskObservations<T extends MessageLike>(messages: readonly T[], recent: number): T[] | undefined {
  const last = latestCalls(messages);
  const kept = new Set(messages.flatMap((message, index) => message.role === "toolResult" ? [index] : []).reverse().slice(0, recent));
  const result = [...messages];
  let masked = false;
  for (const [index, message] of messages.entries()) {
    if (!textResult(message) || kept.has(index) || last.has(message.toolCallId)) continue;
    const plain = message.content.map(({ text }) => text).join("\n");
    if (plain.length <= MASKED_CHARS) continue;
    const content = JSON.stringify(message.content);
    const replacement = mask(createHash("sha256").update(content).digest("hex"), plain);
    if (replacement === undefined || JSON.stringify([{ type: "text", text: replacement }]).length >= content.length) continue;
    result[index] = { ...message, content: [{ type: "text", text: replacement }] } as T;
    masked = true;
  }
  return masked ? result : undefined;
}
