import { deepEqual, throws } from "node:assert/strict";
import { test } from "node:test";
import { parseConfig } from "../src/config.ts";

test("rejects unknown settings and ambiguous checkout paths before allocating work", () => {
  throws(() => parseConfig({ typo: true }), /Unknown config field typo/);
  throws(() => parseConfig({ repo: { allowedPaths: ["packages/../outside"] } }), /without traversal/);
  throws(() => parseConfig({ maxCalls: 0 }), /maxCalls/);
  deepEqual(parseConfig({ repo: { allowedPaths: ["src"] } }).repo?.checks, []);
});
