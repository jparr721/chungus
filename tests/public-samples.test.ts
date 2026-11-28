import assert from "node:assert/strict";
import test from "node:test";
import { sampleMatches } from "../src/verification/public-samples.ts";

test("strict research verification requires successful process exit as well as matching output", () => {
  assert.equal(sampleMatches({ status: "exit", exitCode: 0 }, "answer", "answer", "strict"), true);
  assert.equal(sampleMatches({ status: "exit", exitCode: 1 }, "answer", "answer", "strict"), false);
  assert.equal(sampleMatches({ status: "timeout", exitCode: -9 }, "answer", "answer", "strict"), false);
  assert.equal(sampleMatches({ status: "decode_error", exitCode: 0 }, "answer", "answer", "strict"), false);
  assert.equal(sampleMatches({ status: "output_limit", exitCode: 0 }, "answer", "answer", "strict"), false);
  assert.equal(sampleMatches({ status: "exit", exitCode: 0 }, "wrong", "answer", "strict"), false);
  // The reference comparator deliberately retains the pinned GVS5H behavior.
  assert.equal(sampleMatches({ status: "exit", exitCode: 1 }, "answer", "answer", "reference"), true);
});
