"""Full-benchmark runner checks only; no trial, container or provider calls."""
import asyncio
import hashlib
import json
import os
from pathlib import Path
import subprocess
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
    return {"version": "fixture", "runNamespace": "123456789abc", "attempts": 2, "budgetCalls": None,
            "tasks": tasks, "conditions": conditions,
            "studies": [{"id": "versus-native-pi", "comparisons": [{"baseline": "native-pi", "condition": "entry"}]}]}


def write_control_fixture(root, plan):
    controls = {task["id"]: {"nop": 0, "oracle": 0, "eligible": False} for task in plan["tasks"]}
    controls["task-0"] = {"nop": 0, "oracle": 1, "eligible": True}
    (root / "controls.json").write_text(json.dumps(controls))


class RunnerTest(unittest.TestCase):
    def test_verifier_zero_after_chungus_abort_does_not_hide_the_failure(self):
        from harbor_benchmark import retry_candidates
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            plan = plan_fixture(root)
            task, condition = plan["tasks"][0], plan["conditions"][2]
            task.update(taskChecksum="a"*64, taskName=task["id"], repository="fixture/repo")
            condition["systemControl"] = {"builder": "openai/gpt-6-luna"}
            config = trial_config(root, plan, task, condition, 2)
            trial = config.trials_dir / config.trial_name
            agent = trial / "agent"
            agent.mkdir(parents=True)
            events = [{"type": "inference_start", "id": "i", "role": "system-control:build"},
                      {"type": "inference_end", "id": "i", "transportFailure": False}, {"type": "run_end", "state": "infra_error"}]
            (agent / "chungus-events.jsonl").write_text("".join(json.dumps(e) + "\n" for e in events))
            result = {"finished_at": "2026-12-01", "trial_name": config.trial_name, "task_checksum": task["taskChecksum"],
                      "task_name": task["taskName"], "agent_info": {"name": "chungus-pi-diagnostic"}, "reward_valid": True,
                      "verifier_result": {"rewards": {"reward": 0.0}}, "exception_info": {"exception_type": "NonZeroAgentExitCodeError",
                      "exception_message": "Chungus did not settle a diagnostic attempt (infra_error: System Control batch [x.go]: symbols must be a nonempty string)"}}
            receipt = trial / "result.json"
            receipt.write_text(json.dumps(result))
            controls = {t["id"]: {"eligible": t == task} for t in plan["tasks"]}
            self.assertEqual([(i["task"], i["condition"], i["attempt"]) for i in retry_candidates(root, plan, controls)],
                             [(task["id"], condition["id"], 2)])
            for change in ({"exception_info": None}, {"finished_at": None}, {"verifier_result": {"rewards": {"reward": 1.0}}}):
                receipt.write_text(json.dumps({**result, **change}))
                self.assertEqual(retry_candidates(root, plan, controls), [])

    def test_only_confirmed_chungus_faults_qualify_for_a_retry(self):
        from harbor_benchmark import confirmed_fault
        prefix = "Chungus did not settle a diagnostic attempt (infra_error: "
        map_failure = "System Control batch [file.go]: system-control:build returned invalid JSON"
        overflow = 'Decision model request failed: System One API error (400): {"detail":{"error_type":"max_tokens_exceeded"}}'
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "events.jsonl"
            def evidence(role, detail, state="infra_error"):
                events = [{"type": "inference_start", "id": "i", "role": role},
                          {"type": "inference_end", "id": "i", "errorMessage": detail},
                          {"type": "run_end", "state": state}]
                path.write_text("".join(json.dumps(e) + "\n" for e in events))
            def classify(message, error_type="NonZeroAgentExitCodeError"):
                return confirmed_fault({"exception_type": error_type, "exception_message": prefix + message + ")"}, path)
            evidence("system-control:build", None)
            self.assertEqual(classify(map_failure), "map-description")
            self.assertIsNone(classify(map_failure, "RuntimeError"))
            self.assertIsNone(classify("unrelated provider or Docker failure"))
            self.assertIsNone(confirmed_fault(None, path))
            evidence("system-control:build", None, "completed")
            self.assertIsNone(classify(map_failure))
            evidence("decision:file_relevance", overflow.removeprefix("Decision model request failed: "))
            self.assertEqual(classify(overflow, "UnknownApiError"), "jev-request-size")
            self.assertIsNone(classify(map_failure))
            path.unlink()
            self.assertIsNone(classify(map_failure))

    def test_retry_queue_preserves_exact_attempt_and_never_expands_on_resume(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            plan = plan_fixture(root)
            plan["retrySource"] = {"directory": "/original"}
            item = {"task": "task-0", "condition": "entry", "attempt": 2, "reason": "map-description",
                    "sourceReceiptSha256": "a" * 64}
            (root / "retry-trials.json").write_text(json.dumps([item]))
            pending = list(work_items(root, plan, {"task-0", "task-1"}))
            self.assertEqual([(t["id"], c["id"], a) for t, c, a in pending], [("task-0", "entry", 2)])
            cfg = trial_config(root, plan, *pending[0])
            trial = cfg.trials_dir / cfg.trial_name
            trial.mkdir(parents=True)
            (trial / "result.json").write_text(json.dumps({"exception_info": None}))
            self.assertEqual(list(work_items(root, plan, {"task-0", "task-1"})), [])
            (root / "retry-trials.json").unlink()
            with self.assertRaises((ValueError, FileNotFoundError)):
                list(work_items(root, plan, {"task-0"}))

    def test_retry_rescan_keeps_receipts_and_requires_confirmation_for_new_faults(self):
        from harbor_benchmark import collect, DECISION_MODEL, prepare_retry, run_live
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source, child = root / "source", root / "retry"
            source.mkdir()
            original = {**plan_fixture(source), "piVersion": PI_VERSION, "model": MODEL, "decisionModel": DECISION_MODEL,
                        "thinking": "medium", "implementationSha256": "old", "parallel": 2}
            (source / "plan.json").write_text(json.dumps(original))
            write_control_fixture(source, original)
            by_attempt = [{"task": "task-0", "condition": "entry", "attempt": a, "reason": "map-description",
                           "sourceReceiptSha256": str(a)*64} for a in (1, 2)]
            approved = by_attempt[:1]
            with mock.patch("harbor_benchmark.implementation_identity", return_value="fixed"), \
                 mock.patch("harbor_benchmark.retry_candidates", side_effect=lambda *_: approved):
                first = prepare_retry(source, child)
                self.assertEqual((first["selected"], first["remaining"]), (1, 1))
                plan = json.loads((child / "plan.json").read_text())
                self.assertNotEqual(plan["runNamespace"], original["runNamespace"])
                self.assertEqual(plan["retrySource"]["implementationSha256"], "old")
                item, = work_items(child, plan, {"task-0"})
                cfg = trial_config(child, plan, *item)
                trial = cfg.trials_dir / cfg.trial_name
                trial.mkdir(parents=True)
                (trial / "result.json").write_text('{"exception_info":null}')
                approved.append(by_attempt[1])
                latest = prepare_retry(source, child)
                self.assertEqual((latest["selected"], latest["remaining"]), (2, 1))
                self.assertEqual([a for _, _, a in work_items(child, plan, {"task-0"})], [2])
                with mock.patch("harbor_benchmark.require_docker"), mock.patch.dict(os.environ, {"OPENAI_API_KEY":"fixture","TYPESAFE_API_KEY":"fixture"}), \
                     mock.patch("harbor_benchmark.run_trials") as run:
                    with self.assertRaisesRegex(ValueError, "selection changed"):
                        asyncio.run(run_live(child, 2, first["selectionSha256"]))
                    run.assert_not_called()
                def receipt(cfg, *_):
                    if cfg.trials_dir.is_relative_to(source):
                        return 1 if "__native-pi-1__" in cfg.trial_name else 0
                    return 1 if (cfg.trials_dir / cfg.trial_name / "result.json").exists() else None
                with mock.patch("harbor_benchmark.receipt", side_effect=receipt), mock.patch("harbor_benchmark.trial_row",
                          side_effect=lambda t,c,a,r: dict(task=t["id"], condition=c["id"], attempt=a, reward=r)):
                    rows = collect(child, plan)
                scores = {(r["task"],r["condition"],r["attempt"]): r["reward"] for r in rows}
                self.assertEqual(len(rows), len(scores))
                self.assertEqual([scores["task-0", c, a] for c,a in [("native-pi",1),("entry",1),("entry",2)]], [1,1,0])
                self.assertFalse((source / "trials").exists())

    def test_cleanup_removes_only_container_and_network_ids_from_the_run(self):
        from harbor_benchmark import cleanup_trial_projects

        own = "task-0__nop__123456789abc__env"
        rows = {
            ("ps", "-a"): f"own-container {own}\nforeign-container task-0__nop__abcdef123456__env\n",
            ("network", "ls"): f"own-network {own}\nforeign-network unrelated__123456789abc__env\n",
        }
        removed = []

        def run(args, **_kwargs):
            key = tuple(args[1:3])
            if key in rows:
                return SimpleNamespace(stdout=rows[key])
            removed.append(args[1:])
            return SimpleNamespace(stdout="")

        with tempfile.TemporaryDirectory() as directory, mock.patch("harbor_benchmark.subprocess.run", side_effect=run):
            root = Path(directory)
            cleanup_trial_projects(plan_fixture(root))
        self.assertEqual(removed, [["rm", "-f", "own-container"], ["network", "rm", "own-network"]])

    def test_capacity_probe_removes_allocated_networks_when_the_pool_runs_out(self):
        from harbor_benchmark import DOCKER_POOL_EXHAUSTED, require_trial_networks

        commands = []

        def run(args, **_kwargs):
            commands.append(args)
            if len(commands) == 3:
                raise subprocess.CalledProcessError(1, args, stderr=DOCKER_POOL_EXHAUSTED)

        with mock.patch("harbor_benchmark.subprocess.run", side_effect=run):
            with self.assertRaisesRegex(RuntimeError, "only 2 of 3 trial networks"):
                require_trial_networks(3)
        self.assertEqual(commands[-1], ["docker", "network", "rm", commands[0][-1], commands[1][-1]])

    def test_ungraded_controls_pause_the_run_and_resume_only_ungraded_controls(self):
        from harbor_benchmark import run_controls

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            plan = plan_fixture(root)
            grades = {}
            broken = ("task-0", "oracle")
            leave_broken = True

            def receipt(_config, task, name):
                score = grades.get((task["id"], name))
                if score is None:
                    return None
                return SimpleNamespace(reward_valid=True, exception_info=None,
                                       verifier_result=SimpleNamespace(rewards={"reward": score}))

            async def dispatch(configs, _parallel, done):
                for config, item in configs:
                    task, name = item
                    key = (task["id"], name)
                    if key == broken and leave_broken:
                        continue
                    # A genuine control mismatch still excludes this task.
                    grades[key] = int(name == "oracle" and task["id"] != "task-1")
                    done(config, item)

            with mock.patch("harbor_benchmark.load_plan", return_value=plan), \
                 mock.patch("harbor_benchmark.require_docker"), \
                 mock.patch("harbor_benchmark.cleanup_trial_projects"), \
                 mock.patch("harbor_benchmark.require_trial_networks") as probe, \
                 mock.patch("harbor_benchmark.receipt", side_effect=receipt), \
                 mock.patch("harbor_benchmark.run_trials", side_effect=dispatch) as trials:
                with self.assertRaisesRegex(RuntimeError, "1 control.*valid grade"):
                    asyncio.run(run_controls(root, 2))
                self.assertFalse((root / "controls.json").exists())
                leave_broken = False
                controls = asyncio.run(run_controls(root, 2))
                self.assertEqual([(task["id"], name) for _, (task, name) in trials.call_args.args[0]], [broken])
                self.assertTrue(controls["task-0"]["eligible"])
                self.assertFalse(controls["task-1"]["eligible"])
                self.assertEqual(probe.call_args_list, [mock.call(2), mock.call(1)])

    def test_network_exhaustion_pauses_queued_trials_and_leaves_the_failure_pending(self):
        from harbor_benchmark import run_trials

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            plan = plan_fixture(root)
            items = list(work_items(root, plan, ["task-0"]))
            configs = [(trial_config(root, plan, *item), item) for item in items]
            result = {"environment_setup": {"started_at": "fixture"}, "agent_execution": None,
                      "exception_info": {"exception_type": "RuntimeError", "exception_message":
                                         "Docker compose command failed: all predefined address pools have been fully subnetted"}}

            async def create(config):
                async def run():
                    path = config.trials_dir / config.trial_name
                    path.mkdir(parents=True)
                    (path / "result.json").write_text(json.dumps(result))
                return SimpleNamespace(run=run)

            with mock.patch("harbor_benchmark.Trial.create", side_effect=create) as trials:
                with self.assertRaisesRegex(RuntimeError, "Docker.*subnet"):
                    asyncio.run(run_trials(configs, 1, lambda _config, _item: None))
                self.assertEqual(trials.call_count, 1)
            self.assertEqual(list(work_items(root, plan, ["task-0"])), items)
            first = configs[0][0]
            path = first.trials_dir / first.trial_name / "result.json"
            result["agent_execution"] = {"started_at": "fixture"}
            path.write_text(json.dumps(result))
            self.assertEqual(list(work_items(root, plan, ["task-0"])), items[1:])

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
            for trial in (native, entry, control_config(root, plan, plan["tasks"][0], "oracle")):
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
            names += [control_config(root, plan, task, name).trial_name for task in plan["tasks"] for name in ("nop", "oracle")]
            self.assertEqual(len(names), len(set(name.lower() for name in names)))
            another = root / "another-run"
            other_plan = {**plan, "runNamespace": "abcdef123456"}
            self.assertNotEqual(trial_config(root, plan, plan["tasks"][0], plan["conditions"][0], 1).trial_name,
                                trial_config(another, other_plan, plan["tasks"][0], plan["conditions"][0], 1).trial_name)
            self.assertNotEqual(control_config(root, plan, plan["tasks"][0], "oracle").trial_name,
                                control_config(another, other_plan, plan["tasks"][0], "oracle").trial_name)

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
            write_control_fixture(root, plan)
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
                 mock.patch("harbor_benchmark.require_docker"), mock.patch("harbor_benchmark.require_trial_networks"), \
                 mock.patch("harbor_benchmark.cleanup_trial_projects"), \
                 mock.patch("harbor_benchmark.collect"), \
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
            write_control_fixture(root, plan)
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

    def test_prepare_selects_the_builder_and_defers_map_creation_to_the_mapped_trial(self):
        from harbor_benchmark import load_plan, prepare

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            task = {"id": "fixture__repo-7", "scope": "fixture"}
            scope = {"tasks": [task], "dataset": "fixture", "revision": "fixture"}
            inventory = {task["id"]: {"repository": "fixture/repo", "baseCommit": "a" * 40}}
            control = {"builder": "openai/gpt-6-luna", "variant": "plain"}
            generated = {"studies": [], "conditions": [
                {"id": "native-pi", "mode": "native-pi", "config": None},
                {"id": "pi-standard-map", "mode": "pi-standard", "systemControl": control,
                 "config": {"research": {"decision": {"mode": "native-classifier"}}}},
            ]}

            def derive(_release, package, row):
                package.mkdir()
                return SimpleNamespace(name=row["id"]), "fixture-checksum"

            with mock.patch("harbor_benchmark.load_scope", return_value=scope), \
                 mock.patch("harbor_benchmark.validate_source", return_value=inventory), \
                 mock.patch("harbor_benchmark.base_identity", return_value="fixture-binary-identity"), \
                 mock.patch("harbor_benchmark.derived_package", side_effect=derive), \
                 mock.patch("harbor_benchmark.generate_conditions", return_value=generated) as generate:
                output = root / "run"
                plan = prepare(root / "release", output, "fixture", 2, parallel=1, system_control=control)
                generate.assert_called_once_with(control)
                self.assertNotIn("maps", plan)
                self.assertFalse((output / "maps").exists())
                self.assertEqual(load_plan(output), plan)
                prepared_task = plan["tasks"][0]
                plain, mapped = [trial_config(output, plan, prepared_task, c, 1) for c in plan["conditions"]]
                self.assertNotIn("map_builder", plain.agent.kwargs)
                self.assertEqual(mapped.agent.kwargs["map_builder"], control["builder"])
                self.assertEqual(mapped.agent.kwargs["repository"], inventory[task["id"]]["repository"])
                self.assertNotIn("map_file", mapped.agent.kwargs)

    def test_trial_costs_include_and_itemize_map_builds(self):
        plan = {"conditions": [{"id": "ordinary"}, {"id": "mapped", "systemControl": {"builder": "openai/map"}}], "studies": []}
        row = {"task": "first", "condition": "mapped", "attempt": 1, "reward": 1, "costUsd": 0.45,
               "inputTokens": 1, "outputTokens": 2, "agentSec": 6, "mapBuildCostUsd": 0.25, "mapBuildSec": 4}
        summary = summarize(plan, [row])["conditions"]
        self.assertEqual(summary["mapped"]["meanCostUsd"], 0.45)
        self.assertEqual(summary["mapped"]["meanMapBuildCostUsd"], 0.25)
        self.assertEqual(summary["mapped"]["meanMapBuildSec"], 4)
        self.assertIsNone(summary["ordinary"]["meanMapBuildCostUsd"])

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

    def test_in_trial_map_arguments_are_passed_without_installing_a_map(self):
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
            agent = ChungusPi(logs_dir=root / "logs", model_name=MODEL, version=PI_VERSION, reasoning_effort="medium",
                package_root=root, version_label="fixture", calls=None, task_id="vuejs__core-14877", base_commit="b" * 40,
                mode="pi-standard", condition="pi-standard-map", config_file=config, map_builder="openai/gpt-6-luna",
                repository="vuejs/core")
            agent.task = {**agent.task, "instructionSha256": sha256(instruction)}
            exec_calls = []

            async def execute(_self, _environment, command, cwd=None, env=None, **_kwargs):
                exec_calls.append(command)
                return SimpleNamespace(stdout="/repo\n" if "show-toplevel" in command else "b" * 40 + "\n")

            async def upload_dir(stage, remote):
                self.assertEqual(remote, "/tmp/chungus-diagnostic")
                self.assertFalse((stage / "map.jsonl").exists())

            environment = SimpleNamespace(upload_dir=upload_dir, default_user=None)
            with mock.patch.object(ChungusPi, "exec_as_agent", execute), \
                 mock.patch.object(Pi, "install", new_callable=mock.AsyncMock), \
                 mock.patch.object(ChungusPi, "_upload_config_text", new_callable=mock.AsyncMock):
                asyncio.run(agent.install(environment))
                asyncio.run(agent.run(instruction, environment, None))
            command = next(value for value in exec_calls if "harbor-diagnostic.js" in value)
            self.assertIn("--map-builder openai/gpt-6-luna --repository vuejs/core", command)
            self.assertNotIn("--map-sha256", command)

    def test_the_instruction_harbor_passes_is_checked_not_the_raw_task_file(self):
        instruction = "line one\nline two\n"
        row = {"statementSha256": sha256(instruction.replace("\n", "\r\n")), "instructionSha256": sha256(instruction)}
        calls, _ = self.run_reviewed(instruction, **row)
        self.assertTrue(any("harbor-diagnostic.js" in command for command, _ in calls))
        with self.assertRaisesRegex(ValueError, "^Instruction differs from the reviewed task statement$"):
            self.run_reviewed(instruction.replace("\n", "\r\n"), **row)


if __name__ == "__main__":
    unittest.main()
