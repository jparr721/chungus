import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import type { AssistantMessage, ClassifierContext, ClassifierResult, Context, ModelsClassifierOptions, ModelsSimpleStreamOptions, Usage } from "@earendil-works/pi-ai";
import type { DecisionPolicy } from "../src/config.ts";
import { parseConfig } from "../src/config.ts";
import { createDecisionRanker, describePiReply, describeUsage } from "../src/decision.ts";
import { contextArtifact, lexicalScores, selectContext } from "../src/context.ts";
import type { PiSession } from "../src/pi/session.ts";
import type { RunContext } from "../src/run.ts";
import { startRun } from "../src/run.ts";

const candidates = [{ id: "a", text: "read config" }, { id: "b", text: "write test" }];
const query = "read config";
const signal = new AbortController().signal;
const usage: Usage = { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12,
  cost: { input: 0.01, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.025, totalFromProvider: true } };
const nativePolicy: DecisionPolicy = { mode: "native-classifier", model: { provider: "fixture", id: "native" }, maxCalls: 2, threshold: 0.5 };
const chatPolicy: DecisionPolicy = { ...nativePolicy, mode: "chat-json", model: { provider: "fixture", id: "chat" } };

function nativeResult(answers: ClassifierResult["answers"] = {
  item_0: { type: "bool", probability: 0.2 }, item_1: { type: "bool", probability: 0.9 },
}): ClassifierResult {
  return { provider: "fixture", model: "native", api: "fixture", answers, stopReason: "stop", timestamp: 1, usage };
}

function chatResult(content: string): AssistantMessage {
  return { role: "assistant", api: "fixture", provider: "fixture", model: "chat", content: [{ type: "text", text: content }],
    stopReason: "stop", timestamp: 1, usage };
}

// Minimal scripted boundary adapter; no Pi runtime imports, credentials, or inference network calls.
function host(native?: (context: ClassifierContext, options?: ModelsClassifierOptions) => ClassifierResult,
  chat?: (context: Context, options?: ModelsSimpleStreamOptions) => AssistantMessage): PiSession {
  const model = { provider: "fixture", id: "chat", maxTokens: 128 };
  const registry = {
    find: (provider: string, id: string) => provider === "fixture" && id === "chat" ? model : undefined,
    findOfType: (type: string, provider: string, id: string) => type === "classifier" && provider === "fixture" && id === "native"
      ? { provider, id } : undefined,
    classify: async (_model: unknown, context: ClassifierContext, options?: ModelsClassifierOptions) => {
      assert.ok(native, "Unexpected classifier dispatch");
      return native(context, options);
    },
    streamSimple: (_model: unknown, context: Context, options?: ModelsSimpleStreamOptions) => ({ result: async () => {
      assert.ok(chat, "Unexpected chat dispatch");
      return chat(context, options);
    } }),
  };
  return { model, thinkingLevel: "off", registry, stream: registry.streamSimple } as unknown as PiSession;
}

async function fixture(t: TestContext, execute: (run: RunContext) => Promise<unknown>, maxCalls = 12, maxCostUsd?: number) {
  const output = await mkdtemp(join(tmpdir(), "chungus-decision-test-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  const handle = await startRun("pi-task-driven", parseConfig({ output, maxCalls, ...(maxCostUsd === undefined ? {} : { maxCostUsd }) }), {}, execute);
  const result = await handle.result;
  const events: Record<string, unknown>[] = (await readFile(join(handle.directory, "events.jsonl"), "utf8"))
    .trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  return { result, events };
}

test("disabled/heuristic decisions use no provider dispatch", async (t) => {
  const { result, events } = await fixture(t, async (run) => {
    assert.equal(createDecisionRanker(host(), run, { ...nativePolicy, mode: "disabled" }), undefined);
    const rank = createDecisionRanker(host(), run, { ...nativePolicy, mode: "heuristic" })!;
    assert.deepEqual(await rank("context_relevance", query, candidates, signal), {});
    assert.deepEqual(lexicalScores(query, candidates), { a: 1, b: 0 });
  });
  assert.equal(result.state, "completed");
  assert.equal(events.filter(({ type }) => type === "inference_start").length, 0);
});

test("native classifier batches questions, accounts usage, caches exact input and respects decision cap", async (t) => {
  const adapter = host((context, options) => {
    assert.equal(options?.maxRetries, 0);
    assert.ok(options?.signal);
    assert.deepEqual(Object.keys(context.questions), ["item_0", "item_1"]);
    assert.equal(context.questions.item_0?.type, "bool");
    assert.deepEqual(context.state.candidates, candidates);
    return nativeResult();
  });
  const { result, events } = await fixture(t, async (run) => {
    const rank = createDecisionRanker(adapter, run, { ...nativePolicy, maxCalls: 1 })!;
    assert.deepEqual(await rank("context_relevance", query, candidates, signal), { a: 0.2, b: 0.9 });
    assert.deepEqual(await rank("context_relevance", query, candidates, signal), { a: 0.2, b: 0.9 });
    assert.deepEqual(await rank("next_action", query, candidates, signal), { a: 1, b: 0 });
  });
  assert.equal(result.state, "completed");
  const receipts = events.filter(({ type }) => type === "inference_end");
  assert.equal(receipts.length, 1);
  assert.deepEqual(receipts[0]?.usage, describeUsage(usage));
  assert.deepEqual(events.filter(({ type }) => type === "decision").map(({ reason }) => reason), ["model", "cache", "call_limit"]);
});

test("invalid native score or missing usage is not trusted or reported as free", async (t) => {
  const adapter = host(() => ({ ...nativeResult({ item_0: { type: "bool", probability: 5 } }), usage: undefined }));
  const { result, events } = await fixture(t, async (run) => {
    const rank = createDecisionRanker(adapter, run, nativePolicy)!;
    assert.deepEqual(await rank("context_compaction", query, candidates, signal), {});
  });
  assert.equal(result.state, "completed");
  assert.equal(events.find(({ type }) => type === "decision")?.reason, "invalid_response");
  assert.deepEqual(events.find(({ type }) => type === "inference_end")?.usage, describeUsage(undefined));
  assert.equal(describeUsage(undefined).billedUsd, null);
  assert.equal(describeUsage(undefined).totalTokens, null);
});

test("chat comparator rejects repeated/unknown IDs and accepts exact bounded JSON scores", async (t) => {
  let calls = 0;
  const adapter = host(undefined, (context, options) => {
    assert.equal(options?.maxTokens, 128);
    assert.equal(options?.maxRetries, 0);
    assert.equal(context.tools, undefined);
    return chatResult(++calls === 1 ? '[{"id":"a","score":0.3},{"id":"a","score":0.8}]'
      : '[{"id":"b","score":0.7},{"id":"a","score":0.8}]');
  });
  const { result, events } = await fixture(t, async (run) => {
    const rank = createDecisionRanker(adapter, run, chatPolicy)!;
    assert.deepEqual(await rank("next_action", query, candidates, signal), { a: 1, b: 0 });
    assert.deepEqual(await rank("next_action", query, candidates, signal), { a: 0.8, b: 0.7 });
  });
  assert.equal(result.state, "completed");
  assert.equal(calls, 2);
  assert.deepEqual(events.filter(({ type }) => type === "decision").map(({ reason }) => reason), ["invalid_response", "model"]);
});

test("fallback abstains on routing, continuation and effort; no lexical false positive", async (t) => {
  const { result, events } = await fixture(t, async (run) => {
    const rank = createDecisionRanker(host(), run, { ...nativePolicy, mode: "heuristic" })!;
    for (const purpose of ["entry_route", "continue", "reasoning_effort"] as const) {
      assert.deepEqual(await rank(purpose, query, candidates, signal), { a: 0, b: 0 });
    }
  });
  assert.equal(result.state, "completed");
  assert.equal(events.filter(({ type }) => type === "inference_start").length, 0);
});

test("context decision fallback runs exactly the direct heuristic instead of applying a classifier threshold", async (t) => {
  const { result } = await fixture(t, async (run) => {
    const rank = createDecisionRanker(host(), run, { ...nativePolicy, mode: "heuristic" })!;
    const artifact = contextArtifact("Parser accepts tokens with unusual whitespace and comments before input processing");
    const policy = { selection: "heuristic" as const, maxChars: 4000, compaction: "off" as const, observationChars: 1000,
      recentObservations: 2, retrieve: false, retrievalLimit: 3, minScore: 0.9 };
    const direct = await selectContext("required", "fix parser", [artifact], [], policy, signal);
    const fallback = await selectContext("required", "fix parser", [artifact], [], { ...policy, selection: "decision" }, signal, rank);
    assert.deepEqual(fallback, direct);
    assert.deepEqual(direct.included, [artifact.id]);
  });
  assert.equal(result.state, "completed");
});

test("missing successful chat usage is unknown even with a priced catalog model", async (t) => {
  const zero = { ...usage, input: 0, output: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const reply = { ...chatResult("nonempty answer"), usage: zero };
  const price = { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 };
  assert.equal((describePiReply(reply, price).usage as ReturnType<typeof describeUsage>).estimatedUsd, null);
  assert.equal((describePiReply(reply, price).usage as ReturnType<typeof describeUsage>).totalTokens, null);
  const { result } = await fixture(t, async (run) => {
    await run.dispatch("worker", async () => reply, (message) => describePiReply(message, price));
    assert.fail("Missing usage must stop a configured cost budget");
  }, 10, 1);
  assert.equal(result.state, "budget_exhausted");
  const billed = { ...zero, cost: { ...zero.cost, total: 0.1, totalFromProvider: true } };
  assert.equal(describeUsage(billed).billedUsd, 0.1);
  assert.equal(describeUsage(billed).totalTokens, null);
  assert.equal(describeUsage({ ...usage, totalTokens: 0 }).totalTokens, null);
});

test("context decision cache scopes do not change semantic query or reuse another revision", async (t) => {
  const { result, events } = await fixture(t, async (run) => {
    const rank = createDecisionRanker(host((context) => {
      assert.equal(context.state.query, query);
      return nativeResult();
    }), run, nativePolicy)!;
    await rank("context_relevance", query, candidates, signal, "revision-one");
    await rank("context_relevance", query, candidates, signal, "revision-two");
    await rank("context_relevance", query, candidates, signal, "revision-two");
  });
  assert.equal(result.state, "completed");
  assert.deepEqual(events.filter(({ type }) => type === "decision").map(({ reason }) => reason), ["model", "model", "cache"]);
});

test("hard run cap propagates instead of falling back to a decision", async (t) => {
  const { result, events } = await fixture(t, async (run) => {
    const rank = createDecisionRanker(host(() => nativeResult()), run, nativePolicy)!;
    await rank("next_action", query, candidates, signal);
    await rank("continue", query, candidates, signal);
  }, 1);
  assert.equal(result.state, "budget_exhausted");
  assert.equal(events.filter(({ type }) => type === "inference_start").length, 1);
  assert.equal(events.filter(({ type }) => type === "decision").length, 1);
});

test("an unpriced native classifier cannot bypass the settled cost gate", async (t) => {
  const unpriced = { ...usage, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const { result, events } = await fixture(t, async (run) => {
    const rank = createDecisionRanker(host(() => ({ ...nativeResult(), usage: unpriced })), run, nativePolicy)!;
    await rank("next_action", query, candidates, signal);
  }, 12, 1);
  assert.equal(result.state, "budget_exhausted");
  assert.equal(events.filter(({ type }) => type === "inference_end").length, 1);
  assert.equal(events.filter(({ type }) => type === "decision").length, 0);
  const receipt = events.find(({ type }) => type === "inference_end")?.usage;
  assert.deepEqual(receipt, describeUsage(unpriced, false));
});

test("aborted native response stops and does not score candidates", async (t) => {
  const { result, events } = await fixture(t, async (run) => {
    const rank = createDecisionRanker(host(() => ({ ...nativeResult(), stopReason: "aborted" })), run, nativePolicy)!;
    await assert.rejects(rank("next_action", query, candidates, signal), { name: "AbortError" });
  });
  assert.equal(result.state, "completed");
  assert.equal(events.filter(({ type }) => type === "inference_start").length, 1);
  assert.equal(events.filter(({ type }) => type === "decision").length, 0);
});

test("cancellation and invalid input IDs stop before dispatch", async (t) => {
  const { result, events } = await fixture(t, async (run) => {
    const rank = createDecisionRanker(host(() => nativeResult()), run, nativePolicy)!;
    const abort = new AbortController();
    abort.abort();
    await assert.rejects(rank("continue", query, candidates, abort.signal), { name: "AbortError" });
    await assert.rejects(rank("continue", query, [candidates[0]!, candidates[0]!], signal), /candidate IDs/);
  });
  assert.equal(result.state, "completed");
  assert.equal(events.filter(({ type }) => type === "inference_start").length, 0);
});
