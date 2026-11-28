import assert from "node:assert/strict";
import { test } from "node:test";
import { repositoryTools } from "../src/pi/tools.ts";
import type { RepositoryWorkspace } from "../src/pi/workspace.ts";

function fixture(entries: ReadonlyArray<readonly [string, string | null]>) {
  const files = new Map(entries);
  const workspace: RepositoryWorkspace = {
    directory: "/unused",
    base: "test",
    async list(path) {
      return [...files.keys()].filter((file) => !path || file === path || file.startsWith(path + "/")).sort();
    },
    async read(path) {
      const content = files.get(path);
      if (typeof content !== "string") throw new Error("Unreadable file");
      return content;
    },
    async write(path, content) { files.set(path, content); },
    async remove(path) { files.delete(path); },
    async patch() { throw new Error("Patch outside fixture scope"); },
    async archive() { throw new Error("Archive outside fixture scope"); },
  };
  const tools = repositoryTools(workspace, true, () => {}, [], async () => undefined);
  async function call(name: string, data: Record<string, unknown>): Promise<string> {
    const tool = tools.find((item) => item.name === name);
    assert(tool);
    const response = await tool.execute("test", data);
    const content = response.content[0];
    assert(content?.type === "text");
    return content.text;
  }
  return { call, tools };
}

function contents(text: string): { header: string; body: string } {
  const newline = text.indexOf("\n");
  assert(newline >= 0);
  return { header: text.slice(0, newline), body: text.slice(newline + 1) };
}

test("reads the entire file over pages without splitting Unicode characters", async () => {
  const long = "😀".repeat(14_005) + "tail";
  const { call } = fixture([["long.txt", long], ["small.txt", "unwrapped\n"]]);
  assert.equal(await call("repo_read", { path: "small.txt" }), "unwrapped\n");
  assert.equal(await call("repo_list", {}), "long.txt\nsmall.txt");
  const first = contents(await call("repo_read", { path: "long.txt" }));
  const next = [...first.body].length;
  assert.match(first.header, new RegExp(`Characters \\[0, ${next}\\) of 14009\\. Next offset ${next}\\.`));
  assert([...first.header, "\n", ...first.body].length <= 14_000);
  const second = contents(await call("repo_read", { path: "long.txt", offset: next }));
  assert.match(second.header, /of 14009\. Next offset none\./);
  assert.equal(first.body + second.body, long);
  const limited = contents(await call("repo_read", { path: "long.txt", offset: 14_004, limit: 2 }));
  assert.equal(limited.body, "😀t");
  assert.match(limited.header, /Characters \[14004, 14006\) of 14009\. Next offset 14006\./);
});

test("search pages past 150 files and reports only the first matching line per file", async () => {
  const entries = Array.from({ length: 160 }, (_, index): [string, string | null] => [
    `src/${String(index).padStart(3, "0")}.txt`,
    index === 156 ? "first line\nneedle\nneedle again" : index === 155 ? null : "",
  ]);
  const { call } = fixture(entries);
  const first = contents(await call("repo_search", { path: "src", text: "needle" }));
  assert.match(first.header, /Scanned 150 of 160 files \[0, 150\)\. Next fileOffset 150\./);
  assert.equal(first.body, "");
  const second = contents(await call("repo_search", { path: "src", text: "needle", fileOffset: 150 }));
  assert.match(second.header, /Scanned 10 of 160 files \[150, 160\)\. Next fileOffset none\. 1 unreadable\./);
  assert.equal(second.body, "src/156.txt:2");
});

test("search and list return complete paths across output limits", async () => {
  const entries = Array.from({ length: 70 }, (_, index): [string, string] => [
    `src/${String(index).padStart(3, "0")}-${"x".repeat(245)}.txt`, "needle",
  ]);
  const { call, tools } = fixture(entries);
  for (const name of ["repo_list", "repo_search"]) {
    const args = name === "repo_search" ? { text: "needle" } : {};
    const first = await call(name, args);
    assert(first.length <= 14_000);
    const { header, body } = contents(first);
    const offset = body.split("\n").length;
    assert.match(header, new RegExp(`Next fileOffset ${offset}\\.`));
    const rest = contents(await call(name, { ...args, fileOffset: offset }));
    const suffix = name === "repo_search" ? ":1" : "";
    assert.deepEqual([...body.split("\n"), ...rest.body.split("\n")], entries.map(([file]) => file + suffix));
    assert.match(rest.header, /Next fileOffset none\./);
  }
  assert.match(tools.find(({ name }) => name === "repo_write")?.description ?? "", /all pages.*repo_edit/);
});

test("search resumes at the next file after the 60-match limit", async () => {
  const entries = Array.from({ length: 65 }, (_, index): [string, string] => [
    `${String(index).padStart(2, "0")}.txt`, "needle",
  ]);
  const { call } = fixture(entries);
  const first = contents(await call("repo_search", { text: "needle" }));
  assert.match(first.header, /Scanned 60 of 65 files \[0, 60\)\. Next fileOffset 60\./);
  assert.match(first.header, /First matching line per file\. Limits 150 files, 60 matches, and 14000 output characters\./);
  assert.equal(first.body.split("\n").length, 60);
  const second = contents(await call("repo_search", { text: "needle", fileOffset: 60 }));
  assert.equal(second.body.split("\n").length, 5);
  assert.match(second.header, /Next fileOffset none\./);
});
