import assert from "node:assert/strict";
import test from "node:test";
import { jevLine, linkEntries, parseMap, serializeMap, type MapEntry, type MapHeader } from "../src/system-control/map.ts";

const header: MapHeader = { kind: "chungus-system-map", version: 1, repository: "o/r", commit: "a".repeat(40),
  builder: "openai/gpt-6.2-sol", promptSha256: "b".repeat(64), files: 2, usage: null };
const entry = (path: string, dependsOn: string[] = []): Extract<MapEntry, { status: "described" }> => ({ path, blob: "c".repeat(40), status: "described",
  purpose: `does ${path}`, behavior: [], criticality: { level: "low", why: "x" }, assumptions: [], symbols: ["f"], dependsOn, usedBy: [] });

test("a map round-trips in path order and validates file count, identity and paths", () => {
  const entries = [entry("a.ts"), entry("b.ts")];
  assert.deepEqual(parseMap(serializeMap(header, entries.toReversed())), { header, entries });
  assert.throws(() => parseMap(serializeMap({ ...header, files: 3 }, entries)), /file count/);
  assert.throws(() => parseMap(serializeMap(header, [entry("a.ts"), entry("a.ts")])), /duplicate.*path/i);
  assert.throws(() => parseMap(serializeMap(header, [entry("b.ts"), entry("../escape")])), /checkout-relative/);
  assert.throws(() => parseMap(serializeMap({ ...header, commit: "HEAD" }, entries)), /commit/);
  assert.throws(() => parseMap(serializeMap(header, [{ ...entries[0]!, blob: "blob" }, entries[1]!])), /blob/);
});

test("links drop unknown paths and self-links, deduplicate, and reverse into usedBy", () => {
  const { entries, droppedLinks } = linkEntries([entry("a.ts", ["b.ts", "missing.ts", "a.ts", "b.ts"]), entry("b.ts")]);
  assert.ok(entries[0]?.status === "described");
  assert.deepEqual(entries[0].dependsOn, ["b.ts"]);
  assert.deepEqual(entries[1]!.usedBy, ["a.ts"]);
  assert.equal(droppedLinks, 2);
});

test("Jev's line renders described and skipped files and stays on one line", () => {
  assert.equal(jevLine(entry("a.ts"), "plain"), "a.ts — does a.ts · f");
  assert.equal(jevLine(entry("a.ts"), "criticality"), "a.ts — does a.ts · low · f");
  assert.equal(jevLine({ ...entry("a.ts"), purpose: "does\na.ts" }, "plain"), "a.ts — does a.ts · f");
  assert.equal(jevLine({ path: "img.png", blob: "d".repeat(40), status: "binary" }, "plain"), "img.png — (binary)");
  assert.equal(jevLine({ path: "huge.js", blob: "d".repeat(40), status: "too_large" }, "plain"), "huge.js — (too large to describe)");
});
