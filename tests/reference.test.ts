import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { runReference } from "../src/reference/index.ts";
import type { ReferenceCheckpoint, ReferenceReason } from "../src/reference/index.ts";
import { extractSubmission, extractPython, parseBullets, parseSections, sampleFeedback } from "../src/reference/parse.ts";
import oracle from "./fixtures/reference/oracle.json" with { type: "json" };

const transitionPhases = new Map([
  ["_primary_plan", "primary_plan"],
  ["_ideation_worker", "ideation"],
  ["_save_tasks", "primary_manage"],
  ["_worker", "worker"],
  ["_run_samples", "verify"],
  ["_summarize_cutoff", "cutoff_summary"],
]);

for (const fixture of oracle.cases) {
  test("upstream Python oracle / " + fixture.id, async () => {
    const { expected, mode, model, maxRounds, strictFormat, task } = fixture;
    assert.ok(mode === "single" || mode === "gvs5h-v2");
    assert.ok(strictFormat === "auto" || strictFormat === "0" || strictFormat === "1");
    const checkpoints: ReferenceCheckpoint[] = [];
    const replies = fixture.replies.values();
    const requests = expected.requests.values();
    const verifications = expected.verifications.values();
    const result = await runReference({
      mode, model, maxRounds, strictFormat,
      questionContent: task.questionContent,
      starterCode: task.starterCode,
      publicSamples: task.publicSamples,
    }, {
      async generate(request) {
        const reply = replies.next().value;
        const expectedRequest = requests.next().value;
        assert.ok(reply, "unexpected generation");
        assert.ok(expectedRequest, "unexpected request");
        assert.deepEqual({ ...request, model }, expectedRequest);
        assert.equal(reply.role, request.role);
        return reply;
      },
      async verify(code, tests) {
        const verification = verifications.next().value;
        assert.ok(verification, "unexpected verification");
        assert.equal(code, verification.candidate);
        assert.deepEqual(tests, verification.cases);
        const { result } = verification;
        if (!result.ran) {
          assert.equal(verification.feedback, "");
          return { ran: false };
        }
        assert.ok("passed" in result);
        const samples = { ran: result.ran, passed: result.passed, total: result.total, fail: result.fail };
        assert.equal(sampleFeedback(samples), verification.feedback);
        return samples;
      },
      checkpoint(checkpoint) {
        checkpoints.push(checkpoint);
      },
    });
    assert.equal(replies.next().done, true);
    assert.equal(requests.next().done, true);
    assert.equal(verifications.next().done, true);
    assert.equal(result.raw, expected.raw);
    assert.equal(result.submission, expected.submission);
    assert.equal(result.candidate, "solution.py" in expected.ledger ? expected.ledger["solution.py"] : expected.submission);
    assert.deepEqual(result.ledger, expected.ledger);
    assert.equal(result.finishReason, expected.finishReason);
    assert.equal(result.truncatedCalls, expected.truncatedCalls);
    assert.equal(result.nCalls, expected.nCalls);
    assert.equal(result.statusClass, expected.benchmarkStatus);
    assert.equal(result.rounds, expected.requests.filter(({ role }) => role.startsWith("worker:")).length);
    assert.deepEqual(result.verification?.result ?? null, expected.verifications.at(-1)?.result ?? null);
    if (fixture.id === "stale-failure") {
      assert.equal(result.verification?.candidateRevision, result.candidateRevision);
    }
    if (fixture.id === "cutoff-finalizer") {
      assert.ok(result.verification && result.verification.candidateRevision < result.candidateRevision);
    }

    const reason: ReferenceReason =
      mode === "single" ? "single" :
      expected.requests.at(-1)?.role !== "finalize" ? "done" :
      expected.logs.some((line) => line.includes("reissued the same task")) ? "repeat" :
      result.rounds === maxRounds ? "round_limit" : "no_next_task";
    assert.equal(result.reason, reason);
    assert.equal(checkpoints[0]?.phase, "init");
    assert.equal(checkpoints.at(-1)?.phase, "complete");
    assert.deepEqual(checkpoints.at(-1)?.ledger, expected.ledger);
    if (mode === "single") {
      assert.deepEqual(checkpoints.map(({ phase }) => phase), ["init", "single", "complete"]);
      return;
    }
    const expectedSnapshots = expected.transitions.flatMap(({ symbol, after }) => {
      const phase = transitionPhases.get(symbol);
      return phase ? [{ phase, ledger: after }] : [];
    });
    const snapshots = checkpoints.slice(1, -1).map(({ phase, ledger }) => ({
      phase: phase.startsWith("worker:") || phase === "finalize" ? "worker" : phase,
      ledger: Object.fromEntries(Object.entries(ledger).map(([name, bytes]) => [
        name, createHash("sha256").update(bytes).digest("hex"),
      ])),
    }));
    assert.deepEqual(snapshots, expectedSnapshots);
  });
}

test("uses the upstream section, bullet, worker-code, and grader extraction rules", () => {
  assert.deepEqual(
    [...parseSections("<think>discard\n### CODE\n</think>\n**Notes**:\u0085one\nNOTES:\n two ")],
    [["NOTES", "two"]],
  );
  assert.deepEqual(parseBullets("  - first \n². ignored\n２) accepted\n* last\u001c3. next"), [
    "first", "accepted", "last", "next",
  ]);
  const response = "<think>```\nignored\n```</think>\n```python\nfirst\n```\n```Python\n last \n```";
  assert.equal(extractPython(response), "first");
  assert.equal(extractSubmission(response), " last ");
});

test("cancellation raised during generation prevents any later reference effects", async () => {
  const controller = new AbortController();
  const calls: string[] = [];
  await assert.rejects(runReference({ mode: "gvs5h-v2", problem: "test", signal: controller.signal }, {
    async generate(request) {
      calls.push(request.role);
      controller.abort();
      return { text: "" };
    },
    async verify() {
      assert.fail("verify ran after cancellation");
    },
  }), { name: "AbortError" });
  assert.deepEqual(calls, ["primary_plan"]);
});
