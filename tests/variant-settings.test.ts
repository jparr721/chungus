// The research variants as ordinary settings files (research/round2/benchmark/settings/*.json): each loads
// through the normal config loader and states every value. These files are the one list of variants.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.ts";

const directory = join(import.meta.dirname, "..", "research", "round2", "benchmark", "settings");
const files = (await readdir(directory)).filter((name) => name.endsWith(".json")).sort();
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

test("the settings README describes every settings file", async () => {
  const readme = await readFile(join(directory, "README.md"), "utf8");
  for (const name of files) assert.match(readme, new RegExp(`^\\| \`${name.replace(".", "\\.")}\` \\|`, "m"), name);
});
