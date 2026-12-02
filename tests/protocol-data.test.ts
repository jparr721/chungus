import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { protocol } from "../src/reference/protocol.ts";

const code = async () => (await Promise.all(["prompts.ts", "index.ts", "parse.ts"].map((name) =>
  readFile(new URL(`../src/reference/${name}`, import.meta.url), "utf8")))).join("\n");

/** Every string in the protocol file except its description, as [path, text]. */
function texts(value: unknown, path = ""): [string, string][] {
  if (typeof value === "string") return path === "description" ? [] : [[path, value]];
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, child]) => texts(child, path ? `${path}.${key}` : key));
}

test("every paper prompt, task string and feedback text lives in the protocol file", async () => {
  const source = await code();
  for (const [path, text] of texts(protocol)) {
    // The literal runs between placeholders, quotes, backticks and line breaks: what a copy in code would hold verbatim.
    // A bare word such as 'continue' is a parse token the code must keep, not copied text.
    for (const piece of text.split(/\{\w+\}|[\n`'"\\]/).filter((piece) => piece.length >= 8 && !/^\w+$/.test(piece))) {
      assert.ok(!source.includes(piece.slice(0, 40)), `${path} is still in code: ${piece.slice(0, 40)}`);
    }
  }
  assert.doesNotMatch(source, /["'`]- [["'`]/, "a task or proposal list format is still in code");
  assert.doesNotMatch(source, /,\s*0\.[234]\)|temperature:\s*0\./, "a temperature literal is still in code");
});

test("the paper's per-role temperatures and limits", () => {
  assert.deepEqual(Object.fromEntries(Object.entries(protocol.roles).map(([role, { temperature }]) => [role, temperature])),
    { single: 0.2, primary_plan: 0.3, ideation: 0.4, primary_manage: 0.2, worker: 0.2, finalize: 0.2, cutoff_summary: 0.2 });
  assert.deepEqual(Object.entries(protocol.roles).flatMap(([role, { writes }]) => writes ? [role] : []), ["single", "worker", "finalize"]);
  assert.deepEqual(protocol.feedback.crop, { input: 600, expected: 400, got: 400 });
});
