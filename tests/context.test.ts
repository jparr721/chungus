import assert from "node:assert/strict";
import test from "node:test";
import { activeContextQuery, compactObservations, contextArtifact, fitContextWindow, retrieveContext, selectContext } from "../src/context.ts";
import type { ContextPolicy, ContextRanker } from "../src/context.ts";

const policy: ContextPolicy = { selection: "full", maxChars: 4000, compaction: "off", observationChars: 200,
  recentObservations: 1, retrieve: false, retrievalLimit: 2, minScore: 0.5 };
const signal = new AbortController().signal;
const required = "Task: fix the comparator. Protected task and verification rules.";

test("full context keeps original order without model calls and is never cut by the handoff budget", async () => {
  const a = contextArtifact("the first observation");
  const b = contextArtifact("the second observation");
  const rank: ContextRanker = async () => assert.fail("Unexpected rank request");
  const projection = await selectContext(required, "comparator", [a, b, a], [], policy, signal, rank);
  assert.deepEqual(projection.included, [a.id, b.id]);
  assert.deepEqual(projection.excluded, []);
  assert.equal(projection.originalChars, projection.projectedChars);
  assert.ok(projection.text.startsWith(required));
  assert.ok(projection.text.indexOf(a.text) < projection.text.indexOf(b.text));
  const over = await selectContext(required, "comparator", [a, b], [], { ...policy, maxChars: required.length }, signal);
  assert.deepEqual(over.included, [a.id, b.id]);
  assert.equal(over.text, projection.text);
});

test("heuristic selection preserves required context and includes useful artifacts within exact character limit", async () => {
  const long = contextArtifact("comparator " + "a".repeat(3000));
  const short = contextArtifact("comparator behavior under duplicate keys");
  const irrelevant = contextArtifact("authentication details");
  const projection = await selectContext(required, "comparator duplicate", [long, short, irrelevant], [],
    { ...policy, selection: "heuristic", maxChars: 250 }, signal);
  assert.deepEqual(projection.included, [short.id]);
  assert.deepEqual(projection.excluded, [long.id, irrelevant.id]);
  assert.ok(projection.text.startsWith(required));
  assert.equal(projection.text.length, projection.projectedChars);
  assert.ok(projection.projectedChars <= 250);
  // Required context always survives; the budget only limits optional artifacts.
  const tight = await selectContext(required, "comparator", [short], [], { ...policy, selection: "heuristic", maxChars: 2 }, signal);
  assert.equal(tight.text, required);
  assert.deepEqual(tight.included, []);
  assert.deepEqual(tight.excluded, [short.id]);
});

test("decision selection uses configurable threshold over supplied IDs and falls back on invalid responses", async () => {
  const a = contextArtifact("comparator duplicate keys");
  const b = contextArtifact("authentication");
  const rank: ContextRanker = async (purpose, query, candidates) => {
    assert.equal(purpose, "context_relevance");
    assert.equal(query, "comparator");
    assert.deepEqual(new Set(candidates.map(({ id }) => id)), new Set([a.id, b.id]));
    return { [a.id]: 0.6, [b.id]: 0.8 };
  };
  const config: ContextPolicy = { ...policy, selection: "decision", minScore: 0.75 };
  const result = await selectContext(required, "comparator", [a, b], [], config, signal, rank);
  assert.deepEqual(result.included, [b.id]);
  const fallback = await selectContext(required, "comparator", [a, b], [], config, signal, async () => ({ [a.id]: NaN, arbitrary: 1 }));
  assert.deepEqual(fallback.included, [a.id]);
  await assert.rejects(selectContext(required, "comparator", [a], [], config, signal,
    async () => { throw new Error("budget exhausted"); }), /budget exhausted/);
});

test("decision rank payload is bounded and retrieval is optional, lexical and recoverable by exact ID", async () => {
  const archive = contextArtifact("The old comparator behavior was lost from the active notes");
  const unavailable = contextArtifact("Unrelated historical fact");
  const available = Array.from({ length: 18 }, (_, i) => contextArtifact("comparator " + String(i) + "X".repeat(3000)));
  const rank: ContextRanker = async (_purpose, _query, candidates) => {
    assert.equal(candidates.length, 16);
    assert.ok(candidates.every(({ text }) => text.length <= 2000));
    return Object.fromEntries(candidates.map(({ id }) => [id, 0]));
  };
  await selectContext(required, "comparator", available, [], { ...policy, selection: "decision" }, signal, rank);
  const config: ContextPolicy = { ...policy, selection: "decision", minScore: 0.9, retrieve: true };
  const retr = await selectContext(required, `retrieve ${unavailable.id}`, [], [archive, unavailable], config, signal,
    async () => ({ [unavailable.id]: 0 }));
  assert.deepEqual(retr.retrieved, [unavailable.id]);
  assert.equal(retrieveContext(unavailable.id, [archive, unavailable], 1)[0]?.text, unavailable.text);
  assert.deepEqual(retrieveContext("comparator", [archive, unavailable], 1), [archive]);
  const disabled = await selectContext(required, "comparator", [], [archive], { ...policy, retrieve: false }, signal);
  assert.deepEqual(disabled.included, []);
  assert.throws(() => retrieveContext("comparator", [{ id: archive.id, text: "bad hash" }], 1), /invalid hash/);
});

type Message = { role: string; content: string | { type: string; text?: string; id?: string; data?: string; textSignature?: string }[];
  toolCallId?: string; isError?: boolean; toolName?: string; timestamp?: number };

const assistant = (...ids: string[]): Message => ({ role: "assistant", content: ids.map((id) => ({ type: "toolCall", id })) });
const tool = (id: string, text: string, error = false): Message => ({ role: "toolResult", toolCallId: id, toolName: "read", isError: error,
  timestamp: 1, content: [{ type: "text", text }] });

test("masking only old tool results retains recent batch, message pairing, errors, images and signed text", async () => {
  const old = "first code line\n" + "old content ".repeat(300) + "\nlast code line";
  const original: Message[] = [
    { role: "system", content: "Tools and system instructions" }, { role: "user", content: required },
    assistant("old", "error", "image", "signed"), tool("old", old), tool("error", "error ".repeat(100), true),
    { ...tool("image", old), content: [{ type: "image", data: "base64" }] },
    { ...tool("signed", old), content: [{ type: "text", text: old, textSignature: "provider-signature" }] },
    assistant("recent-one", "recent-two"), tool("recent-one", old), tool("recent-two", old),
  ];
  const snapshot = structuredClone(original);
  const projected = await compactObservations(original, "task", { ...policy, compaction: "mask", recentObservations: 0 }, signal);
  assert.deepEqual(original, snapshot);
  assert.deepEqual(projected.messages.map(({ role, toolCallId }) => ({ role, toolCallId })), original.map(({ role, toolCallId }) => ({ role, toolCallId })));
  assert.equal(projected.artifacts.length, 1);
  for (const index of [0, 1, 2, 4, 5, 6, 7, 8, 9]) assert.equal(projected.messages[index], original[index]);
  const masked = projected.messages[3]?.content;
  assert.ok(Array.isArray(masked));
  const artifact = projected.artifacts[0]!;
  assert.match(masked[0]?.text ?? "", new RegExp(artifact.id));
  assert.match(masked[0]?.text ?? "", /first code line/);
  assert.match(masked[0]?.text ?? "", /last code line/);
  assert.ok((masked[0]?.text?.length ?? Infinity) <= policy.observationChars);
  assert.deepEqual(JSON.parse(retrieveContext(artifact.id, projected.artifacts, 1)[0]!.text), snapshot[3]?.content);
  assert.ok(projected.projectedChars < projected.originalChars);
  const repeated = await compactObservations(original, "task", { ...policy, compaction: "mask", recentObservations: 0 }, signal);
  assert.deepEqual(repeated, projected);
  const alreadyMasked = await compactObservations(projected.messages, "task", { ...policy, compaction: "mask" }, signal);
  assert.deepEqual(alreadyMasked.messages, projected.messages);
  assert.deepEqual(alreadyMasked.artifacts, []);
});

test("decision compaction retains relevant observations and masks low-score results without removing latest calls", async () => {
  const relevant = tool("one", "comparator duplicates ".repeat(150));
  const irrelevant = tool("two", "unrelated data ".repeat(150));
  const recent = tool("three", "recent data ".repeat(150));
  const messages = [assistant("one", "two"), relevant, irrelevant, assistant("three"), recent];
  const config: ContextPolicy = { ...policy, compaction: "decision", minScore: 0.7 };
  const a = contextArtifact(JSON.stringify(relevant.content));
  const b = contextArtifact(JSON.stringify(irrelevant.content));
  const result = await compactObservations(messages, "comparator", config, signal, async (purpose) => {
    assert.equal(purpose, "context_compaction");
    return { [a.id]: 0.8, [b.id]: 0.6 };
  });
  assert.equal(result.messages[1], relevant);
  assert.notEqual(result.messages[2], irrelevant);
  assert.equal(result.messages[4], recent);
  assert.deepEqual(result.compacted, [b.id]);
  const fallback = await compactObservations(messages, "comparator", config, signal);
  assert.deepEqual(fallback, await compactObservations(messages, "comparator", {...config, compaction: "mask"}, signal));
  const off = await compactObservations(messages, "comparator", policy, signal);
  assert.deepEqual(off.messages, messages);
  assert.deepEqual(off.artifacts, []);
});

test("cancellation is respected in projection and compaction", async () => {
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(selectContext(required, "query", [], [], policy, abort.signal), { name: "AbortError" });
  await assert.rejects(compactObservations([], "query", policy, abort.signal), { name: "AbortError" });
});

test("shared revision metadata does not turn irrelevant handoffs into semantic matches", async () => {
  const digest = "a".repeat(64);
  const items = ["rainbow", "mountain", "piano"].map((notes) => contextArtifact(JSON.stringify({ role: "worker", revision: digest, notes }), notes));
  const projected = await selectContext("required", `calculate perimeter\nCandidate revision: ${digest}`, items, [],
    { ...policy, selection: "heuristic" }, signal);
  assert.deepEqual(projected.included, []);
  assert.deepEqual(retrieveContext(items[0]!.id, items, 1), [items[0]]);
  const derived = contextArtifact("Repeated recalled parser evidence", "");
  assert.deepEqual(retrieveContext("parser", [derived], 1), []);
  assert.deepEqual(retrieveContext(derived.id, [derived], 1), [derived]);
});

test("request-local active tool action survives a long opening task when scoring", async () => {
  const longTask = "original task ".repeat(600);
  const messages = [{ role: "assistant", content: [{ type: "text", text: "long narrative ".repeat(500) },
    { type: "toolCall", id: "internal-id", name: "repo_read", arguments: { path: "src/parser.ts" } }] }];
  const query = activeContextQuery(messages, longTask);
  assert.match(query.slice(0, 4000), /src\/parser\.ts/);
  assert.doesNotMatch(query.slice(0, 4000), /internal-id/);
  const artifact = contextArtifact("parser implementation");
  await selectContext("required", query, [artifact], [], { ...policy, selection: "decision" }, signal, async (_purpose, boundedQuery) => {
    assert.match(boundedQuery, /src\/parser\.ts/);
    return { [artifact.id]: 1 };
  });
});

test("near the context window, the oldest tool outputs are masked until the request fits", async () => {
  const big = (id: string) => [
    { role: "assistant", content: [{ type: "toolCall", id, name: "repo_read", arguments: { path: id } }] },
    { role: "toolResult", toolCallId: id, toolName: "repo_read", isError: false, content: [{ type: "text", text: `${id} ` + "x".repeat(40_000) }] },
  ];
  const messages = [{ role: "user", content: "Fix the task" }, ...big("first"), ...big("second"), ...big("third")];
  const under = await fitContextWindow(messages, 1_000_000, signal);
  assert.equal(under.changed, false);
  assert.equal(under.messages, messages);
  // About 30k estimated tokens; a 40k window leaves 23,616 after the 16,384-token reserve.
  const fitted = await fitContextWindow(messages, 40_000, signal);
  assert.equal(fitted.changed, true);
  const text = (index: number) => JSON.stringify(fitted.messages[index]);
  assert.match(text(2), /Observation masked/);
  assert.doesNotMatch(text(6), /Observation masked/, "the newest tool output stays intact");
  assert.ok(JSON.stringify(fitted.messages).length / 4 <= 40_000 - 16_384);
  assert.equal(fitted.messages.length, messages.length);
});
