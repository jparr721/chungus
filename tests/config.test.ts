import assert from "node:assert/strict";
import test from "node:test";
import { baseRole, forRole, parseConfig, settingsForRole } from "../src/config.ts";

test("existing policy configurations do not enable research interventions or override models", () => {
  const config = parseConfig({ maxCalls: 3 });
  assert.equal(config.research, undefined);
  assert.equal(config.models, undefined);
  assert.equal(config.maxCostUsd, undefined);
});

test("no wall-clock, role, check or tool-call ceiling applies unless explicitly configured", () => {
  const config = parseConfig({ repo: { allowedPaths: ["src"], checks: [{ id: "unit", argv: ["make", "test"] }] } });
  assert.equal(config.maxCalls, undefined);
  assert.equal(config.maxRounds, undefined);
  assert.equal(config.timeoutMs, undefined);
  assert.equal(config.repo?.roleTimeoutMs, undefined);
  assert.equal(config.repo?.checks[0]?.timeoutMs, undefined);
  assert.equal(config.repo?.maxToolCallsPerRole, undefined);
  assert.equal(config.repo?.maxToolCalls, undefined);
  // A run deadline does not silently become a per-role deadline.
  assert.equal(parseConfig({ timeoutMs: 3_000_000, repo: { allowedPaths: ["src"] } }).repo?.roleTimeoutMs, undefined);
});

test("a repository policy that names no allowed paths may edit the whole repository", () => {
  assert.deepEqual(parseConfig({ repo: { protectedPaths: ["secrets"] } }).repo,
    { allowedPaths: ["*"], protectedPaths: ["secrets"], checks: [], instructions: [] });
  assert.deepEqual(parseConfig({ repo: { allowedPaths: ["src"] } }).repo?.allowedPaths, ["src"]);
});

test("explicit deadlines, tool budgets and handoff budgets have no arbitrary ceilings", () => {
  const day = 24 * 60 * 60 * 1000;
  assert.equal(parseConfig({ maxCalls: 5000 }).maxCalls, 5000);
  assert.equal(parseConfig({ maxRounds: 500 }).maxRounds, 500);
  const config = parseConfig({ timeoutMs: day, research: { context: { maxChars: 5_000_000 } },
    repo: { allowedPaths: ["src"], roleTimeoutMs: day, maxToolCallsPerRole: 5000, maxToolCalls: 100_000,
      checks: [{ id: "unit", argv: ["make", "test"], timeoutMs: day }] } });
  assert.equal(config.timeoutMs, day);
  assert.equal(config.repo?.roleTimeoutMs, day);
  assert.equal(config.repo?.checks[0]?.timeoutMs, day);
  assert.equal(config.repo?.maxToolCallsPerRole, 5000);
  assert.equal(config.repo?.maxToolCalls, 100_000);
  assert.throws(() => parseConfig({ repo: { maxToolCallsPerSlot: 100 } }), /Unknown repo field maxToolCallsPerSlot/);
  assert.equal(config.research?.context?.maxChars, 5_000_000);
  // Node timers cannot represent longer delays; reject rather than firing almost immediately.
  assert.throws(() => parseConfig({ timeoutMs: 2 ** 31 }));
});

test("experiment policies independently configure models, scheduler, context and limits", () => {
  const config = parseConfig({
    models: { default: { provider: "host", id: "main", thinkingLevel: "medium" }, roles: { worker: { provider: "other", id: "cheap" } } },
    maxTokens: 12000, maxCostUsd: 0.8,
    research: { rollback: false, scheduler: { order: "decision", manager: "never", effort: "decision", effortLevels: ["low", "medium"] },
      context: { selection: "heuristic", compaction: "decision", minScore: 0.75, retrieve: true },
      decision: { mode: "native-classifier", model: { provider: "decisions", id: "small" }, maxCalls: 3 } },
  });
  assert.equal(config.models?.default?.thinkingLevel, "medium");
  assert.equal(config.models?.roles?.worker?.id, "cheap");
  assert.equal(config.research?.context?.minScore, 0.75);
  assert.equal(config.research?.context?.compaction, "decision");
  assert.equal(config.research?.decision.model?.id, "small");
  assert.equal(config.research?.rollback, false);
  assert.equal(config.research?.scheduler.manager, "never");
  assert.deepEqual(config.research?.scheduler.effortLevels, ["low", "medium"]);
  assert.equal(config.maxTokens, 12000);
  assert.equal(config.maxCostUsd, 0.8);
});

test("invalid or incompatible research policy options fail before inference", () => {
  for (const config of [
    { research: { decision: { mode: "native-classifier" } } },
    { research: { decision: { mode: "native-classifier", model: { provider: "x", id: "y", thinkingLevel: "low" } } } },
    { research: { context: { selection: "decision" } } },
    { research: { scheduler: { entryRouting: true } } },
    { research: { scheduler: { effortLevels: ["high", "high"] } } },
    { research: { context: { maxChars: 0 } } },
    { research: { context: { minScore: 1.2 } } },
    { research: { scheduler: { managerRetries: 6 } } },
    { models: { default: { provider: "x", id: "y", thinkingLevel: "unsupported" } } },
    { maxCostUsd: -1 }, { maxTokens: 4.5 }, { research: { customCode: "anything" } },
  ]) assert.throws(() => parseConfig(config));
});

test("roles, replyFile and output checks parse", () => {
  const config = parseConfig({
    replyFile: "solution.py",
    roles: { standard: { tools: false, temperature: 0.2, systemPrompt: "Solve." }, "worker:1": { temperature: null } },
    repo: { checks: [
      { id: "sample-1", argv: ["python3", "solution.py"], stdin: "1 2\n", stdout: "3\n", ignoreExitCode: true, timeoutMs: 10_000 },
      { id: "empty", argv: ["python3", "solution.py"], stdout: "" },
    ] },
  });
  assert.equal(config.replyFile, "solution.py");
  assert.deepEqual(config.roles, { standard: { tools: false, temperature: 0.2, systemPrompt: "Solve." }, "worker:1": { temperature: null } });
  assert.deepEqual(config.repo?.checks, [
    { id: "sample-1", argv: ["python3", "solution.py"], timeoutMs: 10_000, stdout: "3\n", stdin: "1 2\n", ignoreExitCode: true },
    { id: "empty", argv: ["python3", "solution.py"], stdout: "" },
  ]);
  assert.deepEqual(settingsForRole(config.roles, "worker:1"), { temperature: null });
  assert.deepEqual(settingsForRole(config.roles, "standard:repair-2"), { tools: false, temperature: 0.2, systemPrompt: "Solve." });
  assert.equal(settingsForRole(config.roles, "planner"), undefined);
});

test("output-check fields need stdout", () => {
  assert.throws(() => parseConfig({ repo: { checks: [{ id: "a", argv: ["x"], stdin: "1" }] } }), /check.stdin requires check.stdout/);
  assert.throws(() => parseConfig({ repo: { checks: [{ id: "a", argv: ["x"], ignoreExitCode: true }] } }), /check.ignoreExitCode requires check.stdout/);
  assert.throws(() => parseConfig({ repo: { checks: [{ id: "a", argv: ["x"], stdout: 3 }] } }), /check.stdout must be a string/);
  assert.throws(() => parseConfig({ repo: { checks: [{ id: "a", argv: ["x"], stdout: "", stdin: 1 }] } }), /check.stdin must be a string/);
  assert.throws(() => parseConfig({ repo: { checks: [{ id: "a", argv: ["x"], stdout: "", ignoreExitCode: "yes" }] } }), /check.ignoreExitCode must be a boolean/);
});

test("roles refuse unknown fields, bad temperatures and bad names; replyFile is one checkout path", () => {
  assert.throws(() => parseConfig({ roles: { standard: { model: "x" } } }), /Unknown roles.standard field model/);
  assert.throws(() => parseConfig({ roles: { standard: { temperature: 3 } } }), /roles.standard.temperature must be a finite number from 0 through 2/);
  assert.throws(() => parseConfig({ roles: { "Bad Role": {} } }), /Invalid role Bad Role/);
  assert.throws(() => parseConfig({ replyFile: "../x.py" }), /replyFile must contain checkout-relative paths/);
  assert.throws(() => parseConfig({ replyFile: "" }), /replyFile must be a nonempty string/);
  assert.throws(() => parseConfig({ replyFile: ".git/x" }), /replyFile must contain checkout-relative paths/);
  assert.throws(() => parseConfig({ replyFile: "/x" }), /replyFile must contain checkout-relative paths/);
  assert.throws(() => parseConfig({ models: { roles: { "Bad Role": { provider: "x", id: "y" } } } }), /Invalid model role Bad Role/);
  assert.throws(() => parseConfig({ roles: { standard: { tools: "no" } } }), /roles.standard.tools must be a boolean/);
  assert.throws(() => parseConfig({ roles: { standard: { systemPrompt: " " } } }), /roles.standard.systemPrompt must be a nonempty string/);
  assert.deepEqual(parseConfig({ roles: { a: { temperature: 0 }, b: { temperature: 2 } } }).roles, { a: { temperature: 0 }, b: { temperature: 2 } });
});

test("tools are set per role, not per instance", () => {
  assert.throws(() => parseConfig({ roles: { "worker:1": { tools: false } } }), /roles.worker:1.tools cannot be set for one instance; set roles.worker.tools/);
  assert.throws(() => parseConfig({ roles: { "standard:repair-2": { tools: true } } }), /roles.standard:repair-2.tools cannot be set for one instance; set roles.standard.tools/);
});

test("role settings combine field by field: an instance's own fields over its role's", () => {
  const { roles } = parseConfig({ roles: { standard: { tools: false, temperature: 0.2, systemPrompt: "Solve." }, "standard:repair-2": { temperature: null } } });
  assert.deepEqual(settingsForRole(roles, "standard:repair-2"), { tools: false, temperature: null, systemPrompt: "Solve." });
  assert.deepEqual(settingsForRole(roles, "standard:repair-3"), { tools: false, temperature: 0.2, systemPrompt: "Solve." });
  assert.deepEqual(settingsForRole({ "worker:1": { temperature: 0.5 } }, "worker:1"), { temperature: 0.5 });
  assert.equal(settingsForRole(roles, "worker:1"), undefined);
  assert.equal(settingsForRole(undefined, "standard"), undefined);
});

test("a role key resolves to the exact role, else its base role, and only through the table's own keys", () => {
  assert.equal(baseRole("worker:2"), "worker");
  assert.equal(baseRole("planner"), "planner");
  const table = { worker: "base", "worker:2": "instance" };
  assert.equal(forRole(table, "worker:2"), "instance");
  assert.equal(forRole(table, "worker:3"), "base");
  assert.equal(forRole(table, "planner"), undefined);
  assert.equal(forRole(undefined, "worker"), undefined);
  assert.equal(forRole(table, "constructor"), undefined);
  assert.equal(forRole(table, "constructor:1"), undefined);
  assert.equal(settingsForRole({}, "constructor"), undefined);
});
