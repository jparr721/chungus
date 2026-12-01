import assert from "node:assert/strict";
import test from "node:test";
import { costReport } from "../research/system-control/sizes.ts";
import type { TrackedFile } from "../src/system-control/tree.ts";

const file = (path: string, bytes: number, category: TrackedFile["category"], binary = false): TrackedFile =>
  ({ path, bytes, category, binary, blob: "a".repeat(40) });

test("the cost report counts each repository commit once and charges only for text", async () => {
  const a = { repository: "o/r", baseCommit: "b".repeat(40),
    files: [file("a.ts", 6, "source"), file("docs/a.md", 4, "docs"), file("a.png", 90, "source", true)] };
  const b = { repository: "o/r", baseCommit: "c".repeat(40), files: [file("test.py", 9, "test")] };
  const report = await costReport([a, a, b], { "test/model": { input: 2, output: 10 } });
  assert.equal(report.snapshots.length, 2);
  assert.deepEqual(report.snapshots[0]?.categories.source,
    { textFiles: 1, textBytes: 6, binaryFiles: 1, binaryBytes: 90, inputTokens: 2, outputTokens: 150 });
  assert.deepEqual(report.totals.categories.docs,
    { textFiles: 1, textBytes: 4, binaryFiles: 0, binaryBytes: 0, inputTokens: 2, outputTokens: 150 });
  const cost = report.totals.costs["test/model"];
  assert.deepEqual(cost, { inputUsd: 14 / 1_000_000, outputUsd: 4500 / 1_000_000, totalUsd: 4514 / 1_000_000 });
  assert.equal(report.totals.costs.none?.totalUsd, 0);
});
