import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import type { AssistantMessage, ProviderResponse } from "@earendil-works/pi-ai";
import { parseConfig } from "../src/config.ts";
import type { PiSession } from "../src/pi/session.ts";
import { generateReferenceReply, rejectionDelay } from "../src/run-reference.ts";
import { startRun } from "../src/run.ts";

const price = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: price };
const error: AssistantMessage = { provider: "openai", model: "fixture", api: "openai-responses", role: "assistant",
  stopReason: "error", content: [], usage, errorMessage: "rate limit", timestamp: 0 };
const answer: AssistantMessage = { ...error, stopReason: "stop", errorMessage: undefined, responseId: "fixture-response",
  content: [{ type: "text", text: "print(1)" }], usage: { ...usage, input: 10, output: 5, totalTokens: 15,
    cost: { ...price, total: 0.001 } } };
const response = (status: number, headers: Record<string, string> = {}): ProviderResponse => ({ status, headers });

test("only identified pre-generation HTTP rejections can retry; terminal and ambiguous errors cannot", () => {
  assert.equal(rejectionDelay(error, [response(429, { "retry-after-ms": "0" })], 0), 0);
  assert.equal(rejectionDelay(error, [response(503)], 1), 1000);
  assert.equal(rejectionDelay(error, [response(429, { "retry-after": "60" })], 0), undefined);
  assert.equal(rejectionDelay(error, [response(429, { "x-should-retry": "false" })], 0), undefined);
  assert.equal(rejectionDelay({ ...error, errorMessage: "insufficient_quota" }, [response(429)], 0), undefined);
  assert.equal(rejectionDelay({ ...error, responseId: "accepted" }, [response(503)], 0), undefined);
  assert.equal(rejectionDelay({ ...error, usage: answer.usage }, [response(503)], 0), undefined);
  assert.equal(rejectionDelay(error, [response(200), response(503)], 0), undefined);
  assert.equal(rejectionDelay(error, [], 0), undefined);
});

async function fixture(t: TestContext, replies: { message: AssistantMessage; status: number }[]) {
  const output = await mkdtemp(join(tmpdir(), "chungus-reference-retry-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  let requests = 0;
  const host = {
    model: { id: "fixture", provider: "openai", api: "openai-responses", cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
    thinkingLevel: "medium",
    stream: (...args: Parameters<PiSession["stream"]>) => {
      const reply = replies[requests++];
      assert.ok(reply, "must not dispatch beyond supplied fixtures");
      assert.equal(args[2]?.maxRetries, 0);
      return { async result() {
        await args[2]?.onResponse?.(response(reply.status, { "retry-after-ms": "0" }), args[0]);
        return reply.message;
      } };
    },
  } as unknown as PiSession;
  const config = parseConfig({ output, maxCalls: 10, maxCostUsd: 0.01, maxTokens: 100, publicSamplePolicy: "strict" });
  const handle = await startRun("single", config, {}, context => generateReferenceReply(host, config, context,
    { role: "single", messages: [{ role: "user", content: "Print one." }], temperature: 0 }, context.signal));
  const result = await handle.result;
  const events = (await readFile(join(handle.directory, "events.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  return { result, events, requests, handle };
}

test("each retry has its own settled dispatch, receipt, and request/reply trace", async t => {
  const { result, events, requests, handle } = await fixture(t, [{ message: error, status: 429 }, { message: answer, status: 200 }]);
  assert.equal(result.state, "completed");
  assert.equal(requests, 2);
  const starts = events.filter(event => event.type === "inference_start");
  const ends = events.filter(event => event.type === "inference_end");
  assert.equal(starts.length, 2);
  assert.equal(ends.length, 2);
  assert.notEqual(ends[0].id, ends[1].id);
  assert.equal(ends[0].transportAttempt, 1);
  assert.equal(ends[0].requestRejected, true);
  assert.equal(ends[0].usage.estimatedUsd, 0);
  assert.equal(ends[0].usage.billedUsd, null);
  assert.equal(ends[1].transportAttempt, 2);
  assert.equal(ends[0].requestSha256, ends[1].requestSha256);
  assert.ok(events.some(event => event.type === "provider_retry" && event.httpStatus === 429));
  const artifacts = join(handle.directory, "attempts", "initial", "artifacts", "ledger");
  assert.equal(await readFile(join(artifacts, ends[1].replySha256), "utf8"), "print(1)");
  const request = JSON.parse(await readFile(join(artifacts, ends[1].requestSha256), "utf8"));
  assert.deepEqual(request.messages, [{ role: "user", content: "Print one." }]);
});

test("persistent rejections stop after three dispatches and ambiguous stream failures remain infrastructure errors", async t => {
  const persistent = await fixture(t, Array.from({ length: 3 }, () => ({ message: error, status: 503 })));
  assert.equal(persistent.requests, 3);
  assert.equal(persistent.result.state, "infra_error");
  const ambiguous = await fixture(t, [{ message: { ...error, responseId: "accepted" }, status: 200 }]);
  assert.equal(ambiguous.requests, 1);
  assert.equal(ambiguous.result.state, "infra_error");
  const totals = JSON.parse(await readFile(join(ambiguous.handle.directory, "usage.json"), "utf8"));
  assert.equal(totals.totalCostUsd, null);
});
