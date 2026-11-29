import assert from "node:assert/strict";
import test from "node:test";
import { parseConfig } from "../src/config.ts";

test("existing policy configurations do not enable research interventions or override models", () => {
  const config = parseConfig({ maxCalls: 3 });
  assert.equal(config.research, undefined);
  assert.equal(config.models, undefined);
  assert.equal(config.maxCostUsd, undefined);
});

test("repository roles inherit the configured run deadline unless explicitly bounded", () => {
  const repo = { allowedPaths: ["src"] };
  assert.equal(parseConfig({ timeoutMs: 3_000_000, repo }).repo?.roleTimeoutMs, 3_000_000);
  assert.equal(parseConfig({ timeoutMs: 3_000_000, repo: { ...repo, roleTimeoutMs: 90_000 } }).repo?.roleTimeoutMs, 90_000);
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
