import assert from "node:assert/strict";
import test from "node:test";
import { chooseBestOfN } from "../src/run-best-of-n.ts";
import type { ReferenceRequest } from "../src/reference/types.ts";

test("best-of-N generates identical independent one-shot prompts and selects only on public examples", async () => {
  const calls: ReferenceRequest[] = [];
  const reports: number[] = [];
  const publicSamples = [{ testtype: "stdin", input: "1\n", output: "1\n" }, { testtype: "stdin", input: "2\n", output: "2\n" }];
  const replies = ["print(1)", "print(input())", "print(int(input()))", "print(0)"];
  const results = [1, 2, 2, 0];
  let verifications = 0;
  const best = await chooseBestOfN("Echo an integer.", publicSamples, 4, {
    async generate(request) {
      calls.push(request);
      return { text: "\x60\x60\x60python\n" + replies[calls.length - 1] + "\n\x60\x60\x60", finishReason: "stop" };
    },
    async verify(code, samples) {
      assert.equal(code, replies[verifications]);
      assert.deepEqual(samples, publicSamples);
      return { ran: true, passed: results[verifications++]!, total: 2, fail: null };
    },
  }, new AbortController().signal, async (_sample, _code, _choice, winner) => { reports.push(winner!.sample); });
  assert.equal(calls.length, 4);
  assert.ok(calls.every(call => JSON.stringify(call) === JSON.stringify(calls[0])));
  assert.deepEqual(reports, [1, 2, 2, 2]);
  assert.deepEqual(best, { code: "print(input())", sample: 2, passed: 2, total: 2 });
});

test("best-of-N fails closed if the public verifier cannot establish comparable results", async () => {
  await assert.rejects(chooseBestOfN("Echo.", [{ testtype: "stdin", input: "1", output: "1" }], 2, {
    async generate() { return { text: "\x60\x60\x60python\nprint(input())\n\x60\x60\x60" }; },
    async verify() { return { ran: false }; },
  }, new AbortController().signal, async () => {}), /comparable public verifier/);
});
