import assert from "node:assert/strict";
import test from "node:test";
import { analyze } from "./analyze.mjs";

const attempt = (taskId, repetition, conditionId, grade) => ({ taskId, repetition, conditionId, grade });
test("paired analysis groups repeat observations by task and reports missing bounds", () => {
  const [result] = analyze({ conditions: [{ id: "base", costPerSuccessUsd: 2 }, { id: "new", costPerSuccessUsd: 1 }],
    attempts: [
      attempt("a", 0, "base", "fail"), attempt("a", 0, "new", "pass"),
      attempt("a", 1, "base", "pass"), attempt("a", 1, "new", "pass"),
      attempt("b", 0, "base", "pass"), attempt("b", 0, "new", "ungraded"),
      attempt("b", 1, "base", "ungraded"), attempt("b", 1, "new", "pass"),
    ] });
  assert.equal(result.distinctTasks, 2);
  assert.equal(result.plannedPairs, 4);
  assert.deepEqual([result.wins, result.losses, result.ties, result.incompletePairs], [1, 0, 1, 2]);
  assert.equal(result.completeCaseDifference, 0.5);
  assert.equal(result.conservativePairedDifference, 0.25);
  assert.deepEqual(result.missingOutcomeBounds, [0, 0.5]);
  assert.equal(result.costPerSuccessUsd.ratio, 0.5);
});
