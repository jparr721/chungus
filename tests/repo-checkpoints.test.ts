import { deepEqual, equal, match, ok, rejects } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { parseConfig, record, requiredText } from "../src/config.ts";
import { startRepository } from "../src/pi/repository.ts";
import { sha256 } from "../src/storage/runs.ts";

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "chungus-checkpoint-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const repo = join(directory, "repo");
  await mkdir(repo);
  await writeFile(join(repo, "counter.txt"), "base\n");
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "core.hooksPath=/dev/null", ...args], {
    stdio: "pipe", env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  git("init", "-q", "--template=");
  git("add", "--all");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
  const config = parseConfig({ output: join(directory, "runs"), maxRounds: 2,
    repo: { allowedPaths: ["counter.txt"], checks: [{ id: "counter", argv: ["mock-check"] }] } });
  return { repo, config, git };
}

async function committedRevision(attempt: string) {
  const pointer = record(JSON.parse(await readFile(join(attempt, "candidate", "committed.json"), "utf8")), "candidate checkpoint");
  const digest = requiredText(pointer.candidateSha256, "candidate digest");
  const path = join(attempt, "candidate", "revisions", digest + ".patch");
  const text = await readFile(path, "utf8");
  equal(sha256(text), digest);
  return { pointer, digest, path, text };
}

test("an accepted role commits its patch before verification and keeps it after a malformed later role", async (t) => {
  const { repo, config, git } = await fixture(t);
  let attempt: string | undefined;
  let managerCalls = 0;
  const checks: string[] = [];
  const handle = await startRepository("pi-gvs5h", config, { repo, task: "Make two successive edits" }, {
    createRunner: (context) => {
      attempt = context.store.attempt;
      return async ({ role, tools, prompt }) => {
        ok(!prompt.includes("private-check-diagnostic"));
        if (role === "planner") return '{"plan":"Two edits","tasks":["first","second"]}';
        if (role === "brainstormer") return '{"notes":"Work in order"}';
        if (role === "manager") {
          return JSON.stringify({ action: "continue", next: ++managerCalls === 1 ? "first" : "second", tasks: [] });
        }
        const write = tools.find(({ name }) => name === "repo_write");
        ok(write);
        const first = role === "worker:1";
        await write.execute("mock", { path: "counter.txt", text: first ? "first\n" : "second\n" });
        return first ? '{"notes":"One accepted revision","summary":"First edit"}' : '{"notes":"Incomplete reply"}';
      };
    },
    checker: async (archive, { id }) => {
      const stage = archive.includes(Buffer.from("first\n")) ? "first" : "base";
      checks.push(stage);
      if (stage === "first") {
        ok(attempt);
        const revision = await committedRevision(attempt);
        equal(revision.pointer.role, "worker:1");
        match(revision.text, /\+first/);
      }
      return { id, status: "pass", exitCode: 0, elapsedMs: 1, output: "private-check-diagnostic " + stage };
    },
  });
  const outcome = await handle.result;
  equal(outcome.state, "infra_error");
  deepEqual(outcome.summary, { state: "infra_error", reason: "Role reply requires a summary string" });
  deepEqual(checks, ["base", "first"]);
  ok(attempt);
  const committed = await committedRevision(attempt);
  equal(committed.pointer.role, "worker:1");
  match(committed.text, /\+first/);
  git("apply", "--check", committed.path);
  match(await readFile(join(attempt, "candidate", "partial.patch"), "utf8"), /\+second/);
  await rejects(readFile(join(attempt, "candidate", "change.patch")), { code: "ENOENT" });
  const receipts = join(attempt, "verification");
  deepEqual((await readdir(receipts)).sort(), ["1-" + committed.digest + ".json", "baseline.json"]);
  match(await readFile(join(receipts, "baseline.json"), "utf8"), /private-check-diagnostic base/);
  match(await readFile(join(receipts, "1-" + committed.digest + ".json"), "utf8"), /private-check-diagnostic first/);
  equal(await readFile(join(repo, "counter.txt"), "utf8"), "base\n");
});

for (const mode of ["pi-standard", "pi-gvs5h"] as const) {
  test(mode + " reuses baseline check evidence and does not sign off an empty patch", async (t) => {
    const { repo, config } = await fixture(t);
    let checks = 0;
    const handle = await startRepository(mode, config, { repo, task: "Inspect the existing result" }, {
      createRunner: () => async ({ role }) => {
        if (role === "planner") return '{"plan":"Inspect the repository","tasks":[]}';
        if (role === "brainstormer") return '{"notes":"The checkout is clean"}';
        if (role === "manager") return '{"action":"done","next":"","tasks":[]}';
        return '{"notes":"No changes","summary":"Result inspected"}';
      },
      checker: async (_archive, { id }) => ({
        id, status: "pass", exitCode: 0, elapsedMs: 1, output: "receipt " + ++checks,
      }),
    });
    const outcome = await handle.result;
    equal(outcome.state, "completed");
    const summary = record(outcome.summary, "run outcome");
    equal(summary.status, "no_candidate");
    ok(summary.termination !== "manager_done");
    equal(checks, 1);
    const receipts = join(handle.directory, "attempts", "initial", "verification");
    deepEqual(await readdir(receipts), ["baseline.json"]);
    match(await readFile(join(receipts, "baseline.json"), "utf8"), /receipt 1/);
  });
}
