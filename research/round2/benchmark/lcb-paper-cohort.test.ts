import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

interface Manifest {
  gvs5h: { sha256: Record<string, string> };
  liveCodeBench: {
    release: string;
    split: string;
    orderedIds: { path: string; upstream: string };
    dataset: { repository: string; revision: string; shards: Record<string, { sha256: string; bytes: number }> };
    expected: { problems: number; stdin: number; functional: number };
  };
}

const root = new URL("../../../", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("reference/manifest.json", root), "utf8")) as Manifest;

test("the paper's LCB-100 ordered IDs are a byte-exact copy of the pinned upstream list", () => {
  const { orderedIds, expected } = manifest.liveCodeBench;
  const bytes = readFileSync(new URL(orderedIds.path, root));
  assert.equal(createHash("sha256").update(bytes).digest("hex"), manifest.gvs5h.sha256[orderedIds.upstream]);
  const ids = JSON.parse(bytes.toString("utf8")) as unknown;
  assert.ok(Array.isArray(ids) && ids.every((id) => typeof id === "string"));
  assert.equal(new Set(ids).size, expected.problems);
  assert.equal(expected.stdin + expected.functional, expected.problems);
});

test("the LiveCodeBench dataset for the paper cohort is pinned by revision and shard digest", () => {
  const { release, split, dataset } = manifest.liveCodeBench;
  assert.equal(release, "release_v6");
  assert.equal(split, "hard");
  assert.match(dataset.revision, /^[0-9a-f]{40}$/);
  assert.ok(dataset.repository.startsWith("https://"));
  const shards = Object.entries(dataset.shards);
  assert.ok(shards.length > 0);
  for (const [name, shard] of shards) {
    assert.match(name, /^[\w.-]+\.jsonl$/);
    assert.match(shard.sha256, /^[0-9a-f]{64}$/);
    assert.ok(Number.isSafeInteger(shard.bytes) && shard.bytes > 0);
  }
});
