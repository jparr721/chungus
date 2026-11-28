import { deepEqual, equal, match, ok, rejects } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { contentText, type Api, type Model } from "@earendil-works/pi-ai";
import { parseConfig, record } from "../src/config.ts";
import { startRepository } from "../src/pi/repository.ts";
import { createPiRoleRunner } from "../src/pi/session.ts";
import { sha256 } from "../src/storage/runs.ts";
import { assistantReply, piSession } from "./helpers/pi.ts";

const path = "counter.txt";
const sharedToolStop = { state: "budget_exhausted", reason: "Tool call ceiling reached for slot" };

function reply(model: Model<Api>, content?: string | { text: string }) {
  return assistantReply(model, typeof content === "string" ? content : {
    name: content ? "repo_write" : "repo_read", arguments: { path, ...content },
  });
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "chungus-tool-quota-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const repo = join(directory, "repo");
  await mkdir(repo);
  await writeFile(join(repo, path), "before\n");
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "core.hooksPath=/dev/null", ...args], {
    stdio: "pipe", env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  git("init", "-q", "--template=");
  git("add", "--", path);
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
  return { repo, git, output: join(directory, "runs") };
}

test("both repository modes get the same slot-wide tool quota", async (t) => {
  const { repo, output } = await fixture(t);
  const config = parseConfig({ output, maxRounds: 1, timeoutMs: 10_000,
    repo: { allowedPaths: [path], maxToolCallsPerSlot: 3, maxToolCallsPerRole: 1, roleTimeoutMs: 10 } });
  const roleReplies: Readonly<Record<string, string>> = {
    planner: '{"plan":"Read the counter","tasks":["Read the counter"]}',
    brainstormer: '{"notes":"Read the file"}',
    manager: '{"action":"continue","next":"Read the counter","tasks":[]}',
    "worker:1": '{"notes":"Read the counter","summary":"Read the file"}',
  };
  for (const mode of ["pi-standard", "pi-gvs5h"] as const) {
    await t.test(mode, async () => {
      const reads: string[] = [];
      const confirmed: string[] = [];
      const run = await startRepository(mode, config, { repo, task: "Read the counter" }, {
        createRunner: (context) => async (input) => {
          await delay(30, undefined, { signal: input.signal });
          const requested = input.role === "standard" ? 4 : 1;
          let sends = 0;
          const runRole = createPiRoleRunner(piSession((model, { messages }) => {
            if (sends > 0) {
              const read = messages.findLast((message) => message.role === "toolResult");
              ok(read?.role === "toolResult");
              equal(read.toolName, "repo_read");
              equal(read.isError, false);
              equal(contentText(read.content), "before\n");
              confirmed.push(input.role);
            }
            if (sends++ >= requested) return reply(model, roleReplies[input.role] ?? "done");
            reads.push(input.role);
            return reply(model);
          }), context);
          return runRole(input);
        },
      });
      const result = await run.result;
      equal(result.state, "budget_exhausted", JSON.stringify(result.summary));
      deepEqual(result.summary, sharedToolStop);
      if (mode === "pi-standard") {
        deepEqual(reads, ["standard", "standard", "standard", "standard"]);
        deepEqual(confirmed, ["standard", "standard", "standard"]);
      } else {
        deepEqual(reads, ["planner", "brainstormer", "manager", "worker:1"]);
        deepEqual(confirmed, ["planner", "brainstormer", "manager"]);
      }
    });
  }
});

test("a shared tool stop publishes only an unchanged checkpoint with passing public checks", async (t) => {
  const { repo, output, git } = await fixture(t);

  for (const scenario of ["verified", "stale", "failed", "unchecked", "model ceiling"] as const) {
    await t.test(scenario, async () => {
      const config = parseConfig({ output, maxRounds: 2, maxCalls: scenario === "model ceiling" ? 5 : 20,
        repo: { allowedPaths: [path], maxToolCallsPerSlot: scenario === "stale" ? 2 : 1,
          checks: scenario === "unchecked" ? [] : [{ id: "public", argv: ["mock-check"] }] } });
      const checkInputs: string[] = [];
      let managerVisits = 0;
      const handle = await startRepository("pi-gvs5h", config, { repo, task: "Edit the counter" }, {
        createRunner: (context) => async (input) => {
          let sends = 0;
          const runRole = createPiRoleRunner(piSession((model) => {
            switch (input.role) {
              case "planner": return reply(model, '{"plan":"Edit the counter","tasks":["first"]}');
              case "brainstormer": return reply(model, '{"notes":"Edit one file"}');
              case "manager": {
                managerVisits++;
                if (managerVisits === 1) return reply(model, '{"action":"continue","next":"first","tasks":[]}');
                if (scenario === "stale") return reply(model, '{"action":"continue","next":"second","tasks":[]}');
                return reply(model);
              }
              case "worker:1": return sends++ === 0 ? reply(model, { text: "approved\n" }) :
                reply(model, '{"notes":"Edited the counter","summary":"First edit"}');
              case "worker:2": return sends++ === 0 ? reply(model, { text: "unchecked edit\n" }) : reply(model);
              default: throw new Error(`Unexpected role: ${input.role}`);
            }
          }), context);
          return runRole(input);
        },
        checker: async (archive, { id }) => {
          const candidate = archive.includes(Buffer.from("approved\n"));
          checkInputs.push(candidate ? "candidate" : "baseline");
          const failed = candidate && scenario === "failed";
          return { id, status: failed ? "fail" : "pass", exitCode: failed ? 1 : 0, elapsedMs: 1, output: "" };
        },
      });
      const result = await handle.result;
      equal(result.state, "budget_exhausted", JSON.stringify(result.summary));
      deepEqual(checkInputs, scenario === "unchecked" ? [] : ["baseline", "candidate"]);
      const candidate = join(handle.directory, "attempts", "initial", "candidate");
      const changePath = join(candidate, "change.patch");
      const pointer = record(JSON.parse(await readFile(join(candidate, "committed.json"), "utf8")), "checkpoint");
      if (scenario === "verified") {
        const patch = await readFile(changePath, "utf8");
        const digest = sha256(patch);
        match(patch, /^\+approved$/m);
        equal(pointer.candidateSha256, digest);
        equal(patch, await readFile(join(candidate, "revisions", digest + ".patch"), "utf8"));
        git("apply", "--check", changePath);
        deepEqual(result.summary, { ...sharedToolStop, verifiedCandidate: {
          candidateSha256: digest, changedFiles: [path], verification: "pass",
        } });
      } else {
        await rejects(readFile(changePath, "utf8"), { code: "ENOENT" });
        deepEqual(result.summary, scenario === "model ceiling"
          ? { state: "budget_exhausted", reason: "Model call ceiling reached" } : sharedToolStop);
      }
      if (scenario === "stale") {
        match(await readFile(join(candidate, "partial.patch"), "utf8"), /^\+unchecked edit$/m);
      }
    });
  }
});
