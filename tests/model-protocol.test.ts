import assert from "node:assert/strict";
import test from "node:test";
import { ModelProtocolError, parseModelJson } from "../src/model-protocol.ts";

test("a role reply may be bare JSON or one fenced JSON block", () => {
  assert.deepEqual(parseModelJson('{"plan":"p"}', "planner"), { plan: "p" });
  assert.deepEqual(parseModelJson('```json\n{"plan":"p"}\n```', "planner"), { plan: "p" });
  assert.deepEqual(parseModelJson('  ```JSON\r\n{"plan":"p"}\r\n```  \n', "planner"), { plan: "p" });
  assert.deepEqual(parseModelJson('```\n{"plan":"p"}\n```', "planner"), { plan: "p" });
});

test("prose, non-objects and broken JSON remain protocol errors", () => {
  for (const reply of ["not json", 'Here it is:\n```json\n{"plan":"p"}\n```', "[1, 2]", '```json\n{"plan":\n```'])
    assert.throws(() => parseModelJson(reply, "planner"), ModelProtocolError, reply);
});
