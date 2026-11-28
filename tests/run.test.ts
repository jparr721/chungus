import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseConfig } from "../src/config.ts";
import { startRun } from "../src/run.ts";
import { sha256 } from "../src/storage/runs.ts";

test("ledger snapshots preserve replaced contents without duplicating identical artifacts", async (t) => {
  const output = await mkdtemp(join(tmpdir(), "chungus-ledger-test-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  const handle = await startRun("pi-task-driven", parseConfig({ output }), {}, async (context) => {
    await context.ledger({ "task.md": "task", "notes.md": "first" }, { phase: "one" });
    await context.ledger({ "task.md": "task", "notes.md": "second" }, { phase: "two" });
    return {};
  });
  assert.equal((await handle.result).state, "completed");
  const attempt = join(handle.directory, "attempts", "initial");
  const first = JSON.parse(await readFile(join(attempt, "snapshots", "1.json"), "utf8"));
  const second = JSON.parse(await readFile(join(attempt, "snapshots", "2.json"), "utf8"));
  assert.equal(first.hashes["notes.md"], sha256("first"));
  assert.equal(second.hashes["notes.md"], sha256("second"));
  const artifacts = join(attempt, "artifacts", "ledger");
  assert.equal(await readFile(join(artifacts, first.hashes["notes.md"]), "utf8"), "first");
  assert.equal(await readFile(join(artifacts, second.hashes["notes.md"]), "utf8"), "second");
  assert.equal(await readFile(join(attempt, "ledger", "notes.md"), "utf8"), "second");
  assert.equal((await readdir(artifacts)).length, 3);
});

test("existing shared dispatch ceiling refuses a call before invoking the provider", async (t) => {
  const output = await mkdtemp(join(tmpdir(), "chungus-budget-test-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  let dispatched = 0;
  const invoke = async () => ++dispatched;
  const handle = await startRun("pi-task-driven", parseConfig({ output, maxCalls: 1 }), {}, async (context) => {
    await context.dispatch("planner", invoke, (value) => ({ value }));
    await context.dispatch("worker:1", invoke, (value) => ({ value }));
  });
  assert.equal((await handle.result).state, "budget_exhausted");
  assert.equal(dispatched, 1);
  const events = (await readFile(join(handle.directory, "events.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(events.filter(({ type }) => type === "inference_start").length, 1);
});
