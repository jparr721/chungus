import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BENCHMARK_DEFAULTS, decisionModels, loadBenchmarkSettings, parseBenchmarkSettings, withOverrides } from "../extensions/benchmark-settings.ts";

const setups = [{ id: "standard", mode: "pi-standard", config: "standard.json" }, { id: "task-driven", mode: "pi-task-driven" }];

test("benchmark settings state their defaults and resolve paths next to the settings file", () => {
  const settings = parseBenchmarkSettings({ release: "release", setups }, "/bench/settings.json");
  assert.deepEqual(settings, { file: "/bench/settings.json", release: "/bench/release", output: "/bench/runs",
    setups: [{ id: "standard", mode: "pi-standard", config: "/bench/standard.json" }, { id: "task-driven", mode: "pi-task-driven" }],
    attempts: 3, parallel: 12 });
  assert.deepEqual([BENCHMARK_DEFAULTS.attempts, BENCHMARK_DEFAULTS.parallel], [3, 12]);
  const explicit = parseBenchmarkSettings({ release: "/data/release", output: "~/runs", setups, attempts: 1, parallel: 2,
    tasks: ["a__b-1", "c__d-2"], review: "reviewed", cutoffs: { "fixture-lab/coder": "2026-05-18" } }, "/bench/settings.json");
  assert.deepEqual([explicit.release, explicit.output, explicit.attempts, explicit.parallel, explicit.tasks, explicit.review, explicit.cutoffs],
    ["/data/release", join(homedir(), "runs"), 1, 2, ["a__b-1", "c__d-2"], "/bench/reviewed", { "fixture-lab/coder": "2026-05-18" }]);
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
    [{ release: "r", setups, cutoffs: { "fixture-lab/coder": "May 2026" } }, /cutoff/],
    [{ release: "r", setups, cutoffs: { coder: "2026-05-18" } }, /provider\/model/],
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

test("benchmark settings load from the default file in Pi's folder or a named file", async t => {
  const root = await mkdtemp(join(tmpdir(), "chungus-benchmark-settings-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, BENCHMARK_DEFAULTS.file), JSON.stringify({ release: "default-release", setups }));
  await writeFile(join(root, "settings.json"), JSON.stringify({ release: "release", setups }));
  assert.equal((await loadBenchmarkSettings(root)).release, join(root, "default-release"));
  assert.equal((await loadBenchmarkSettings(root, "settings.json")).file, join(root, "settings.json"));
  assert.equal((await loadBenchmarkSettings("/elsewhere", join(root, "settings.json"))).release, join(root, "release"));
  await assert.rejects(loadBenchmarkSettings(root, "missing.json"), /No benchmark settings file at .*missing\.json/);
});

test("only setups whose Chungus settings use a model-backed decision policy report a decision model", async t => {
  const root = await mkdtemp(join(tmpdir(), "chungus-benchmark-decisions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "plain.json"), JSON.stringify({ research: { decision: { mode: "disabled" } } }));
  await writeFile(join(root, "ranked.json"), JSON.stringify({ research: { decision: { mode: "native-classifier",
    model: { provider: "fixture-decisions", id: "ranker" } } } }));
  await writeFile(join(root, "chat.json"), JSON.stringify({ research: { decision: { mode: "chat-json",
    model: { provider: "fixture-decisions", id: "ranker" } } } }));
  const settings = parseBenchmarkSettings({ release: "release", setups: [{ id: "none", mode: "pi-standard" },
    { id: "plain", mode: "pi-standard", config: "plain.json" }, { id: "ranked", mode: "pi-task-driven", config: "ranked.json" },
    { id: "ranked-again", mode: "pi-gvs5h", config: "ranked.json" }, { id: "chat", mode: "pi-gvs5h", config: "chat.json" }] },
    join(root, "settings.json"));
  assert.deepEqual(await decisionModels(settings), [{ mode: "native-classifier", provider: "fixture-decisions", id: "ranker" },
    { mode: "chat-json", provider: "fixture-decisions", id: "ranker" }]);
  assert.deepEqual(await decisionModels(withOverrides(settings, { setups: ["none", "plain"] })), []);
  await writeFile(join(root, "plain.json"), JSON.stringify({ research: { unknown: true } }));
  await assert.rejects(decisionModels(settings), /plain/);
});
