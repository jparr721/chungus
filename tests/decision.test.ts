import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import type { AssistantMessage, ClassifierContext, ClassifierResult, Context, ModelsClassifierOptions, ModelsSimpleStreamOptions, Usage } from "@earendil-works/pi-ai";
import { classify as classifyTypeSafe } from "@earendil-works/pi-ai/api/typesafe-system-one";
import { TYPESAFE_CLASSIFIER_MODELS } from "@earendil-works/pi-ai/providers/typesafe.models";
import type { DecisionPolicy } from "../src/config.ts";
import { parseConfig } from "../src/config.ts";
import { chooseEffort, createDecisionRanker, describePiReply, describeUsage, prefers } from "../src/decision.ts";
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
  const receipt = events.find(({ type }) => type === "inference_end")?.usage as ReturnType<typeof describeUsage>;
  assert.deepEqual(receipt, describeUsage(unpriced));
  assert.equal(receipt.priceSource, "catalog lists no price");
  assert.equal(receipt.estimatedUsd, null);
  assert.equal(receipt.inputTokens, 10, "its tokens are still reported");
});

test("every usage receipt names its price source and an unpriced model is never free", () => {
  const free = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const tokens: Usage = { input: 1_000_000, output: 2_000, cacheRead: 0, cacheWrite: 0, totalTokens: 1_002_000,
    cost: { ...free, total: 0 } };
  for (const catalog of [free, undefined]) {
    const receipt = describeUsage(tokens, catalog);
    assert.equal(receipt.priceSource, "catalog lists no price");
    assert.equal(receipt.estimatedUsd, null);
    assert.equal(receipt.billedUsd, null);
    assert.equal(receipt.inputTokens, 1_000_000);
    assert.equal(receipt.outputTokens, 2_000);
  }
  // Wherever the catalog has a real price, the receipt is exactly Pi's catalog estimate, as before.
  const catalog = { input: 2, output: 10, cacheRead: 0, cacheWrite: 0 };
  const priced = { ...tokens, cost: { input: 2, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 2.02 } };
  assert.deepEqual([describeUsage(priced, catalog).priceSource, describeUsage(priced, catalog).estimatedUsd], ["catalog", 2.02]);
  const tiered = { ...free, tiers: [{ ...free, input: 3, inputTokensAbove: 200_000 }] };
  assert.equal(describeUsage(priced, tiered).priceSource, "catalog", "a tier price is a real catalog price");
  assert.deepEqual([describePiReply({ ...chatResult("ok"), usage: priced }, catalog).usage],
    [{ ...describeUsage(priced, catalog) }]);

  // A price given in settings replaces the catalog's rates.
  const settings = { input: 0.04, output: 0.5, cacheRead: 0, cacheWrite: 0 };
  for (const base of [free, catalog, undefined]) {
    const receipt = describeUsage(tokens, base, settings);
    assert.equal(receipt.priceSource, "settings");
    assert.ok(Math.abs(receipt.estimatedUsd! - (0.04 + 0.001)) < 1e-12, String(receipt.estimatedUsd));
  }
  assert.equal(describeUsage(undefined, catalog, settings).estimatedUsd, null, "no measured tokens, no cost");
  assert.equal(describeUsage(undefined, catalog, settings).priceSource, "settings");

  // A provider's bill is a measurement, not a price.
  const billed = { ...tokens, cost: { ...tokens.cost, total: 0.3, totalFromProvider: true } };
  assert.deepEqual([describeUsage(billed, free, settings).priceSource, describeUsage(billed, free, settings).billedUsd,
    describeUsage(billed, free, settings).estimatedUsd], ["provider", 0.3, null]);
});

test("a decision-model price given in settings prices its receipts and lets a cost budget run", async t => {
  const unpriced = { ...usage, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const price = { input: 1000, output: 2000, cacheRead: 0, cacheWrite: 0 };
  const expected = (10 * 1000 + 2 * 2000) / 1e6;
  const adapter = host(() => ({ ...nativeResult(), usage: unpriced }),
    () => ({ ...chatResult('[{"id":"a","score":0.3},{"id":"b","score":0.8}]'), usage: unpriced }));
  const { result, events } = await fixture(t, async run => {
    assert.deepEqual(await createDecisionRanker(adapter, run, { ...nativePolicy, price })!("next_action", query, candidates, signal),
      { a: 0.2, b: 0.9 });
    assert.deepEqual(await createDecisionRanker(adapter, run, { ...chatPolicy, price })!("next_action", query, candidates, signal),
      { a: 0.3, b: 0.8 });
  }, 12, 1);
  assert.equal(result.state, "completed", JSON.stringify(result.summary));
  const receipts = events.filter(({ type }) => type === "inference_end").map(({ usage }) => usage as ReturnType<typeof describeUsage>);
  assert.equal(receipts.length, 2);
  for (const receipt of receipts) {
    assert.equal(receipt.priceSource, "settings");
    assert.ok(Math.abs(receipt.estimatedUsd! - expected) < 1e-15, String(receipt.estimatedUsd));
  }
});

test("decision settings accept a complete price and never fill in a missing rate", () => {
  const model = { provider: "fixture", id: "native" };
  const price = { input: 0.04, output: 0, cacheRead: 0, cacheWrite: 0 };
  assert.deepEqual(parseConfig({ research: { decision: { mode: "native-classifier", model, price } } }).research?.decision.price, price);
  assert.deepEqual(parseConfig({ research: { decision: { mode: "chat-json", model, price } } }).research?.decision.price, price);
  assert.equal(parseConfig({ research: { decision: { mode: "native-classifier", model } } }).research?.decision.price, undefined);
  for (const bad of [
    { mode: "native-classifier", model, price: { input: 0.04, output: 0 } },
    { mode: "native-classifier", model, price: { ...price, input: -1 } },
    { mode: "native-classifier", model, price: { ...price, output: "free" } },
    { mode: "native-classifier", model, price: { ...price, tiers: [] } },
    { mode: "native-classifier", model, price: 0.04 },
    { mode: "heuristic", price },
  ]) assert.throws(() => parseConfig({ research: { decision: bad } }), /decision/, JSON.stringify(bad));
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

// The estimate for initial packing comes from the model catalog.
function windowedHost(contextWindow: number, seen: string[][]): PiSession {
  const adapter = host((context) => {
    const ids = (context.state.candidates as { id: string }[]).map(({ id }) => id);
    seen.push(ids);
    return nativeResult(Object.fromEntries(ids.map((_, i) => [`item_${i}`, { type: "bool" as const, probability: 0.75 }])));
  });
  const registry = adapter.registry!;
  const findOfType = registry.findOfType.bind(registry);
  return { ...adapter, registry: { ...registry,
    findOfType: (type: string, provider: string, id: string) => {
      const model = findOfType(type as "classifier", provider, id);
      return model && { ...model, contextWindow };
    } } } as unknown as PiSession;
}

test("a decision larger than one request is split across requests that each fit the classifier window", async (t) => {
  const many = Array.from({ length: 80 }, (_, i) => ({ id: `c${i}`, text: `observation ${i} `.repeat(40) }));
  const seen: string[][] = [];
  const { result, events } = await fixture(t, async (run) => {
    const rank = createDecisionRanker(windowedHost(8000, seen), run, { ...nativePolicy, maxCalls: undefined })!;
    const scores = await rank("context_relevance", query, many, signal);
    assert.deepEqual(Object.keys(scores), many.map(({ id }) => id), "every candidate is scored by the model");
    assert.ok(Object.values(scores).every((value) => value === 0.75));
  }, 1000);
  assert.equal(result.state, "completed");
  assert.ok(seen.length > 1, "the decision needed more than one request");
  assert.deepEqual(seen.flat(), many.map(({ id }) => id), "each candidate is asked about exactly once, in order");
  assert.deepEqual(events.filter(({ type }) => type === "decision").map(({ reason }) => reason), ["model"]);
});

test("decisions have no call cap unless one is configured", async (t) => {
  const seen: string[][] = [];
  const { result, events } = await fixture(t, async (run) => {
    const rank = createDecisionRanker(windowedHost(64_000, seen), run, parseConfig({ research: {
      decision: { mode: "native-classifier", model: { provider: "fixture", id: "native" } } } }).research!.decision)!;
    for (let i = 0; i < 40; i++) await rank("next_action", `query ${i}`, candidates, signal);
  }, 1000);
  assert.equal(result.state, "completed");
  assert.equal(seen.length, 40);
  assert.ok(events.filter(({ type }) => type === "decision").every(({ reason }) => reason === "model"));
});

test("a native classifier gets to score even a singleton beyond the local token estimate", async (t) => {
  const seen: string[][] = [];
  const { result, events } = await fixture(t, async (run) => {
    const rank = createDecisionRanker(windowedHost(1000, seen), run, { ...nativePolicy, maxCalls: undefined })!;
    assert.deepEqual(await rank("file_relevance", query, [...candidates, { id: "huge", text: "x".repeat(20_000) }], signal),
      { a: 0.75, b: 0.75, huge: 0.75 });
  }, 1000);
  assert.equal(result.state, "completed");
  assert.deepEqual(seen, [["a", "b"], ["huge"]]);
  assert.deepEqual(events.filter(({ type }) => type === "decision").map(({ reason }) => reason), ["model"]);
});

const providerOverflow = { ...nativeResult({}), usage: undefined, stopReason: "error" as const,
  errorMessage: 'System One API error (400): {"detail":{"error_type":"max_tokens_exceeded"}}' };

test("extra decision request headers are sent only when the decision settings give them", async t => {
  const native: unknown[] = [], chat: unknown[] = [];
  const adapter = host((_context, options) => { native.push(options?.headers); return nativeResult(); },
    (_context, options) => { chat.push(options?.headers); return chatResult('[{"id":"a","score":0.3},{"id":"b","score":0.8}]'); });
  const headers = { "X-Fixture-Route": "decisions" };
  const { result } = await fixture(t, async run => {
    for (const policy of [nativePolicy, { ...nativePolicy, headers }, chatPolicy, { ...chatPolicy, headers }])
      await createDecisionRanker(adapter, run, policy)!("next_action", query, candidates, signal);
  });
  assert.equal(result.state, "completed", JSON.stringify(result.summary));
  assert.deepEqual(native, [undefined, headers]);
  assert.deepEqual(chat, [undefined, headers]);
});

test("an indivisible rejected request gets one more attempt only with overflow-retry headers from the settings", async t => {
  const single = candidates.slice(0, 1);
  const seen: unknown[] = [];
  const adapter = host((_context, options) => {
    seen.push(options?.headers);
    return options?.headers?.["X-Fixture-Long-Context"] === "yes"
      ? nativeResult({ item_0: { type: "bool", probability: 0.8 } }) : providerOverflow;
  });
  const plain = await fixture(t, async run => {
    await createDecisionRanker(adapter, run, { ...nativePolicy, maxCalls: undefined })!("file_relevance", query, single, signal);
  });
  assert.equal(plain.result.state, "infra_error");
  assert.deepEqual(seen, [undefined], "no retry without configured headers, whatever the provider");

  seen.length = 0;
  const route = { "X-Fixture-Route": "decisions" }, longContext = { "X-Fixture-Long-Context": "yes" };
  const configured = await fixture(t, async run => {
    const rank = createDecisionRanker(adapter, run, { ...nativePolicy, maxCalls: undefined, headers: route,
      overflowRetryHeaders: longContext })!;
    assert.deepEqual(await rank("file_relevance", query, single, signal), { a: 0.8 });
  });
  assert.equal(configured.result.state, "completed", JSON.stringify(configured.result.summary));
  assert.deepEqual(seen, [route, { ...route, ...longContext }]);
});

test("settings reproduce the earlier extended-context retry through Pi's TypeSafe adapter", async t => {
  const model = TYPESAFE_CLASSIFIER_MODELS["jev-latest"];
  const headers: (string | null)[] = [];
  let rejectExtended = false;
  const adapter = host();
  const registry = adapter.registry!;
  t.mock.method(registry, "findOfType", () => model);
  t.mock.method(registry, "classify", (_model: unknown, context: ClassifierContext, options?: ModelsClassifierOptions) => classifyTypeSafe(model, context, { ...options,
    apiKey: "offline-test", fetch: async (url, init) => {
      const request = new Request(url, init);
      const extended = request.headers.get("TypeSafe-Danger-Zone-Long-Context");
      headers.push(extended);
      const body = await request.json() as { state: { candidates: typeof candidates } };
      assert.deepEqual(body.state.candidates, candidates.slice(0, 1));
      if (!extended || rejectExtended) return Response.json({ detail: { error_type: "max_tokens_exceeded" } }, { status: 400 });
      return Response.json({ answers: { item_0: { type: "noul", noul: 0.8 } } });
    } }));
  const policy = parseConfig({ research: { decision: { mode: "native-classifier", model: { provider: model.provider, id: model.id },
    overflowRetryHeaders: { "TypeSafe-Danger-Zone-Long-Context": "true" } } } }).research!.decision;
  const { result } = await fixture(t, async run => {
    const rank = createDecisionRanker(adapter, run, policy)!;
    assert.deepEqual(await rank("file_relevance", query, candidates.slice(0, 1), signal), { a: 0.8 });
    rejectExtended = true;
    await assert.rejects(rank("file_relevance", "another task", candidates.slice(0, 1), signal), /max_tokens_exceeded/);
  });
  assert.equal(result.state, "completed", JSON.stringify(result.summary));
  assert.deepEqual(headers, [null, "true", null, "true"]);
});

test("decision settings validate extra request headers", () => {
  const model = { provider: "fixture", id: "native" };
  const decision = { mode: "native-classifier", model, headers: { "X-Route": "a" }, overflowRetryHeaders: { "X-Long": "true" } };
  assert.deepEqual(parseConfig({ research: { decision } }).research?.decision,
    { mode: "native-classifier", model, threshold: 0.5, headers: { "X-Route": "a" }, overflowRetryHeaders: { "X-Long": "true" } });
  assert.equal(parseConfig({ research: { decision: { mode: "native-classifier", model } } }).research?.decision.headers, undefined);
  for (const bad of [
    { ...decision, headers: { "bad header": "x" } },
    { ...decision, headers: { "X-Route": "a\r\nInjected: 1" } },
    { ...decision, headers: { "X-Route": 1 } },
    { ...decision, headers: ["X-Route"] },
    { ...decision, overflowRetryHeaders: { "": "x" } },
    { mode: "chat-json", model, overflowRetryHeaders: { "X-Long": "true" } },
    { mode: "heuristic", headers: { "X-Route": "a" } },
  ]) assert.throws(() => parseConfig({ research: { decision: bad } }), /decision/, JSON.stringify(bad));
});

test("a caller's explicit request budget applies to provider-driven splits", async t => {
  const { result, events } = await fixture(t, async run => {
    const rank = createDecisionRanker(host(() => providerOverflow), run, { ...nativePolicy, maxCalls: 1 })!;
    assert.deepEqual(await rank("context_relevance", query, candidates, signal), {});
  });
  assert.equal(result.state, "completed", JSON.stringify(result.summary));
  assert.equal(events.filter(e => e.type === "inference_start").length, 1);
  assert.equal(events.find(e => e.type === "decision")?.reason, "call_limit");
});

test("provider token overflow splits only rejected groups and caches the complete scores", async t => {
  const many = ["a", "b", "c", "d", "e"].map((id, i) => ({ id, text: String(i / 10) }));
  const seen: string[][] = [];
  const adapter = host(context => {
    const group = context.state.candidates as typeof many;
    seen.push(group.map(c => c.id));
    if (group.length > 2) return providerOverflow;
    return nativeResult(Object.fromEntries(group.map((c, i) => [`item_${i}`, { type: "bool", probability: Number(c.text) }])));
  });
  let requests = 0;
  const { result, events } = await fixture(t, async run => {
    const rank = createDecisionRanker(adapter, run, { ...nativePolicy, maxCalls: undefined })!;
    for (let i = 0; i < 2; i++)
      assert.deepEqual(await rank("file_relevance", query, many, signal, undefined, { onRequest() { requests++; } }),
        { a: 0, b: 0.1, c: 0.2, d: 0.3, e: 0.4 });
  });
  assert.equal(result.state, "completed", JSON.stringify(result.summary));
  assert.deepEqual(seen, [["a", "b", "c", "d", "e"], ["a", "b", "c"], ["a", "b"], ["c"], ["d", "e"]]);
  assert.equal(requests, seen.length);
  assert.equal(events.filter(e => e.type === "inference_end").length, seen.length);
  assert.equal(events.find(e => e.reason === "model")?.requests, seen.length);
});

test("a failed decision request is an infrastructure error, never a silent heuristic fallback", async (t) => {
  // Pi's classifier returns provider failures (401, exhausted credit, 429, network) as stopReason "error".
  const failing = host(() => ({ ...nativeResult({}), usage: undefined, stopReason: "error" as const,
    errorMessage: "System One API error (401): invalid API key" }));
  const { result, events } = await fixture(t, async (run) => {
    const rank = createDecisionRanker(failing, run, nativePolicy)!;
    await rank("context_relevance", query, candidates, signal);
  });
  assert.equal(result.state, "infra_error");
  assert.match(String((result.summary as { reason?: unknown }).reason ?? ""), /Decision model request failed: System One API error \(401\)/);
  assert.equal(events.filter(({ type }) => type === "decision").length, 0);
});

test("an answered but malformed classifier reply is a recorded fallback", async (t) => {
  // The provider answered and billed (usage present) but Pi rejected the answers.
  const malformed = host(() => ({ ...nativeResult({}), stopReason: "error" as const,
    errorMessage: "System One API did not return an answer for item_1" }));
  const { result, events } = await fixture(t, async (run) => {
    const rank = createDecisionRanker(malformed, run, nativePolicy)!;
    assert.deepEqual(await rank("context_relevance", query, candidates, signal), {});
  });
  assert.equal(result.state, "completed");
  assert.deepEqual(events.filter(({ type }) => type === "decision").map(({ reason }) => reason), ["invalid_response"]);
});

test("a transient decision failure is retried like standalone Pi, and a persistent one stops the trial", async (t) => {
  const quick = { maxRetries: 3, baseDelayMs: 1, maxAgentDelayMs: 5 };
  const throttled = { ...nativeResult({}), usage: undefined, stopReason: "error" as const, errorMessage: "System One API error (429): rate limit exceeded" };
  let calls = 0;
  const flaky = host(() => ++calls === 1 ? throttled : nativeResult());
  const { result, events } = await fixture(t, async (run) => {
    const rank = createDecisionRanker(flaky, run, nativePolicy, quick)!;
    assert.deepEqual(await rank("context_relevance", query, candidates, signal), { a: 0.2, b: 0.9 });
  });
  assert.equal(result.state, "completed");
  assert.equal(calls, 2);
  assert.deepEqual(events.filter(({ type }) => type === "provider_retry").map(({ attempt }) => attempt), [1]);
  assert.deepEqual(events.filter(({ type }) => type === "decision").map(({ reason }) => reason), ["model"]);

  let persistent = 0;
  const down = host(() => { persistent++; return throttled; });
  const stopped = await fixture(t, async (run) => {
    await createDecisionRanker(down, run, nativePolicy, quick)!("context_relevance", query, candidates, signal);
  });
  assert.equal(stopped.result.state, "infra_error");
  assert.equal(persistent, 4, "one request and three retries");
});

test("a decision prefers one option only at or above the threshold and strictly above the other", () => {
  assert.equal(prefers({ stop: 0.7, continue: 0.2 }, "stop", "continue", 0.6), true);
  assert.equal(prefers({ stop: 0.6, continue: 0.2 }, "stop", "continue", 0.6), true, "the threshold itself is enough");
  assert.equal(prefers({ stop: 0.5, continue: 0.2 }, "stop", "continue", 0.6), false);
  assert.equal(prefers({ stop: 0.7, continue: 0.7 }, "stop", "continue", 0.6), false, "a tie is not a preference");
  assert.equal(prefers({ continue: 0.2 }, "stop", "continue", 0.6), false, "a missing score is never preferred");
  assert.equal(prefers({ stop: 0.7 }, "stop", "continue", 0.6), true, "a missing alternative never wins");
});

test("adaptive effort picks a level only when the decision model is clearly confident", async () => {
  const levels = ["low", "medium", "high"] as const;
  const asked: unknown[] = [];
  const ranker = (scores: Record<string, number>) => (async (purpose: string, query: string, candidates: readonly { id: string; text: string }[]) => {
    asked.push({ purpose, query, candidates }); return scores; }) as never;
  assert.equal(await chooseEffort(ranker({ low: 0.1, medium: 0.8, high: 0.3 }), levels, "task", 0.6, signal), "medium");
  assert.deepEqual(asked[0], { purpose: "reasoning_effort", query: "task", candidates: levels.map(id => ({ id, text: `${id} reasoning effort` })) });
  assert.equal(await chooseEffort(ranker({ low: 0.1, medium: 0.5, high: 0.3 }), levels, "task", 0.6, signal), undefined, "below the threshold");
  assert.equal(await chooseEffort(ranker({ low: 0.8, medium: 0.8, high: 0.3 }), levels, "task", 0.6, signal), undefined, "a tie at the top");
  assert.equal(await chooseEffort(ranker({ low: 0, medium: 0, high: 0 }), levels, "task", 0, signal), undefined, "a zero score is never confident");
  assert.equal(await chooseEffort(ranker({ high: 0.9 }), ["high"], "task", 0.6, signal), "high", "a single eligible level");
  assert.equal(await chooseEffort(ranker({}), levels, "task", 0.6, signal), undefined, "no scores");
});
