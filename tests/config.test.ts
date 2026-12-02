import assert from "node:assert/strict";
import test from "node:test";
import { parseConfig } from "../src/config.ts";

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
  assert.equal(config.repo?.maxToolCallsPerSlot, undefined);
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
    repo: { allowedPaths: ["src"], roleTimeoutMs: day, maxToolCallsPerRole: 5000, maxToolCallsPerSlot: 100_000,
      checks: [{ id: "unit", argv: ["make", "test"], timeoutMs: day }] } });
  assert.equal(config.timeoutMs, day);
  assert.equal(config.repo?.roleTimeoutMs, day);
  assert.equal(config.repo?.checks[0]?.timeoutMs, day);
  assert.equal(config.repo?.maxToolCallsPerRole, 5000);
  assert.equal(config.repo?.maxToolCallsPerSlot, 100_000);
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

test("System Control validates an absolute map path and requires model-backed localization", () => {
  const decision = { mode: "native-classifier", model: { provider: "typesafe", id: "jev" } };
  const systemControl = { map: "/fixture/map.jsonl", localize: true, variant: "criticality",
    maintain: { provider: "openai", id: "gpt-6-luna", thinkingLevel: "low" } };
  assert.deepEqual(parseConfig({ research: { systemControl, decision } }).research?.systemControl, systemControl);
  assert.deepEqual(parseConfig({ research: { systemControl: { map: systemControl.map, localize: false } } }).research?.systemControl,
    { map: systemControl.map, localize: false });
  assert.throws(() => parseConfig({ research: { systemControl } }), /requires.*decision/i);
  assert.throws(() => parseConfig({ research: { decision, systemControl: { ...systemControl, map: "map.jsonl" } } }), /absolute/);
  assert.throws(() => parseConfig({ research: { decision, systemControl: { ...systemControl, extra: false } } }), /unknown.*extra/i);
});

test("System Control starts only from a prebuilt map; a run never builds one", () => {
  const build = { repository: "o/r", builder: "none" };
  assert.throws(() => parseConfig({ research: { systemControl: { build, localize: false } } }), /unknown.*build/i);
  assert.throws(() => parseConfig({ research: { systemControl: { localize: false } } }), /map/);
});

test("the joint handoff budget accepts zero and requires System Control localization", () => {
  const decision = { mode: "native-classifier", model: { provider: "typesafe", id: "jev" } };
  const systemControl = { map: "/fixture/map.jsonl", localize: true, handoffTokens: 0 };
  assert.equal(parseConfig({ research: { systemControl, decision } }).research?.systemControl?.handoffTokens, 0);
  assert.throws(() => parseConfig({ research: { decision, systemControl: { ...systemControl, handoffTokens: -1 } } }), /handoffTokens/);
  assert.throws(() => parseConfig({ research: { decision, systemControl: { ...systemControl, localize: false } } }), /requires.*localization/i);
});
