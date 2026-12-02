import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

import { runReference } from "../src/reference/index.ts";
import type { PublicSample, ReferenceCheckpoint, ReferenceReason, ReferenceReply, SampleResult } from "../src/reference/index.ts";
import { extractPython, extractSubmission, parseBullets, parseSections, sampleFeedback } from "../src/reference/parse.ts";

// Fixture produced by reference/upstream-oracle.py from the upstream Python source
// pinned in reference/manifest.json, with scripted model replies. Never edit by hand.
interface OracleRequest { role: string; model: string; temperature: number; messages: { role: string; content: string }[] }
interface OracleVerification { candidate: string; cases: PublicSample[]; result: SampleResult; feedback: string }
interface OracleCase {
  id: string;
  mode: "single" | "gvs5h-v2";
  model: string;
  maxRounds: number;
  strictFormat: "auto" | "0" | "1";
  task: { questionContent: string; starterCode: string; publicSamples: PublicSample[] };
  replies: (ReferenceReply & { role: string })[];
  expected: {
    requests: OracleRequest[];
    ledger: Record<string, string>;
    raw: string;
    submission: string;
    finishReason: string | null;
    truncatedCalls: number;
    nCalls: number;
    benchmarkStatus: string;
    transitions: { symbol: string; after: Record<string, string> }[];
    verifications: OracleVerification[];
    logs: string[];
  };
}
interface Oracle {
  sourceCommit: string;
  sourceSha256: Record<string, string>;
  defaults: Record<string, unknown>;
  cases: OracleCase[];
}

const readJson = (path: string): unknown => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const manifest = readJson("../reference/manifest.json") as { gvs5h: { commit: string; sha256: Record<string, string> } };
const oracle = readJson("../reference/fixtures/upstream-oracle.json") as Oracle;

const transitionPhases = new Map([
  ["_primary_plan", "primary_plan"],
  ["_ideation_worker", "ideation"],
  ["_save_tasks", "primary_manage"],
  ["_worker", "worker"],
  ["_run_samples", "verify"],
  ["_summarize_cutoff", "cutoff_summary"],
]);

test("the oracle fixture was generated from the upstream commit pinned in the manifest", () => {
  assert.match(manifest.gvs5h.commit, /^[0-9a-f]{40}$/);
  assert.equal(oracle.sourceCommit, manifest.gvs5h.commit);
  assert.deepEqual(oracle.sourceSha256, manifest.gvs5h.sha256);
});

test("the protocol limits are data and equal the upstream defaults", () => {
  const protocol = readJson("../src/reference/gvs5h-v2.json") as Record<string, unknown>;
  assert.equal(protocol.maxRounds, oracle.defaults.MAX_ITERS);
  assert.equal(protocol.maxTasks, oracle.defaults.MAX_TASKS);
  assert.equal(protocol.maxPlanChars, oracle.defaults.MAX_PLAN_CHARS);
  assert.equal(protocol.maxNotesChars, 2 * Number(oracle.defaults.MAX_PLAN_CHARS));
  assert.deepEqual(protocol.strictFormat, { default: oracle.defaults.STRICT_FORMAT, modelSubstrings: ["muse", "glimmer"] });
});

test("an unset round budget runs the protocol's number of worker rounds", async () => {
  const protocol = readJson("../src/reference/gvs5h-v2.json") as { maxRounds: number };
  let assignment = 0;
  const roles: string[] = [];
  const result = await runReference({ mode: "gvs5h-v2", problem: "Print one." }, {
    async generate(request) {
      roles.push(request.role);
      if (request.role !== "primary_manage") return { text: "### CODE\n```python\nprint(1)\n```" };
      assignment += 1;
      return { text: "### STATUS\ncontinue\n### NEXT\nTask " + assignment };
    },
    async verify() {
      assert.fail("no public samples were supplied");
    },
  });
  assert.equal(result.rounds, protocol.maxRounds);
  assert.equal(result.reason, "round_limit");
  assert.equal(roles.filter((role) => role.startsWith("worker:")).length, protocol.maxRounds);
  assert.equal(roles.at(-1), "finalize");
});

for (const fixture of oracle.cases) {
  test("upstream GVS5H parity / " + fixture.id, async () => {
    const { expected, mode, model, maxRounds, strictFormat, task } = fixture;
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
        const samples = { ran: true as const, passed: result.passed, total: result.total, fail: result.fail };
        assert.equal(sampleFeedback(samples), verification.feedback);
        return samples;
      },
      checkpoint(checkpoint) {
        checkpoints.push(checkpoint);
      },
    });
    assert.equal(replies.next().done, true, "unused replies");
    assert.equal(requests.next().done, true, "missing requests");
    assert.equal(verifications.next().done, true, "missing verifications");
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

test("uses the upstream section, bullet, worker-code and grader extraction rules", () => {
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
