import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import { launch } from "../src/application.ts";
import { loadConfig, modes } from "../src/config.ts";
import type { Mode } from "../src/config.ts";
import { refuseUnusedSettings } from "../src/modes.ts";
import type { PiSession } from "../src/pi/session.ts";

test("each mode refuses a setting it does not read, naming the setting and the mode", () => {
  assert.throws(() => refuseUnusedSettings("pi-standard", { maxRounds: 3 }), /Setting maxRounds is not used by mode pi-standard/);
  assert.throws(() => refuseUnusedSettings("pi-standard", { singleReview: false }), /Setting singleReview is not used by mode pi-standard/);
  assert.throws(() => refuseUnusedSettings("chungus-gorilla", { research: { rollback: true } }), /Setting research.rollback is not used by mode chungus-gorilla/);
  assert.throws(() => refuseUnusedSettings("pi-task-driven", { singleReview: true }), /Setting singleReview is not used by mode pi-task-driven/);
  assert.throws(() => refuseUnusedSettings("pi-single-budgeted", { research: { scheduler: { order: "unblock" } } }),
    /Setting research.scheduler.order is not used by mode pi-single-budgeted/);
  assert.throws(() => refuseUnusedSettings("pi-standard", { models: { roles: { planner: { provider: "p", id: "m" } } } }),
    /Setting models.roles.planner is not used by mode pi-standard/);
  assert.throws(() => refuseUnusedSettings("chungus-gorilla", { roles: { planner: {} } }), /Setting roles.planner is not used by mode chungus-gorilla/);
  assert.throws(() => refuseUnusedSettings("chungus-gorilla", { roles: { primary_manage: { tools: true } } }),
    /Setting roles.primary_manage.tools is not used by mode chungus-gorilla/);
  // pi-task-driven runs its standard role only through entry routing, which is off by default.
  assert.throws(() => refuseUnusedSettings("pi-task-driven", { roles: { standard: { tools: false } } }),
    /Setting roles.standard is not used by mode pi-task-driven/);
  assert.throws(() => refuseUnusedSettings("pi-task-driven", { models: { roles: { standard: { provider: "p", id: "m" } } } }),
    /Setting models.roles.standard is not used by mode pi-task-driven/);
  refuseUnusedSettings("pi-task-driven", { research: { scheduler: { entryRouting: true } }, roles: { standard: { tools: false } } });
});

test("every mode accepts the settings it declares", () => {
  refuseUnusedSettings("pi-standard", { repo: { checks: [] }, replyFile: "solution.py",
    roles: { standard: { tools: false } }, models: { default: { provider: "p", id: "m" } }, maxCalls: 2, timeoutMs: 5, maxCostUsd: 1, maxTokens: 9 });
  refuseUnusedSettings("pi-single-budgeted", { singleReview: false, research: { rollback: false }, maxRounds: 3, roles: { "standard:repair-2": {} } });
  refuseUnusedSettings("chungus-gorilla", { maxRounds: 10, replyFile: "solution.py",
    roles: { worker: { tools: false }, finalize: { tools: false }, primary_plan: { temperature: null } }, models: { roles: { primary_manage: { provider: "p", id: "m" } } } });
  refuseUnusedSettings("pi-task-driven", { maxRounds: 4, replyFile: "solution.py", research: { rollback: true, scheduler: { order: "unblock" }, context: { selection: "full" },
    decision: { mode: "disabled" }, roleGuidance: { planner: "x" } }, models: { roles: { "worker:2": { provider: "p", id: "m" } } } });
});

test("an empty object is read when it leads to a setting the mode reads, and refused otherwise", () => {
  refuseUnusedSettings("chungus-gorilla", { repo: {} });
  refuseUnusedSettings("pi-task-driven", { research: {} });
  refuseUnusedSettings("pi-single-budgeted", { research: {} });
  refuseUnusedSettings("pi-standard", { models: {} });
  refuseUnusedSettings("pi-standard", { roles: {} });
  refuseUnusedSettings("pi-standard", { models: { roles: {} } });
  assert.throws(() => refuseUnusedSettings("pi-standard", { research: {} }), /Setting research is not used by mode pi-standard/);
  assert.throws(() => refuseUnusedSettings("pi-single-budgeted", { research: { scheduler: {} } }),
    /Setting research.scheduler is not used by mode pi-single-budgeted/);
});

test("a role instance is read only when the mode creates that instance", () => {
  assert.throws(() => refuseUnusedSettings("pi-standard", { roles: { "standard:review-2": {} } }),
    /Setting roles.standard:review-2 is not used by mode pi-standard/);
  assert.throws(() => refuseUnusedSettings("chungus-gorilla", { models: { roles: { "primary_plan:2": { provider: "p", id: "m" } } } }),
    /Setting models.roles.primary_plan:2 is not used by mode chungus-gorilla/);
  assert.throws(() => refuseUnusedSettings("chungus-gorilla", { roles: { "finalize:1": { temperature: null } } }),
    /Setting roles.finalize:1 is not used by mode chungus-gorilla/);
  assert.throws(() => refuseUnusedSettings("pi-task-driven", { roles: { "manager:1": {} } }), /Setting roles.manager:1 is not used by mode pi-task-driven/);
  assert.throws(() => refuseUnusedSettings("pi-single-budgeted", { roles: { "standard:9": {} } }),
    /Setting roles.standard:9 is not used by mode pi-single-budgeted/);
  refuseUnusedSettings("chungus-gorilla", { models: { roles: { "worker:2": { provider: "p", id: "m" } } } });
  refuseUnusedSettings("pi-task-driven", { models: { roles: { "worker:2": { provider: "p", id: "m" } } } });
  refuseUnusedSettings("pi-single-budgeted", { roles: { "standard:repair-2": {}, "standard:review-1": {} } });
});

test("loadConfig refuses an unknown or invalid setting with parseConfig's message, before asking whether the mode reads it", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "chungus-modes-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const load = async (settings: unknown) => {
    const file = join(directory, "settings.json");
    await writeFile(file, JSON.stringify(settings));
    return loadConfig(file, "pi-standard");
  };
  await assert.rejects(load({ sandbox: { mode: "docker" } }), /Unknown config field sandbox/);
  await assert.rejects(load({ repo: null }), (error: Error) => !/is not used by mode/.test(error.message));
});

test("every shipped settings file is accepted by the mode it is used with", async () => {
  const root = join(import.meta.dirname, "..");
  const variants = join(root, "research", "round2", "benchmark", "settings");
  // configs/repo-v2.json is the example policy for any mode; the others name their mode in their name or tests.
  const uses: [string, readonly Mode[]][] = [
    ["configs/repo-v2.json", modes],
    ["configs/research.json", ["pi-task-driven"]],
    ["configs/lcb-task-driven-raw.json", ["pi-task-driven"]],
    ["configs/lcb-chungus-gorilla.json", ["chungus-gorilla"]],
    ["configs/lcb-single.json", ["pi-standard"]],
    // research/round2/benchmark/harbor-benchmark.json runs this folder with pi-task-driven.
    ...(await readdir(variants)).filter((name) => name.endsWith(".json")).sort()
      .map((name): [string, readonly Mode[]] => [join("research/round2/benchmark/settings", name), ["pi-task-driven"]]),
  ];
  assert.deepEqual((await readdir(join(root, "configs"))).filter((name) => name.endsWith(".json")).sort(),
    uses.filter(([path]) => path.startsWith("configs/")).map(([path]) => path.slice("configs/".length)).sort());
  for (const [path, used] of uses) for (const mode of used) await loadConfig(join(root, path), mode);
});

test("launch refuses before any model call", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "chungus-modes-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const file = join(cwd, "settings.json");
  await writeFile(file, JSON.stringify({ maxRounds: 2 }));
  let calls = 0;
  const pi: PiSession = { model: { provider: "fixture", id: "model" } as Model<Api>, thinkingLevel: "off",
    stream: () => { calls++; throw new Error("no model call expected"); } };
  await assert.rejects(launch(["--mode", "pi-standard", "--config", file], { cwd, task: "x", pi }),
    /Setting maxRounds is not used by mode pi-standard/);
  assert.equal(calls, 0);
});
