import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { fill, protocol } from "../src/gorilla/protocol.ts";

const gorilla = new URL("../src/gorilla/", import.meta.url);

/** Every src/gorilla/*.ts file, with concatenated literals joined ("a " + "b" reads "a b") and \x60 read as a backtick. */
async function code(): Promise<string> {
  const names = (await readdir(gorilla)).filter((name) => name.endsWith(".ts"));
  const raw = (await Promise.all(names.map((name) => readFile(new URL(name, gorilla), "utf8")))).join("\n");
  return raw.replace(/["'`]\s*\+\s*["'`]/g, "").replace(/\\x60/g, "`");
}

/** The protocol sections the model never sees; every other section, including one added later, is scanned. */
const hidden = new Set(["description", "strictFormat", "roles"]);

/** Every string under `value`, as [path, text]. */
function texts(value: unknown, path: string): [string, string][] {
  if (typeof value === "string") return [[path, value]];
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, child]) => texts(child, `${path}.${key}`));
}

/** 24-character windows at step 8, so a copy of part of a long sentence is still found. */
function windows(piece: string): string[] {
  if (piece.length <= 24) return [piece];
  return Array.from({ length: Math.floor((piece.length - 24) / 8) + 1 }, (_, index) => piece.slice(index * 8, index * 8 + 24));
}

test("every text the model sees lives in the protocol file", async () => {
  const source = await code();
  for (const [path, text] of Object.entries(protocol).filter(([section]) => !hidden.has(section)).flatMap(([section, value]) => texts(value, section))) {
    // The literal runs between placeholders, quotes, backticks and line breaks: what a copy in code holds verbatim.
    // A bare word such as 'continue' is a parse token the code must keep, not copied text.
    for (const piece of text.split(/\{\w+\}|[\n`'"\\]/).map((piece) => piece.trim())) {
      if (piece.length < 5 || /^\w+$/.test(piece)) continue;
      const copy = windows(piece).find((window) => source.includes(window));
      assert.equal(copy, undefined, `${path} is still in code: ${JSON.stringify(copy)}`);
    }
  }
  assert.doesNotMatch(source, /["'`]- (?:\[|\$\{|["'`])/, "a task or proposal list format is still in code");
  assert.doesNotMatch(source, /,\s*0\.[234]\)|temperature:\s*0\./, "a temperature literal is still in code");
});

test("fill inserts values verbatim in one pass and refuses a placeholder without a value", () => {
  assert.equal(fill("{a}|{b}", { a: "{b}", b: "$& $' 10^{9}" }), "{b}|$& $' 10^{9}");
  assert.throws(() => fill("PLAN:\n{plan}", { problem: "p" }), { message: 'Protocol template has no value for {plan}: "PLAN:\\n{plan}"' });
  assert.throws(() => fill("{constructor}", {}), /no value for \{constructor\}/);
});

test("the paper's per-role temperatures and limits", () => {
  assert.deepEqual(Object.fromEntries(Object.entries(protocol.roles).map(([role, { temperature }]) => [role, temperature])),
    { primary_plan: 0.3, ideation: 0.4, primary_manage: 0.2, worker: 0.2, finalize: 0.2, cutoff_summary: 0.2 });
  assert.deepEqual(Object.entries(protocol.roles).flatMap(([role, { writes }]) => writes ? [role] : []), ["worker", "finalize"]);
  assert.deepEqual(protocol.feedback.crop, { input: 600, expected: 400, got: 400 });
});

test("the role wording is Chungus's: no role prompt, task or feedback line assumes a Python program or sample tests", () => {
  // formatStarter, formatStdin and user.code* are LiveCodeBench's problem presentation, part of an LCB problem's text.
  const presentation = new Set(["prompts.formatStarter", "prompts.formatStdin", "user.codeQuestion", "user.codeStarter", "user.codeStdin"]);
  const roleTexts = Object.entries(protocol).filter(([section]) => !hidden.has(section))
    .flatMap(([section, value]) => texts(value, section)).filter(([path]) => !presentation.has(path));
  for (const [path, text] of roleTexts) {
    assert.doesNotMatch(text, /Python|python|competitive|self-contained|SAMPLE TESTS|public sample|stdin|stdout/, path);
  }
});
