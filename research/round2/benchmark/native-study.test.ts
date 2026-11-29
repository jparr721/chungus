import assert from "node:assert/strict";
import test from "node:test";
import { buildStudies } from "./study.mjs";
import { parseConfig } from "../../../src/config.ts";
import { validateManagerComparison } from "./run.ts";

type Condition = Parameters<typeof validateManagerComparison>[0][number] & { config: unknown };

const base = { maxCalls: 24, maxTokens: 200000, maxCostUsd: 2, sandbox: { image: `local@sha256:${"a".repeat(64)}` },
  repo: { allowedPaths: ["src"], checks: [{ id: "public", argv: ["test-runner"], timeoutMs: 60000 }] } };
const model = { provider: "example", id: "decision-model", thinkingLevel: "low" };

test("every generated repository treatment is accepted by native Chungus config parser", () => {
  const groups = buildStudies(base, "swe", { decisionModel: model, managerModel: model, effortLevels: ["low", "medium"] });
  for (const group of groups) {
    const parsed = group.conditions.map((c: Condition) => parseConfig(c.config));
    assert.equal(validateManagerComparison(group.conditions, parsed), group.id === "manager-model");
  }
});

test("manager comparison cannot alter worker models, budgets or schedule", () => {
  const group = buildStudies(base, "swe", { managerModel: model }).find(g => g.id === "manager-model")!;
  const configs = group.conditions.map((c: Condition) => parseConfig(c.config));
  assert.equal(validateManagerComparison(group.conditions, configs), true);
  const changed = parseConfig({ ...group.conditions[1]!.config, maxCalls: 23 });
  assert.throws(() => validateManagerComparison(group.conditions, [configs[0]!, changed]), /differ only/);
  const other = parseConfig({ ...group.conditions[1]!.config, models: { roles: { worker: model } } });
  assert.throws(() => validateManagerComparison(group.conditions, [configs[0]!, other]), /only in the paired/);
});
