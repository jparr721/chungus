import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { protocol } from "../src/reference/protocol.ts";

const code = async () => (await Promise.all(["prompts.ts", "index.ts", "parse.ts"].map((name) =>
  readFile(new URL(`../src/reference/${name}`, import.meta.url), "utf8")))).join("\n");

test("every paper prompt, task string and feedback text lives in the protocol file", async () => {
  const source = await code();
  for (const text of [protocol.prompts.solver, protocol.prompts.plan, protocol.prompts.ideation, protocol.prompts.manage,
    protocol.prompts.worker, protocol.prompts.cutoff, protocol.tasks.implement, protocol.tasks.repair, protocol.tasks.finalize,
    protocol.summaries.worker, protocol.summaries.cutoff, protocol.feedback.passed, protocol.feedback.failed]) {
    assert.ok(!source.includes(text.slice(0, 40)), `still in code: ${text.slice(0, 40)}`);
  }
  assert.doesNotMatch(source, /,\s*0\.[234]\)|temperature:\s*0\./, "a temperature literal is still in code");
});

test("the paper's per-role temperatures and limits", () => {
  assert.deepEqual(Object.fromEntries(Object.entries(protocol.roles).map(([role, { temperature }]) => [role, temperature])),
    { single: 0.2, primary_plan: 0.3, ideation: 0.4, primary_manage: 0.2, worker: 0.2, finalize: 0.2, cutoff_summary: 0.2 });
  assert.deepEqual(Object.entries(protocol.roles).flatMap(([role, { writes }]) => writes ? [role] : []), ["single", "worker", "finalize"]);
  assert.deepEqual(protocol.feedback.crop, { input: 600, expected: 400, got: 400 });
});
