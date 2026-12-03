import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { featureFixture, say, write } from "./features-harness.ts";
import type { Event } from "./features-harness.ts";

const fixture = await featureFixture();
const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** Each role session's model request receipts, in order. Role sessions here run one after another. */
function sessions(events: readonly Event[]): { role: string; receipts: Event[] }[] {
  const grouped: { role: string; receipts: Event[] }[] = [];
  for (const event of events) {
    if (event.type === "role_session_start") grouped.push({ role: String(event.role), receipts: [] });
    else if (event.type === "inference_end") grouped.at(-1)!.receipts.push(event);
  }
  return grouped;
}

test("every role session in a chungus-gorilla run has its reply saved, untrimmed, at the path its receipt records", async () => {
  // Untrimmed on purpose: surrounding whitespace must survive in the saved file.
  const replies = {
    plan: "### PLAN\nSet it.\n### TASKS\n- Set value=GOOD\n",
    ideation: "  ### NOTES\n- **Value:** one file\n### NEXT\n- Set value=GOOD",
    manage: "### STATUS\ncontinue\n### NEXT\nSet value=GOOD\n### TASKS\n- [todo] Set value=GOOD",
    worker: "### CODE\n```python\nprint(1)\n```\n### NOTES\n- **Value:** set\n### NEXT\nnone\n### STATUS\nsolved\n\n",
    done: "### STATUS\ndone\n### NEXT\n\n### TASKS\n- [done] Set value=GOOD",
  };
  const run = await fixture.run("chungus-gorilla", {}, [say(replies.plan), say(replies.ideation), say(replies.manage),
    write("value=GOOD\n"), say(replies.worker), say(replies.done)]);
  assert.equal(run.summary.termination, "manager_done_unverified", JSON.stringify(run.summary));
  const roles = sessions(run.events);
  assert.deepEqual(roles.map(({ role }) => role), ["primary_plan", "ideation", "primary_manage", "worker:1", "primary_manage"]);
  const expected = [replies.plan, replies.ideation, replies.manage, replies.worker, replies.done];
  for (const [index, { role, receipts }] of roles.entries()) {
    const final = receipts.at(-1)!;
    assert.equal(typeof final.replyPath, "string", `${role} has a replyPath`);
    const path = String(final.replyPath);
    assert.match(path, /^replies\/\d{6}-[A-Za-z0-9._%-]+\.txt$/, `${role} reply file name is safe on every system`);
    const saved = await readFile(join(run.result.directory, path), "utf8");
    assert.equal(saved, expected[index], `${role} reply is saved untrimmed`);
  }
  // The worker's tool call carried no text: that request saves nothing.
  const worker = roles[3]!;
  assert.equal(worker.receipts.length, 2);
  assert.equal("replyPath" in worker.receipts[0]!, false);
  assert.equal(worker.receipts[1]!.replyPath, "replies/000004-worker%3A1.txt");
  assert.deepEqual((await readdir(join(run.result.directory, "replies"))).sort(), ["000001-primary_plan.txt", "000002-ideation.txt",
    "000003-primary_manage.txt", "000004-worker%3A1.txt", "000005-primary_manage.txt"]);
});

test("a model protocol error's replySha256 is the SHA-256 of the saved reply, trimmed", async () => {
  const reply = "  I will not answer in JSON.\n";
  // pi-task-driven's roles reply in JSON, so its planner's prose is a protocol error.
  const run = await fixture.run("pi-task-driven", {}, [say(reply)]);
  assert.equal(run.summary.termination, "protocol_error", JSON.stringify(run.summary));
  const [error] = run.of("model_protocol_error");
  assert.ok(error);
  const { receipts } = sessions(run.events)[0]!;
  const saved = await readFile(join(run.result.directory, String(receipts.at(-1)!.replyPath)), "utf8");
  assert.equal(saved, reply);
  assert.equal(error.replySha256, sha256(saved.trim()));
  assert.equal((run.summary.protocolError as { replySha256: string }).replySha256, sha256(saved.trim()));
});
