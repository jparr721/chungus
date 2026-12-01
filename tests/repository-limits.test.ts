import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { benchmarkConfig, diagnosticConfig } from "../src/harbor-diagnostic.ts";
import { ModelProtocolError } from "../src/model-protocol.ts";
import { parseGvs5hTasks } from "../src/pi/repository.ts";

test("GVS5H-shaped repository planning keeps the first twelve tasks, like the reference, instead of failing", () => {
  const tasks = Array.from({ length: 15 }, (_, i) => `task ${i} ${"x".repeat(600)}`);
  const parsed = parseGvs5hTasks({ tasks });
  assert.equal(parsed.length, 12);
  assert.equal(parsed[0], tasks[0], "the reference has no per-task length cap");
  assert.throws(() => parseGvs5hTasks({ tasks: ["ok", " "] }), ModelProtocolError);
});

test("the paired diagnostic runs plain Chungus with no call, round or time cap and no context treatments", () => {
  const research = JSON.parse(readFileSync(new URL("../configs/research.json", import.meta.url), "utf8"));
  const config = diagnosticConfig(research, "/fixture/runs");
  assert.equal(config.maxCalls, undefined);
  assert.equal(config.maxRounds, undefined);
  assert.equal(config.timeoutMs, undefined);
  assert.equal(config.research?.context, undefined, "no handoff selection or tool-output masking");
  assert.equal(config.research?.scheduler.order, research.research.scheduler.order);
  assert.deepEqual(config.repo?.checks, []);
  assert.equal(diagnosticConfig(research, "/fixture/runs", 50).maxCalls, 50);
});

test("a benchmark condition runs on the whole repository with Luna and keeps its own research settings", () => {
  const condition = { singleReview: true, research: { scheduler: { order: "decision" },
    decision: { mode: "native-classifier", model: { provider: "typesafe", id: "jev-latest" }, maxCalls: 12, threshold: 0.6 } } };
  const config = benchmarkConfig(condition, "/fixture/runs");
  assert.deepEqual(config.repo?.allowedPaths, ["*"]);
  assert.deepEqual(config.repo?.protectedPaths, []);
  assert.deepEqual(config.repo?.checks, []);
  assert.deepEqual(config.models?.default, { provider: "openai", id: "gpt-6-luna", thinkingLevel: "medium" });
  assert.deepEqual(config.research?.decision.model, { provider: "typesafe", id: "jev-latest" });
  assert.equal(config.maxCalls, undefined);
  assert.equal(benchmarkConfig(condition, "/fixture/runs", 30).maxCalls, 30);
  assert.deepEqual(diagnosticConfig({}, "/fixture/runs").repo?.allowedPaths, ["*"]);
});
