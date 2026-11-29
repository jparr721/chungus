import assert from "node:assert/strict";
import test from "node:test";
import { contextArtifact, estimateRequestTokens } from "../src/context.ts";
import type { DecisionRanker } from "../src/decision.ts";
import { selectRoleHandoff } from "../src/system-control/handoff.ts";
import type { MapEntry } from "../src/system-control/map.ts";

const signal = new AbortController().signal;
const file = (path: string, purpose: string): MapEntry => ({ path, purpose, blob: "a".repeat(40), status: "described",
  behavior: [], assumptions: [], symbols: [], usedBy: [], dependsOn: [], criticality: { level: "low", why: "fixture" } });
const required = "Keep the assigned task and verified check status in full. ".repeat(100);
const revision = "b".repeat(64);
const finding = contextArtifact('{"finding":"Boundary \\u0022A\\u0022 was confirmed"}', 'Boundary "A" was confirmed',
  { role: "worker:1", taskId: "first", revision });
const earlier = contextArtifact("Historical observation", "Historical observation", { role: "worker:1", revision: "c".repeat(64) });
const settings = { maxTokens: 160, threshold: 0.6 };

test("joint ranking packs whole files and findings under the serialized optional budget", async () => {
  const rank: DecisionRanker = async (purpose, query, candidates, _signal, scope, observer) => {
    assert.equal(purpose, "handoff_relevance");
    assert.equal(query, "repair the boundary");
    assert.equal(scope, `worker:2:${revision}`);
    assert.ok(candidates.some(candidate => candidate.text.startsWith("File — a.ts")));
    assert.ok(candidates.some(candidate => candidate.text.includes('Boundary "A" was confirmed')));
    assert.ok(candidates.some(candidate => candidate.text.includes("earlier revision")));
    assert.ok(candidates.every(candidate => candidate.text.length < 512), "ranker gets compact previews");
    observer?.onRequest();
    return Object.fromEntries(candidates.map(candidate => [candidate.id, candidate.text.includes("oversized.ts") ? 0.99
      : candidate.text.includes("Boundary") ? 0.97 : candidate.text.includes("a.ts") ? 0.9 : 0.4]));
  };
  const input = { role: "worker:2", required, query: "repair the boundary", revision,
    evidence: [finding, finding, earlier] };
  const chosen = await selectRoleHandoff(input, [file("oversized.ts", "Long detail ".repeat(300)), file("a.ts", "Checks the boundary")],
    rank, settings, signal);
  assert.equal(chosen.text.slice(0, required.length), required);
  assert.deepEqual(chosen.offered, { files: 2, findings: 2 });
  assert.deepEqual(chosen.selectedFiles, ["a.ts"]);
  assert.deepEqual(chosen.selectedFindings, [finding.id]);
  assert.equal(chosen.estimatedOptionalTokens, estimateRequestTokens(chosen.text.slice(required.length)));
  assert.ok(chosen.estimatedOptionalTokens <= settings.maxTokens);
  assert.equal(chosen.requests, 1);
  const exact = await selectRoleHandoff(input, [file("oversized.ts", "Long detail ".repeat(300)), file("a.ts", "Checks the boundary")],
    rank, { ...settings, maxTokens: chosen.estimatedOptionalTokens }, signal);
  assert.equal(exact.text, chosen.text);
  const tighter = await selectRoleHandoff(input, [file("oversized.ts", "Long detail ".repeat(300)), file("a.ts", "Checks the boundary")],
    rank, { ...settings, maxTokens: chosen.estimatedOptionalTokens - 1 }, signal);
  assert.deepEqual(tighter.selectedFindings, [finding.id]);
  assert.deepEqual(tighter.selectedFiles, []);
});

test("a zero budget bypasses the ranker and missing scores fail closed", async () => {
  const input = { role: "planner", required, query: "plan", revision, evidence: [] };
  const entries = [file("a.ts", "Checks the boundary")];
  const empty = await selectRoleHandoff(input, entries, async () => assert.fail("ranker called with zero budget"),
    { ...settings, maxTokens: 0 }, signal);
  assert.equal(empty.text, required);
  assert.equal(empty.estimatedOptionalTokens, 0);
  assert.equal(empty.requests, 0);
  await assert.rejects(selectRoleHandoff(input, entries, async () => ({}), settings, signal), /missing.*score/i);
});
