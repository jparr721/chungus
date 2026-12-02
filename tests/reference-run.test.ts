import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { parseConfig } from "../src/config.ts";
import type { PiSession } from "../src/pi/session.ts";
import { startReference } from "../src/run-reference.ts";

const price = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: price };
const reply = (text: string, stopReason: "stop" | "length" = "stop"): AssistantMessage => ({ provider: "offline", model: "fixture",
  api: "openai-completions", role: "assistant", stopReason, content: text ? [{ type: "text", text }] : [], usage, timestamp: 0 });

async function run(t: TestContext, mode: "single" | "gvs5h-v2", replies: AssistantMessage[]) {
  const output = await mkdtemp(join(tmpdir(), "chungus-reference-run-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  const taskFile = join(output, "task.txt");
  await writeFile(taskFile, "Print the integer one.");
  const pi = {
    model: { id: "fixture", provider: "offline", api: "openai-completions", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
    thinkingLevel: "off",
    stream: () => ({ async result() {
      const next = replies.shift();
      assert.ok(next, "must not dispatch beyond the scripted replies");
      return next;
    } }),
  } as unknown as PiSession;
  const handle = await startReference(mode, parseConfig({ output }), { taskFile, live: true, pi });
  const result = await handle.result;
  assert.equal(replies.length, 0, "unused scripted replies");
  return result.summary as Record<string, unknown>;
}

const plan = reply("### PLAN\nPrint it.\n### TASKS\n- Write it");
const ideation = reply("### NOTES\nUse print.\n### NEXT\n- Write it");

test("a reference run reports the paper's per-problem status class", async (t) => {
  const solved = await run(t, "gvs5h-v2", [plan, ideation, reply("### STATUS\ncontinue\n### NEXT\nWrite it"),
    reply("### CODE\n```python\nprint(1)\n```\n### NOTES\nDone."), reply("### STATUS\ndone")]);
  assert.equal(solved.status, "not_graded");
  assert.equal(solved.statusClass, "ok");

  const truncated = await run(t, "gvs5h-v2", [plan, ideation, reply("### STATUS\ncontinue\n### NEXT\nWrite it"),
    reply("still thinking", "length"), reply("It was still thinking."), reply("### STATUS\ncontinue\n### NEXT\nWrite it"),
    reply("still thinking", "length")]);
  assert.equal(truncated.status, "no_candidate");
  assert.equal(truncated.reason, "repeat");
  assert.equal(truncated.statusClass, "truncated");

  const empty = await run(t, "single", [reply("I cannot answer that.")]);
  assert.equal(empty.status, "no_candidate");
  assert.equal(empty.statusClass, "empty_stop");
});
