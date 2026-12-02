import assert from "node:assert/strict";
import test from "node:test";
import { ModelProtocolError } from "../src/model-protocol.ts";
import { parseGvs5hTasks } from "../src/pi/repository.ts";

test("GVS5H-shaped repository planning keeps the first twelve tasks, like the reference, instead of failing", () => {
  const tasks = Array.from({ length: 15 }, (_, i) => `task ${i} ${"x".repeat(600)}`);
  const parsed = parseGvs5hTasks({ tasks });
  assert.equal(parsed.length, 12);
  assert.equal(parsed[0], tasks[0], "the reference has no per-task length cap");
  assert.throws(() => parseGvs5hTasks({ tasks: ["ok", " "] }), ModelProtocolError);
});
