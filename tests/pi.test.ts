import { deepEqual, equal, match, ok, rejects } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { contentText, getCurrentTools, type Message } from "@earendil-works/pi-ai";
import { parseConfig } from "../src/config.ts";
import { startRepository } from "../src/pi/repository.ts";
import { createPiRoleRunner } from "../src/pi/session.ts";
import { assistantReply, deepSeekModel, piSession, waitForAssistantAbort } from "./helpers/pi.ts";

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "chungus-pi-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const repo = join(directory, "repo");
  await mkdir(repo);
  await writeFile(join(repo, "counter.txt"), "before\n");
  await writeFile(join(repo, "protected.txt"), "test-protected-content\n");
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "core.hooksPath=/dev/null", ...args], { stdio: "pipe" });
  git("init", "-q");
  git("add", "--all");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
  return { repo, output: join(directory, "runs"), git };
}

function proposedRole(messages: readonly Message[]) {
  const user = messages.findLast(({ role }) => role === "user");
  const prompt = user ? contentText(user.content) : "";
  if (prompt.includes('Return {"plan"')) return "planner";
  if (prompt.includes('Return {"action"')) return "manager";
  if (prompt.includes("alternative approaches and pitfalls")) return "brainstormer";
  if (prompt.includes("Work on")) return "worker";
  return "standard";
}

for (const mode of ["pi-standard", "pi-gvs5h"] as const) {
  test(`${mode} uses the native Pi loop and only declared tools`, async (t) => {
    const { repo, output, git } = await fixture(t);
    const config = parseConfig({ output, maxCalls: 9, maxRounds: 1,
      repo: { allowedPaths: ["counter.txt"], protectedPaths: ["protected.txt"],
        checks: [{ id: "counter", argv: ["fake-counter-test"] }] } });
    const calls: string[] = [];
    let managerCalls = 0;
    let baselineChecks = 0;
    const handle = await startRepository(mode, config, { repo, task: "Change counter to after" }, {
      createRunner: (context) => createPiRoleRunner(piSession((selected, { messages }, options) => {
        equal(selected.id, deepSeekModel.id);
        equal(selected.provider, deepSeekModel.provider);
        equal(options?.reasoning, "high");
        const transcript = messages.map(({ content }) => contentText(content)).join("\n");
        ok(!transcript.includes(output));
        ok(!transcript.includes("counter check"));
        ok(!transcript.includes("test-protected-content"));
        const role = proposedRole(messages);
        const names = getCurrentTools(messages).map(({ name }) => name);
        ok(names.includes("repo_read"));
        ok(!names.includes("bash"));
        calls.push(role);
        if (role === "planner") { ok(!names.includes("repo_write")); return assistantReply(selected, '{"plan":"edit a file","tasks":["change counter"]}'); }
        if (role === "brainstormer") { ok(!names.includes("repo_write")); return assistantReply(selected, '{"notes":"one edit"}'); }
        if (role === "manager") {
          ok(!names.includes("repo_write"));
          return assistantReply(selected, ++managerCalls === 1 ? '{"action":"continue","next":"change counter","tasks":["change counter"]}'
            : '{"action":"done","next":"","tasks":[]}');
        }
        ok(names.includes("repo_write"), `Missing repository write tool in ${role}`);
        if (!messages.some(({ role }) => role === "toolResult")) {
          return assistantReply(selected, { name: "repo_write", arguments: { path: "counter.txt", text: "after\n" } });
        }
        return assistantReply(selected, role === "worker" ? '{"notes":"completed","summary":"changed counter"}' : "done");
      }), context),
      checker: async (archive, check) => {
        baselineChecks++;
        const pass = archive.includes(Buffer.from("after\n"));
        return { id: check.id, status: pass ? "pass" : "fail", exitCode: pass ? 0 : 1, elapsedMs: 1, output: "counter check" };
      },
    });
    const outcome = await handle.result;
    equal(outcome.state, "completed", JSON.stringify(outcome.summary));
    if (mode === "pi-standard") deepEqual(calls, ["standard", "standard"]);
    else deepEqual(calls, ["planner", "brainstormer", "manager", "worker", "worker", "manager"]);
    equal(baselineChecks, 2);
    const patch = join(handle.directory, "attempts", "initial", "candidate", "change.patch");
    git("apply", "--check", patch);
    match(await readFile(patch, "utf8"), /\+after/);
    equal(await readFile(join(repo, "counter.txt"), "utf8"), "before\n");
    const events = await readFile(join(handle.directory, "events.jsonl"), "utf8");
    equal(events.match(/"type":"inference_start"/g)?.length, calls.length);
    ok(!events.includes("test-protected-content"));
    await rejects(access(join(handle.directory, "attempts", "initial", "auth.json")), { code: "ENOENT" });
  });
}

test("the admission ceiling stops the next native Pi dispatch and keeps only a partial patch", async (t) => {
  const { repo, output } = await fixture(t);
  const config = parseConfig({ output, maxCalls: 1, repo: { allowedPaths: ["counter.txt"] } });
  let sends = 0;
  const handle = await startRepository("pi-standard", config, { repo, task: "Change counter to after" }, {
    createRunner: (context) => createPiRoleRunner(piSession((selected) => {
      sends++;
      return assistantReply(selected, { name: "repo_write", arguments: { path: "counter.txt", text: "after\n" } });
    }), context),
  });
  const outcome = await handle.result;
  equal(outcome.state, "budget_exhausted", JSON.stringify(outcome.summary));
  equal(sends, 1);
  const candidate = join(handle.directory, "attempts", "initial", "candidate");
  match(await readFile(join(candidate, "partial.patch"), "utf8"), /\+after/);
  await rejects(access(join(candidate, "change.patch")), { code: "ENOENT" });
  equal(await readFile(join(repo, "counter.txt"), "utf8"), "before\n");
});

test("finalizer modifications are rechecked and a failed current gate leaves the patch incomplete", async (t) => {
  const { repo, output, git } = await fixture(t);
  const config = parseConfig({ output, maxRounds: 1, repo: { allowedPaths: ["counter.txt", "extra.txt"],
    checks: [{ id: "required", argv: ["fake"] }] } });
  const seen: string[] = [];
  const checked: string[] = [];
  const handle = await startRepository("pi-gvs5h", config, { repo, task: "Update counter and add another file" }, {
    createRunner: () => async ({ role, tools }) => {
      seen.push(role);
      if (role === "planner") return '{"plan":"two files","tasks":["counter","extra"]}';
      if (role === "brainstormer") return '{"notes":"two changes"}';
      if (role === "manager") return '{"action":"continue","next":"counter","tasks":["counter","extra"]}';
      const writer = tools.find(({ name }) => name === "repo_write");
      ok(writer);
      await writer.execute("mock", role === "finalizer" ? { path: "extra.txt", text: "extra\n" }
        : { path: "counter.txt", text: "after\n" });
      return '{"notes":"record changes","summary":"edited"}';
    },
    checker: async (archive, check) => {
      const stage = archive.includes(Buffer.from("extra\n")) ? "finalizer" : archive.includes(Buffer.from("after\n")) ? "worker" : "base";
      checked.push(stage);
      return { id: check.id, status: stage === "worker" ? "pass" : "fail", exitCode: stage === "worker" ? 0 : 1,
        elapsedMs: 1, output: "grader-controlled diagnostic" };
    },
  });
  const outcome = await handle.result;
  equal(outcome.state, "completed");
  match(JSON.stringify(outcome.summary), /"verification":"fail"/);
  match(JSON.stringify(outcome.summary), /"status":"incomplete"/);
  deepEqual(checked, ["base", "worker", "finalizer"]);
  deepEqual(seen, ["planner", "brainstormer", "manager", "worker:1", "manager", "finalizer"]);
  git("apply", "--check", join(handle.directory, "attempts", "initial", "candidate", "change.patch"));
});

test("cancelling one Pi run aborts its native stream without affecting an independent run", async (t) => {
  const { repo, output } = await fixture(t);
  const config = parseConfig({ output, maxCalls: 3, timeoutMs: 10_000, repo: { allowedPaths: ["counter.txt"] } });
  let sends = 0;
  let aborts = 0;
  const sender = new EventEmitter();
  const ready = once(sender, "request");
  const stopped = await startRepository("pi-standard", config, { repo, task: "Cancel this task" }, {
    createRunner: (context) => createPiRoleRunner(piSession((selected, _context, options) => {
      sends++;
      const signal = options?.signal;
      ok(signal);
      signal.addEventListener("abort", () => aborts++, { once: true });
      const stream = waitForAssistantAbort(selected, signal);
      sender.emit("request");
      return stream;
    }), context),
  });
  await Promise.race([ready, stopped.result.then((result) => {
    throw new Error(`Run stopped before opening the test request: ${JSON.stringify(result.summary)}`);
  })]);
  const other = await startRepository("pi-standard", config, { repo, task: "Independent task" }, {
    createRunner: (context) => createPiRoleRunner(piSession((selected) => assistantReply(selected, "done")), context),
  });
  stopped.cancel();
  const [cancelled, completed] = await Promise.all([stopped.result, other.result]);
  equal(cancelled.state, "cancelled");
  equal(completed.state, "completed");
  equal(sends, 1);
  equal(aborts, 1);
});

test("a role deadline is attributed to the attempt budget", async (t) => {
  const { repo, output } = await fixture(t);
  const config = parseConfig({ output, repo: { allowedPaths: ["counter.txt"], roleTimeoutMs: 10 } });
  const handle = await startRepository("pi-standard", config, { repo, task: "Time out this role" }, {
    createRunner: () => async ({ signal }) => delay(300, "done", { signal }),
  });
  equal((await handle.result).state, "budget_exhausted");
});
