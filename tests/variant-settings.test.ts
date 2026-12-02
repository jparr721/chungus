// The research variants as ordinary settings files (research/round2/benchmark/settings/*.json): each loads
// through the normal config loader, states every value, and matches what study.mjs generated on 2026-12-02.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { getSupportedThinkingLevels, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { loadConfig, parseConfig } from "../src/config.ts";
import { buildStudies } from "../research/round2/benchmark/study.mjs";

const directory = join(import.meta.dirname, "..", "research", "round2", "benchmark", "settings");
const files = (await readdir(directory)).filter((name) => name.endsWith(".json")).sort();
const variants = files.map((name) => name.slice(0, -".json".length)).sort();
const schedulerFields = ["order", "manager", "managerRetries", "finalizer", "earlyStop", "entryRouting", "effort", "effortLevels"];
const contextFields = ["selection", "maxChars", "compaction", "observationChars", "recentObservations", "retrieve", "retrievalLimit", "minScore"];

test("every research variant settings file loads through loadConfig with every value explicit", async () => {
  assert.equal(files.length, 18);
  for (const name of files) {
    const path = join(directory, name);
    const raw = JSON.parse(await readFile(path, "utf8")) as Record<string, any>;
    const config = await loadConfig(path);
    // Nothing falls back to a src/config.ts default: the loaded research policy is exactly the file's.
    assert.deepEqual(config.research, raw.research, name);
    assert.deepEqual(Object.keys(raw.research.scheduler).sort(), [...schedulerFields].sort(), name);
    assert.deepEqual(Object.keys(raw.research.context).sort(), [...contextFields].sort(), name);
    assert.equal(typeof raw.research.rollback, "boolean", name);
    assert.ok(typeof raw.research.decision.mode === "string" && typeof raw.research.decision.threshold === "number", name);
    // The repository, sandbox, models, budgets and System Control map come from the user's own setup.
    assert.deepEqual(Object.keys(raw).sort(), ["publicSamplePolicy", "research", "singleReview"], name);
    assert.equal(raw.research.systemControl, undefined, name);
  }
});

test("the settings files are exactly the non-map research variants study.mjs generates (2026-12-02)", async () => {
  // The benchmark's own condition settings (research/round2/benchmark/harbor_benchmark.py, CONDITION_SETTINGS):
  // Jev through the native classifier, and adaptive effort over Luna's levels from Pi's offline catalog.
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null,
    allowModelNetwork: false, refreshOnCreate: false });
  const luna = new ModelRegistry(runtime).find("openai", "gpt-6-luna");
  assert.ok(luna, "Luna is in Pi's built-in catalog");
  const settings = { decisionModel: { provider: "typesafe", id: "jev-latest" }, decisionMode: "native-classifier",
    effortLevels: getSupportedThinkingLevels(luna) };
  // The local study path (public checks) also generates the check-dependent no-finalizer and early-stop variants.
  const local = { maxCostUsd: 1, sandbox: { image: `local@sha256:${"a".repeat(64)}` },
    repo: { allowedPaths: ["src"], checks: [{ id: "public", argv: ["test-runner"] }] } };
  const generated = new Map<string, unknown>();
  for (const group of buildStudies(local, "swe", settings)) for (const condition of group.conditions) {
    // The capability study runs the control ("full") in each mode; a mode is not a settings variant.
    if (condition.id === condition.mode) continue;
    const { maxCostUsd: _cost, sandbox: _sandbox, repo: _repo, ...config } = condition.config;
    generated.set(condition.id, config);
  }
  // The raw-code study's decision-selection keeps compaction off; it is kept under its own name.
  for (const group of buildStudies({ maxCostUsd: 1 }, "lcb", settings, { localChecks: false })) for (const condition of group.conditions) {
    if (condition.id !== "decision-selection") continue;
    const { maxCostUsd: _cost, ...config } = condition.config;
    generated.set("decision-selection-unmasked", config);
  }
  assert.deepEqual([...generated.keys()].sort(), variants);
  for (const [id, config] of generated) assert.deepEqual(await loadConfig(join(directory, `${id}.json`)), parseConfig(config), id);
});

test("the settings README describes every settings file", async () => {
  const readme = await readFile(join(directory, "README.md"), "utf8");
  for (const name of files) assert.match(readme, new RegExp(`^\\| \`${name.replace(".", "\\.")}\` \\|`, "m"), name);
});
