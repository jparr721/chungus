import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BENCHMARK_DEFAULTS, loadBenchmarkSettings, parseBenchmarkSettings, withOverrides } from "../extensions/benchmark-settings.ts";

const setups = [{ id: "standard", mode: "pi-standard", config: "standard.json" }, { id: "task-driven", mode: "pi-task-driven" }];

test("benchmark settings state their defaults and resolve paths next to the settings file", () => {
  const settings = parseBenchmarkSettings({ release: "release", setups }, "/bench/settings.json");
  assert.deepEqual(settings, { file: "/bench/settings.json", release: "/bench/release", output: "/bench/runs",
    setups: [{ id: "standard", mode: "pi-standard", config: "/bench/standard.json" }, { id: "task-driven", mode: "pi-task-driven" }],
    attempts: 3, parallel: 12 });
  assert.deepEqual([BENCHMARK_DEFAULTS.attempts, BENCHMARK_DEFAULTS.parallel], [3, 12]);
  const explicit = parseBenchmarkSettings({ release: "/data/release", output: "~/runs", setups, attempts: 1, parallel: 2,
    tasks: ["a__b-1", "c__d-2"] }, "/bench/settings.json");
  assert.deepEqual([explicit.release, explicit.output, explicit.attempts, explicit.parallel, explicit.tasks],
    ["/data/release", join(homedir(), "runs"), 1, 2, ["a__b-1", "c__d-2"]]);
});

test("benchmark settings reject missing, duplicate or invalid entries", () => {
  const file = "/bench/settings.json";
  for (const [raw, pattern] of [
    [{ setups }, /release/],
    [{ release: "r" }, /setups/],
    [{ release: "r", setups: [] }, /setups/],
    [{ release: "r", setups: [setups[0], setups[0]] }, /Duplicate setup/],
    [{ release: "r", setups: [{ id: "../x", mode: "pi-standard" }] }, /setup ID/],
    [{ release: "r", setups, attempts: 0 }, /attempts/],
    [{ release: "r", setups, parallel: 1.5 }, /parallel/],
    [{ release: "r", setups, tasks: ["a", "a"] }, /Duplicate task/],
    [{ release: "r", setups, tasks: [] }, /tasks/],
    [{ release: "r", setups, mapBuilder: "none" }, /mapBuilder/],
  ] as const) assert.throws(() => parseBenchmarkSettings(raw, file), pattern);
});

test("command flags override the settings file's setups, attempts, parallelism, release and task filter", () => {
  const settings = parseBenchmarkSettings({ release: "release", setups, tasks: ["a"] }, "/bench/settings.json");
  assert.deepEqual(withOverrides(settings, {}), settings);
  const chosen = withOverrides(settings, { setups: ["task-driven"], attempts: 1, parallel: 4, release: "/other/release", tasks: ["b", "c"] });
  assert.deepEqual([chosen.setups.map(setup => setup.id), chosen.attempts, chosen.parallel, chosen.release, chosen.tasks],
    [["task-driven"], 1, 4, "/other/release", ["b", "c"]]);
  assert.throws(() => withOverrides(settings, { setups: ["missing"] }), /not in the benchmark settings/);
  assert.throws(() => withOverrides(settings, { attempts: 0 }), /attempts/);
});

test("benchmark settings load from a file", async t => {
  const root = await mkdtemp(join(tmpdir(), "chungus-benchmark-settings-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "settings.json");
  await writeFile(file, JSON.stringify({ release: "release", setups }));
  assert.equal((await loadBenchmarkSettings(file)).release, join(root, "release"));
  await assert.rejects(loadBenchmarkSettings(join(root, "missing.json")), /No benchmark settings file at .*missing\.json/);
});
