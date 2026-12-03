import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { fitContextWindow } from "../src/context-window.ts";

type Message = { role: string; content: unknown; toolCallId?: string; toolName?: string; isError?: boolean };

function assistant(...ids: string[]): Message {
  return { role: "assistant", content: ids.map((id) => ({ type: "toolCall", id, name: "repo_read", arguments: { path: id } })) };
}

function tool(id: string, text: string, isError = false): Message {
  return { role: "toolResult", toolCallId: id, toolName: "repo_read", isError, content: [{ type: "text", text }] };
}

test("near the context window, the oldest tool outputs are masked until the request fits", () => {
  const big = (id: string) => [assistant(id), tool(id, `${id} ` + "x".repeat(40_000))];
  const messages = [{ role: "user", content: "Fix the task" }, ...big("first"), ...big("second"), ...big("third")];
  const under = fitContextWindow(messages, 1_000_000);
  assert.equal(under.changed, false);
  assert.equal(under.messages, messages);
  // About 30k estimated tokens; a 40k window leaves 23,616 after the 16,384-token reserve.
  const fitted = fitContextWindow(messages, 40_000);
  assert.equal(fitted.changed, true);
  const text = (index: number) => JSON.stringify(fitted.messages[index]);
  assert.match(text(2), /Observation masked/);
  assert.doesNotMatch(text(6), /Observation masked/, "the newest tool output stays intact");
  assert.ok(JSON.stringify(fitted.messages).length / 4 <= 40_000 - 16_384);
  assert.equal(fitted.messages.length, messages.length);
});

test("masking keeps the latest calls' results, message pairing, errors, images and signed text", () => {
  const old = "first code line\n" + "old content ".repeat(3000) + "\nlast code line";
  const original: Message[] = [
    { role: "user", content: "Fix the task" },
    assistant("old", "error", "image", "signed"), tool("old", old), tool("error", "error ".repeat(3000), true),
    { ...tool("image", old), content: [{ type: "image", data: "base64" }] },
    { ...tool("signed", old), content: [{ type: "text", text: old, textSignature: "provider-signature" }] },
    assistant("recent-one", "recent-two"), tool("recent-one", old), tool("recent-two", old),
  ];
  const snapshot = structuredClone(original);
  const fitted = fitContextWindow(original, 16_384 + 1_000);
  assert.equal(fitted.changed, true);
  assert.deepEqual(original, snapshot, "the transcript itself is never changed");
  assert.deepEqual(fitted.messages.map(({ role, toolCallId }) => ({ role, toolCallId })),
    original.map(({ role, toolCallId }) => ({ role, toolCallId })));
  for (const index of [0, 1, 3, 4, 5, 6, 7, 8]) assert.equal(fitted.messages[index], original[index]);
  const [masked] = fitted.messages[2]?.content as { text: string }[];
  const id = createHash("sha256").update(JSON.stringify(original[2]?.content)).digest("hex");
  assert.ok(masked!.text.startsWith(`[Observation masked; original ${old.length} chars. Artifact ID: ${id}.]`));
  assert.match(masked!.text, /first code line/);
  assert.match(masked!.text, /last code line/);
  assert.ok(masked!.text.length <= 1000);
  assert.deepEqual(fitContextWindow(original, 16_384 + 1_000), fitted, "the same request is masked the same way");
});
