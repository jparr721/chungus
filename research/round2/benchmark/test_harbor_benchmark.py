"""Full-benchmark runner checks only; no trial, container or provider calls."""
import asyncio
import hashlib
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

from harbor_agent import ChungusPi, MODEL, PI_VERSION
from harbor.agents.installed.pi import Pi
from harbor_benchmark import DECISION_HOST, INFERENCE_HOST, control_config, summarize, trial_config, work_items
from inspect_swe_rebench import tree_digest

ROOT = Path(__file__).resolve().parents[3]


def plan_fixture(root):
    conditions = [
        {"id": "native-pi", "mode": "native-pi", "configFile": None, "configSha256": None, "decision": False},
        {"id": "pi-task-driven", "mode": "pi-task-driven", "configFile": "conditions/pi-task-driven.json", "decision": False},
        {"id": "entry", "mode": "pi-task-driven", "configFile": "conditions/entry.json", "decision": True},
    ]
    (root / "conditions").mkdir()
    for c in conditions[1:]:
        (root / c["configFile"]).write_text("{}")
        c["configSha256"] = hashlib.sha256(b"{}").hexdigest()
    tasks = [{"id": f"task-{i}", "baseCommit": str(i) * 40, "package": f"tasks/task-{i}/package"} for i in range(3)]
    for t in tasks:
        (root / t["package"]).mkdir(parents=True)
        t["taskTreeSha256"] = tree_digest(root / t["package"])
    return {"version": "fixture", "attempts": 2, "budgetCalls": None, "tasks": tasks, "conditions": conditions,
            "studies": [{"id": "versus-native-pi", "comparisons": [{"baseline": "native-pi", "condition": "entry"}]}]}


class RunnerTest(unittest.TestCase):
    def test_trial_configs_match_the_condition(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            plan = plan_fixture(root)
            native = trial_config(root, plan, plan["tasks"][0], plan["conditions"][0], 1)
            self.assertEqual(native.agent.import_path, "harbor_agent:NativePi")
            self.assertNotIn("max_turns", native.agent.kwargs)
            self.assertEqual(native.agent.extra_allowed_hosts, [])
            entry = trial_config(root, plan, plan["tasks"][1], plan["conditions"][2], 2)
            self.assertEqual(entry.agent.import_path, "harbor_agent:ChungusPi")
            kwargs = entry.agent.kwargs
            self.assertEqual((kwargs["task_id"], kwargs["base_commit"], kwargs["mode"], kwargs["condition"]),
                             ("task-1", "1" * 40, "pi-task-driven", "entry"))
            self.assertEqual(kwargs["decision_key_env"], "TYPESAFE_API_KEY")
            self.assertEqual(Path(kwargs["config_file"]), root / "conditions/entry.json")
            # An explicit list replaces Harbor's automatic inference host, so both must be named.
            self.assertEqual(entry.agent.extra_allowed_hosts, [INFERENCE_HOST, DECISION_HOST])
            for trial in (native, entry):
                self.assertEqual(trial.agent.model_name, MODEL)
                self.assertGreaterEqual(trial.agent.override_timeout_sec, 7 * 24 * 3600)
                self.assertGreaterEqual(trial.agent.override_setup_timeout_sec, 7 * 24 * 3600)
            # The task spec's verifier (3000 s) and build/start (1800 s) deadlines are lifted too, for
            # trials and controls alike: on one CPU a slow verifier must not turn into an error.
            for trial in (native, entry, control_config(root, plan["tasks"][0], "oracle")):
                self.assertGreaterEqual(trial.verifier.override_timeout_sec, 7 * 24 * 3600)
                self.assertGreaterEqual(trial.environment_build_timeout_multiplier * 1, 7 * 24 * 3600)
            self.assertNotEqual(native.trials_dir / native.trial_name, entry.trials_dir / entry.trial_name)

    def test_every_trial_and_control_has_a_run_unique_harbor_name(self):
        # Harbor names each trial's Docker Compose project "<trial_name>__env", so two trials running at once
        # with the same name (the same configuration on two tasks) would share and overwrite one environment.
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            plan = plan_fixture(root)
            names = [trial_config(root, plan, task, condition, attempt).trial_name
                     for task in plan["tasks"] for condition in plan["conditions"] for attempt in (1, 2)]
            names += [control_config(root, task, name).trial_name for task in plan["tasks"] for name in ("nop", "oracle")]
            self.assertEqual(len(names), len(set(name.lower() for name in names)))

    def test_work_interleaves_tasks_and_conditions_and_skips_settled_trials(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            plan = plan_fixture(root)
            items = list(work_items(root, plan, ["task-0", "task-2"]))
            self.assertEqual(len(items), 2 * 3 * 2)
            self.assertNotEqual(items[0][0]["id"], items[1][0]["id"], "consecutive trials use different tasks")
            self.assertNotEqual(items[0][1]["id"], items[1][1]["id"], "early trials exercise multiple conditions")
            self.assertEqual(len({(task["id"], condition["id"], attempt) for task, condition, attempt in items}), len(items))
            first = trial_config(root, plan, *items[0])
            (first.trials_dir / first.trial_name).mkdir(parents=True)
            (first.trials_dir / first.trial_name / "result.json").write_text("{}")
            self.assertEqual(len(list(work_items(root, plan, ["task-0", "task-2"]))), 2 * 3 * 2 - 1)

    def test_resume_counts_and_reschedules_only_interrupted_trials(self):
        from harbor_benchmark import resume_plan, run_live

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            plan = {**plan_fixture(root), "parallel": 9, "implementationSha256": "frozen"}
            (root / "plan.json").write_text(json.dumps(plan))
            (root / "controls.json").write_text(json.dumps({"task-0": {"eligible": True}}))
            items = list(work_items(root, plan, ["task-0"]))
            finished, partial, cancelled = [trial_config(root, plan, *item) for item in items[:3]]
            finished_dir = finished.trials_dir / finished.trial_name
            partial_dir = partial.trials_dir / partial.trial_name
            cancelled_dir = cancelled.trials_dir / cancelled.trial_name
            for path in (finished_dir, partial_dir, cancelled_dir):
                path.mkdir(parents=True)
                (path / "log").write_text("original")
            (finished_dir / "result.json").write_text("{}")
            (cancelled_dir / "result.json").write_text('{"exception_info": {"exception_type": "CancelledError"}}')

            async def check_pending(configs, parallel, _done):
                self.assertEqual(parallel, 9)
                self.assertEqual([item for _, item in configs], items[1:])
                self.assertTrue((finished_dir / "result.json").is_file())
                self.assertFalse(partial_dir.exists())
                self.assertFalse(cancelled_dir.exists())
                self.assertEqual(len(list(root.glob("trials/*/*.interrupted-*/log"))), 2)

            with mock.patch("harbor_benchmark.implementation_identity", return_value="frozen"), \
                 mock.patch.dict(os.environ, {"OPENAI_API_KEY": "fixture", "TYPESAFE_API_KEY": "fixture"}), \
                 mock.patch("harbor_benchmark.require_docker"), mock.patch("harbor_benchmark.collect"), \
                 mock.patch("harbor_benchmark.write_report"), mock.patch("harbor_benchmark.run_trials", side_effect=check_pending):
                self.assertEqual(resume_plan(root), {"version": "fixture", "parallel": 9, "remaining": 5})
                self.assertTrue(partial_dir.is_dir(), "preflight does not mutate trial artifacts")
                asyncio.run(run_live(root, 9))
            with mock.patch("harbor_benchmark.implementation_identity", return_value="changed"):
                with self.assertRaisesRegex(ValueError, "implementation changed"):
                    resume_plan(root)

    def test_resume_and_live_refuse_mixed_frozen_inputs(self):
        from harbor_benchmark import resume_plan, run_live

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            plan = {**plan_fixture(root), "parallel": 9, "implementationSha256": "frozen"}
            (root / "plan.json").write_text(json.dumps(plan))
            (root / "controls.json").write_text(json.dumps({"task-0": {"eligible": True}}))
            config = root / plan["conditions"][1]["configFile"]
            with mock.patch("harbor_benchmark.implementation_identity", return_value="frozen"), \
                 mock.patch("harbor_benchmark.require_docker"), mock.patch("harbor_benchmark.run_trials") as trials:
                config.write_text('{"modified": true}')
                with self.assertRaisesRegex(ValueError, "Frozen condition changed: pi-task-driven"):
                    resume_plan(root)
                config.write_text("{}")
                self.assertEqual(resume_plan(root)["remaining"], 6)
                (root / plan["tasks"][0]["package"] / "modified").write_text("changed")
                with self.assertRaisesRegex(ValueError, "Frozen task package changed: task-0"):
                    asyncio.run(run_live(root, 9))
                trials.assert_not_called()

    def test_resume_preflight_accepts_an_interrupted_control_phase(self):
        from harbor_benchmark import resume_plan

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            plan = {**plan_fixture(root), "parallel": 4, "implementationSha256": "frozen"}
            (root / "plan.json").write_text(json.dumps(plan))
            with mock.patch("harbor_benchmark.implementation_identity", return_value="frozen"):
                self.assertEqual(resume_plan(root), {"version": "fixture", "parallel": 4, "remaining": 18,
                                                    "controlsPending": True})
            self.assertFalse((root / "controls.json").exists())

    def test_map_lookup_uses_the_pi_cache_path_for_namespaced_model_ids(self):
        from harbor_benchmark import map_inputs

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            commit = "a" * 40
            filename = "openrouter__anthropic%2Fclaude-sonnet-5.jsonl"
            path = root / "o__r" / commit / filename
            path.parent.mkdir(parents=True)
            path.write_text("fixture")
            scope = {"tasks": [{"id": "task"}]}
            inventory = {"task": {"repository": "o/r", "baseCommit": commit}}
            sources, paths = map_inputs(scope, inventory, {"builder": "openrouter/anthropic/claude-sonnet-5"}, root)
            self.assertEqual(paths["task"], f"maps/o__r/{commit}/{filename}")
            self.assertEqual(sources[paths["task"]]["source"], str(path.resolve()))

    def test_prepare_refuses_to_freeze_a_missing_map_before_creating_a_run(self):
        from harbor_benchmark import prepare

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            task = {"id": "fixture__repo-7", "scope": "fixture"}
            scope = {"tasks": [task], "dataset": "fixture", "revision": "fixture"}
            inventory = {task["id"]: {"repository": "fixture/repo", "baseCommit": "a" * 40}}
            with mock.patch("harbor_benchmark.load_scope", return_value=scope), \
                 mock.patch("harbor_benchmark.validate_source", return_value=inventory), \
                 mock.patch("harbor_benchmark.derived_package") as derive:
                with self.assertRaisesRegex(ValueError, "Missing System Control map for fixture__repo-7"):
                    prepare(root / "release", root / "run", "fixture", 1, parallel=1,
                            system_control={"builder": "openai/map"}, maps_dir=root / "maps")
                self.assertFalse((root / "run").exists())
                derive.assert_not_called()

    def test_prepare_freezes_one_shared_map_and_keeps_the_approved_bytes(self):
        from harbor_benchmark import load_plan, prepare

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            commit = "a" * 40
            scope = {"tasks": [{"id": "fixture__repo-7", "scope": "fixture"}, {"id": "fixture__repo-8", "scope": "fixture"}],
                     "dataset": "fixture", "revision": "fixture"}
            inventory = {task["id"]: {"repository": "fixture/repo", "baseCommit": commit} for task in scope["tasks"]}
            source = root / f"cache/fixture__repo/{commit}/openai__map.jsonl"
            source.parent.mkdir(parents=True)
            source.write_bytes(b"validated map bytes")
            expected = "maps/" + source.relative_to(root / "cache").as_posix()
            digest = hashlib.sha256(source.read_bytes()).hexdigest()
            control = {"builder": "openai/map", "variant": "plain"}

            def generate(settings, sources):
                self.assertEqual(settings, control)
                self.assertEqual(sources, [{"source": str(source.resolve()), "task": "fixture__repo-7", "file": expected,
                                            "repository": "fixture/repo", "commit": commit}])
                return {"maps": [{"file": expected, "sha256": digest, "buildCostUsd": 1.25}], "studies": [],
                        "conditions": [{"id": "pi-standard-map", "mode": "pi-standard", "systemControl": control,
                                        "config": {"research": {"decision": {"mode": "native-classifier"}}}}]}

            def derive(_release, package, task):
                package.mkdir()
                return SimpleNamespace(name=task["id"]), "fixture-checksum"

            with mock.patch("harbor_benchmark.load_scope", return_value=scope), \
                 mock.patch("harbor_benchmark.validate_source", return_value=inventory), \
                 mock.patch("harbor_benchmark.base_identity", return_value="fixture-binary-identity"), \
                 mock.patch("harbor_benchmark.derived_package", side_effect=derive), \
                 mock.patch("harbor_benchmark.generate_conditions", side_effect=generate):
                output = root / "run"
                plan = prepare(root / "release", output, "fixture", 2, parallel=1, system_control=control, maps_dir=root / "cache")
                self.assertEqual([task["mapFile"] for task in plan["tasks"]], [expected, expected])
                self.assertEqual(len(plan["maps"]), 1)
                source.write_bytes(b"changed outside the run")
                self.assertEqual((output / expected).read_bytes(), b"validated map bytes")
                self.assertEqual(load_plan(output), plan)

    def test_frozen_map_is_used_only_by_its_condition_and_changes_identity(self):
        from harbor_benchmark import implementation_identity, load_plan

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            plan = plan_fixture(root)
            (root / "maps").mkdir()
            base_map = root / "maps/frozen.jsonl"
            base_map.write_bytes(b"initial map bytes")
            digest = hashlib.sha256(base_map.read_bytes()).hexdigest()
            plan["maps"] = [{"file": "maps/frozen.jsonl", "sha256": digest, "buildCostUsd": 0.75}]
            plan["tasks"][0]["mapFile"] = "maps/frozen.jsonl"
            plan["conditions"][2]["systemControl"] = {"builder": "none", "variant": "plain"}
            main = mock.patch("harbor_benchmark.base_identity", return_value="fixture-binary-identity")
            with main:
                plan["implementationSha256"] = implementation_identity(ROOT, {"maps/frozen.jsonl": digest})
                (root / "plan.json").write_text(json.dumps(plan))
                self.assertEqual(load_plan(root), plan)
                base = trial_config(root, plan, plan["tasks"][0], plan["conditions"][1], 1)
                self.assertNotIn("map_file", base.agent.kwargs)
                mapped = trial_config(root, plan, plan["tasks"][0], plan["conditions"][2], 1)
                self.assertEqual(Path(mapped.agent.kwargs["map_file"]), base_map)
                self.assertEqual(mapped.agent.kwargs["map_sha256"], digest)
                base_map.write_bytes(b"changed map bytes")
                changed = hashlib.sha256(base_map.read_bytes()).hexdigest()
                self.assertNotEqual(implementation_identity(ROOT, {"maps/frozen.jsonl": changed}),
                                    plan["implementationSha256"])
                with self.assertRaisesRegex(ValueError, "Frozen System Control map changed"):
                    load_plan(root)

    def test_summary_keeps_shared_map_build_cost_separate_from_trial_costs(self):
        plan = {"conditions": [{"id": "ordinary"}, {"id": "first-map", "systemControl": {"builder": "fixture/build"}},
                               {"id": "second-map", "systemControl": {"builder": "fixture/build"}}], "studies": [],
                "tasks": [{"id": "first", "mapFile": "maps/one.jsonl"}, {"id": "second", "mapFile": "maps/one.jsonl"},
                          {"id": "third", "mapFile": "maps/two.jsonl"}],
                "maps": [{"file": "maps/one.jsonl", "buildCostUsd": 0.125}, {"file": "maps/two.jsonl", "buildCostUsd": 0.250}]}
        row = {"task": "first", "condition": "first-map", "attempt": 1, "reward": 1, "costUsd": 0.01,
               "inputTokens": 1, "outputTokens": 2, "agentSec": 3}
        summary = summarize(plan, [row])
        self.assertEqual(summary["mapBuildCostUsd"], 0.375)
        self.assertEqual(summary["conditions"]["first-map"]["mapBuildCostUsd"], 0.375)
        self.assertEqual(summary["conditions"]["first-map"]["meanCostUsd"], 0.01)
        self.assertEqual(summary["conditions"]["second-map"]["mapBuildCostUsd"], 0.375)
        self.assertIsNone(summary["conditions"]["ordinary"]["mapBuildCostUsd"])
        plan["maps"][1]["buildCostUsd"] = None
        self.assertIsNone(summarize(plan, [row])["mapBuildCostUsd"])

    def test_summary_deduplicates_receipts_across_snapshots(self):
        shared = {"id": "shared", "knownUsd": 0.125, "unknownCostCalls": 0}
        separate = {"id": "fresh", "knownUsd": 0.125, "unknownCostCalls": 0}
        maps = [{"file": "first.jsonl", "buildCostUsd": 0.125, "buildReceipts": [shared]},
                {"file": "second.jsonl", "buildCostUsd": 0.250, "buildReceipts": [shared, separate]},
                {"file": "legacy.jsonl", "buildCostUsd": 0.250}]
        plan = {"conditions": [], "studies": [], "maps": maps}
        self.assertEqual(summarize(plan, [])["mapBuildCostUsd"], 0.500)
        separate["unknownCostCalls"] = 1
        summary = summarize(plan, [])
        self.assertIsNone(summary["mapBuildCostUsd"])
        self.assertEqual(summary["knownMapBuildUsd"], 0.500)

    def test_summary_counts_solved_failed_and_errors_per_condition(self):
        rows = [
            {"task": "a", "condition": "native-pi", "attempt": 1, "reward": 1, "error": None, "costUsd": 0.01, "inputTokens": 10, "outputTokens": 2, "agentSec": 5},
            {"task": "a", "condition": "entry", "attempt": 1, "reward": 0, "error": None, "costUsd": 0.03, "inputTokens": 30, "outputTokens": 6, "agentSec": 9},
            {"task": "b", "condition": "native-pi", "attempt": 1, "reward": 0, "error": None, "costUsd": 0.02, "inputTokens": 20, "outputTokens": 4, "agentSec": 6},
            {"task": "b", "condition": "entry", "attempt": 1, "reward": None, "error": "AgentAuthenticationError", "costUsd": None, "inputTokens": None, "outputTokens": None, "agentSec": None},
        ]
        plan = {"conditions": [{"id": "native-pi"}, {"id": "entry"}],
                "studies": [{"id": "versus-native-pi", "comparisons": [{"baseline": "native-pi", "condition": "entry"}]}]}
        summary = summarize(plan, rows)
        native, entry = summary["conditions"]["native-pi"], summary["conditions"]["entry"]
        self.assertEqual((native["solved"], native["failed"], native["errors"]), (1, 1, 0))
        self.assertEqual((entry["solved"], entry["failed"], entry["errors"]), (0, 1, 1))
        self.assertAlmostEqual(native["solveRate"], 0.5)
        self.assertAlmostEqual(entry["meanCostUsd"], 0.03)
        self.assertIsNone(native["decisions"], "standalone Pi makes no decisions")
        self.assertIsNone(native["decisionsByPurpose"])

        decided = [
            {**rows[1], "decisions": {"model": 7, "cache": 2}, "decisionsByPurpose": {"entry_route": {"model": 7, "cache": 2}}},
            {**rows[1], "attempt": 2, "decisions": {"model": 1, "context_window": 1},
             "decisionsByPurpose": {"entry_route": {"model": 1, "context_window": 1}}},
        ]
        totals = summarize(plan, rows[:1] + decided)["conditions"]["entry"]
        self.assertEqual(totals["decisions"], {"model": 8, "cache": 2, "context_window": 1})
        self.assertEqual(totals["decisionsByPurpose"], {"entry_route": totals["decisions"]})
        comparison = summary["studies"][0]["comparisons"][0]
        self.assertEqual(comparison["pairedTrials"], 1, "only trials graded for both configurations are compared")
        self.assertAlmostEqual(comparison["solveRateDifference"], -1.0)


def sha256(text):
    return hashlib.sha256(text.encode()).hexdigest()


class ChungusAgentTest(unittest.TestCase):
    def run_reviewed(self, instruction, **row):
        """Run the agent on a reviewed cohort task, its row updated with `row`; return its exec calls and uploads."""
        with tempfile.TemporaryDirectory() as directory, mock.patch.dict(os.environ, {"OPENAI_API_KEY": "fixture-openai", "TYPESAFE_API_KEY": "fixture-typesafe", "OTHER_SECRET": "x"}):
            config = Path(directory) / "entry.json"
            config.write_text('{"research": {}}')
            agent = ChungusPi(logs_dir=Path(directory) / "logs", model_name=MODEL, version=PI_VERSION, reasoning_effort="medium",
                              package_root=ROOT, version_label="fixture", calls=None, task_id="vuejs__core-14877", base_commit="b" * 40,
                              mode="pi-gvs5h", condition="entry", config_file=config, decision_key_env="TYPESAFE_API_KEY")
            agent.task = {**agent.task, **row}
            calls, uploads = [], []

            async def exec_as_agent(_self, _environment, command, cwd=None, env=None, **_kwargs):
                calls.append((command, env))
                return SimpleNamespace(stdout="/repo\n" if "show-toplevel" in command else "b" * 40 + "\n")

            async def upload(_self, _environment, content, remote_path, filename):
                uploads.append((remote_path, content))

            with mock.patch.object(ChungusPi, "exec_as_agent", exec_as_agent), mock.patch.object(ChungusPi, "_upload_config_text", upload):
                asyncio.run(agent.run(instruction, SimpleNamespace(), None))
        return calls, uploads

    def test_any_reviewed_task_mode_and_configuration_with_only_the_decision_key_forwarded(self):
        calls, uploads = self.run_reviewed("x", instructionSha256=sha256("x"))
        run, env = next((command, env) for command, env in calls if "harbor-diagnostic.js" in command)
        for expected in ("--task-id vuejs__core-14877", "--base " + "b" * 40, "--mode pi-gvs5h", "--condition entry",
                         "--config /tmp/chungus-diagnostic/condition.json"):
            self.assertIn(expected, run)
        self.assertNotIn("--calls", run)
        self.assertEqual(env["TYPESAFE_API_KEY"], "fixture-typesafe")
        self.assertNotIn("OTHER_SECRET", env)
        self.assertIn(("/tmp/chungus-diagnostic/condition.json", '{"research": {}}'), uploads)
        self.assertIn(("/tmp/chungus-diagnostic/task.md", "x"), uploads)
        # Like standalone Pi's edits, the candidate lands in the working tree Harbor prepared, not the index.
        apply = next(command for command, _ in calls if "git apply" in command)
        self.assertRegex(apply, r'^test "\$\(git rev-parse --verify HEAD\)" = b{40} && '
                                r"if test -s (\S+); then git apply --check -- \1 && git apply -- \1; fi$")

    def test_map_bytes_are_staged_in_install_and_map_flag_is_given_to_the_runner(self):
        instruction = "fixture instruction"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for relative in ("package.json", "configs/research.json", "research/round2/benchmark/swe-rebench-control-cohort.json"):
                target = root / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes((ROOT / relative).read_bytes())
            (root / "dist/src").mkdir(parents=True)
            (root / "dist/src/harbor-bun.lock").write_text("frozen")
            config = root / "condition.json"
            config.write_text('{"research": {"systemControl": {"localize": true}}}')
            base_map = root / "map.jsonl"
            base_map.write_bytes(b"verified map data\n")
            agent = ChungusPi(logs_dir=root / "logs", model_name=MODEL, version=PI_VERSION, reasoning_effort="medium",
                package_root=root, version_label="fixture", calls=None, task_id="vuejs__core-14877", base_commit="b" * 40,
                mode="pi-standard", condition="pi-standard-map", config_file=config, map_file=base_map,
                map_sha256=hashlib.sha256(base_map.read_bytes()).hexdigest())
            agent.task = {**agent.task, "instructionSha256": sha256(instruction)}
            exec_calls = []

            async def execute(_self, _environment, command, cwd=None, env=None, **_kwargs):
                exec_calls.append(command)
                return SimpleNamespace(stdout="/repo\n" if "show-toplevel" in command else "b" * 40 + "\n")

            async def upload_dir(stage, remote):
                self.assertEqual(remote, "/tmp/chungus-diagnostic")
                self.assertEqual((stage / "map.jsonl").read_bytes(), base_map.read_bytes())

            environment = SimpleNamespace(upload_dir=upload_dir, default_user=None)
            with mock.patch.object(ChungusPi, "exec_as_agent", execute), \
                 mock.patch.object(Pi, "install", new_callable=mock.AsyncMock), \
                 mock.patch.object(ChungusPi, "_upload_config_text", new_callable=mock.AsyncMock):
                asyncio.run(agent.install(environment))
                asyncio.run(agent.run(instruction, environment, None))
            command = next(value for value in exec_calls if "harbor-diagnostic.js" in value)
            self.assertIn("--map /tmp/chungus-diagnostic/map.jsonl", command)
            self.assertIn("--map-sha256 " + hashlib.sha256(base_map.read_bytes()).hexdigest(), command)

    def test_the_instruction_harbor_passes_is_checked_not_the_raw_task_file(self):
        instruction = "line one\nline two\n"
        row = {"statementSha256": sha256(instruction.replace("\n", "\r\n")), "instructionSha256": sha256(instruction)}
        calls, _ = self.run_reviewed(instruction, **row)
        self.assertTrue(any("harbor-diagnostic.js" in command for command, _ in calls))
        with self.assertRaisesRegex(ValueError, "^Instruction differs from the reviewed task statement$"):
            self.run_reviewed(instruction.replace("\n", "\r\n"), **row)


if __name__ == "__main__":
    unittest.main()
