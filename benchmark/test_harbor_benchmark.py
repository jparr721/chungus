"""Full-benchmark runner checks only; no trial, container or provider calls."""
import asyncio
import contextlib
import hashlib
import io
import json
import os
import re
from pathlib import Path
import shutil
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

from harbor.models.task.task import Task

import benchmark_settings
import harbor_benchmark
from harbor_benchmark import (TrialsNotRun, control_config, prepare, run_trials, summarize, trial_config, trial_row,
                              work_items)
from outcomes import harbor_grade
from release_files import sha, tree_digest
from swe_rebench import derived_package

SECRET = "sk-fixture-never-written"
TASK_TOML = """schema_version = "1.3"

[task]
name = "fixture/fixture-1"

[verifier]
timeout_sec = 3000.0

[agent]
timeout_sec = 3000.0

[environment]
network_mode = "public"
build_timeout_sec = 1800.0
"""


def release_fixture(root):
    """A one-task release whose instruction.md has CRLF line endings, and its cohort row."""
    original = root / "release/fixture-1"
    files = {"instruction.md": b"line one\r\nline two\r\n", "task.toml": TASK_TOML.encode(), "tests/test.sh": b"#!/bin/bash\n",
             "environment/Dockerfile": b"FROM scratch\n", "solution/solve.sh": b"#!/bin/bash\n"}
    for relative, data in files.items():
        (original / relative).parent.mkdir(parents=True, exist_ok=True)
        (original / relative).write_bytes(data)
    offline = root / "offline"
    shutil.copytree(original, offline)
    (offline / "task.toml").write_text(TASK_TOML.replace('"public"', '"no-network"'))
    row = {"id": "fixture-1", "harborTaskName": "fixture/fixture-1", "taskSha256": tree_digest(original),
           "offlineConfigSha256": sha((offline / "task.toml").read_bytes()), "offlineTaskSha256": tree_digest(offline),
           "offlineTaskChecksum": Task(offline).checksum, "verifierSha256": tree_digest(original / "tests"),
           "statementSha256": sha(files["instruction.md"]), "instructionSha256": sha(b"line one\nline two\n")}
    return root / "release", row


def plan_fixture(root, **overrides):
    setups = [
        {"id": "pi", "agent": "pi", "mode": None, "settingsFile": None, "settingsSha256": None, "decisionModel": None},
        {"id": "pi-task-driven", "agent": "chungus", "mode": "pi-task-driven", "settingsFile": None, "settingsSha256": None,
         "decisionModel": None},
        {"id": "pi-task-driven_entry", "agent": "chungus", "mode": "pi-task-driven",
         "settingsFile": "settings/pi-task-driven_entry.json", "settingsSha256": hashlib.sha256(b"{}").hexdigest(),
         "decisionModel": "ranker/small"},
    ]
    (root / "settings").mkdir(exist_ok=True)
    (root / setups[2]["settingsFile"]).write_text("{}")
    tasks = [{"id": f"task-{i}", "baseCommit": str(i) * 40, "package": f"tasks/task-{i}/package", "taskName": f"fixture/task-{i}",
              "taskChecksum": f"checksum-{i}", "instructionSha256": "c" * 64, "agentTimeoutSec": 100.0, "reference": True,
              "answerFile": None} for i in range(3)]
    for task in tasks:
        (root / task["package"]).mkdir(parents=True, exist_ok=True)
        task["taskTreeSha256"] = tree_digest(root / task["package"])
    return {"schemaVersion": 3, "benchmark": "swe-rebench", "version": "fixture", "runNamespace": "123456789abc",
            "attempts": 2, "parallel": 4,
            "model": "acme/big", "thinking": "high", "keyEnv": "ACME_KEY", "decisionKeyEnv": "RANKER_KEY",
            "allowedHosts": ["api.acme.test", "api.ranker.test"], "decisionModels": ["ranker/small"], "piVersion": "1.2.3", "taskTimeLimits": False, "prices": {},
            "implementationSha256": "frozen", "tasks": tasks, "setups": setups, **overrides}


INVENTORY = {"schemaVersion": 1, "dataset": "d", "revision": "r", "sourceTreeSha256": "0" * 64, "harborVersion": "9.9.9",
             "networkRequired": [], "tasks": [{"id": "task-a", "issuePublished": "2026-05-01", "solutionPublished": "2026-05-02"},
                                              {"id": "task-b", "solutionPublished": "2026-05-03"}]}


# What resume reports of the frozen selection: the model and thinking level, and the variables live reads keys from.
FROZEN_SELECTION = {"model": "acme/big", "thinking": "high", "keyEnv": "ACME_KEY", "decisionKeyEnv": "RANKER_KEY",
                    "decisionModels": ["ranker/small"]}


def cohort_of(root):
    return json.loads((root / "cohort.json").read_text())


def write_plan(root, plan):
    (root / "plan.json").write_text(json.dumps(plan))


def write_control_fixture(root, plan):
    controls = {task["id"]: {"nop": 0, "oracle": 0, "eligible": False} for task in plan["tasks"]}
    controls["task-0"] = {"nop": 0, "oracle": 1, "eligible": True}
    (root / "controls.json").write_text(json.dumps(controls))


def saved_trial(config, result, logs=None):
    trial = config.trials_dir / config.trial_name
    (trial / "agent").mkdir(parents=True, exist_ok=True)
    (trial / "result.json").write_text(json.dumps(result))
    for name, text in (logs or {}).items():
        (trial / "agent" / name).write_text(text)
    return trial


def fake_harbor(root, plan, receipt_for, started):
    """A stand-in for Harbor's Trial.create. It records each trial it starts as (item, whether the trial's folder was
    still there) and writes the receipt receipt_for(item) gives, as Harbor would."""
    items = {trial_config(root, plan, task, setup, attempt).trial_name: (task, setup, attempt)
             for task in plan["tasks"] for setup in plan["setups"] for attempt in range(1, plan["attempts"] + 1)}

    async def create(config):
        item = items[config.trial_name]
        started.append((item, (config.trials_dir / config.trial_name).exists()))

        async def run():
            task, setup, _ = item
            saved_trial(config, {**receipt_for(item), "task_name": task["taskName"], "task_checksum": task["taskChecksum"],
                                 "agent_info": {"name": harbor_benchmark.AGENTS[setup["agent"]][1]}})
        return SimpleNamespace(run=run)
    return create


def graded(reward_value, error=None, agent_sec=50):
    return {"task_name": "x", "exception_info": None if error is None else {"exception_type": error, "exception_message": "m"},
            "reward_valid": True, "verifier_result": None if reward_value is None else {"rewards": {"reward": reward_value}},
            "agent_execution": {"started_at": "2026-12-01T00:00:00Z", "finished_at": f"2026-12-01T00:{agent_sec // 60:02d}:{agent_sec % 60:02d}Z"},
            "started_at": "2026-12-01T00:00:00Z", "finished_at": "2026-12-01T00:10:00Z"}


class NoRetryTest(unittest.TestCase):
    def test_there_is_no_retry_phase_and_no_built_in_model_host(self):
        errors = io.StringIO()
        with contextlib.redirect_stderr(errors), self.assertRaises(SystemExit):
            harbor_benchmark.parser().parse_args(["prepare-retry", "--output", "run"])
        self.assertIn("invalid choice: 'prepare-retry'", errors.getvalue())
        for name in ("prepare_retry", "retry_candidates", "confirmed_fault", "network_allocation_failed",
                     "generate_conditions", "INFERENCE_HOST", "DECISION_HOST", "DECISION_MODEL", "DECISION_KEY_ENV", "MODEL"):
            self.assertFalse(hasattr(harbor_benchmark, name), name)

    def test_an_errored_trial_is_settled_unless_it_failed_on_the_provider(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            plan = plan_fixture(root)
            items = list(work_items(root, plan, ["task-0"]))
            config = trial_config(root, plan, *items[0])
            for message in ("Chungus did not settle (infra_error)",
                            "Docker compose command failed: all predefined address pools have been fully subnetted"):
                result = {"exception_info": {"exception_type": "NonZeroAgentExitCodeError", "exception_message": message},
                          "reward_valid": True, "verifier_result": {"rewards": {"reward": 0.0}}}
                saved_trial(config, result)
                self.assertEqual(list(work_items(root, plan, ["task-0"])), items[1:], "an errored trial is never re-run")
                self.assertEqual(harbor_grade(result), 0)
            self.assertIsNone(harbor_grade({"exception_info": {"exception_type": "AgentSetupTimeoutError"}, "verifier_result": None}))
            provider = {**result, "agent_result": {"metadata": {"chungus": {"state": "provider_error"}}}}
            chungus_item = next(item for item in items if item[1]["agent"] == "chungus")
            chungus_config = trial_config(root, plan, *chungus_item)
            saved_trial(chungus_config, provider)
            self.assertIn(chungus_item, list(work_items(root, plan, ["task-0"])), "a provider failure runs again")


class RunTrialsTest(unittest.TestCase):
    def test_no_trial_starts_once_keep_starting_is_false(self):
        created, finished = [], []

        async def create(config):
            created.append((config, (config.trials_dir / config.trial_name).exists()))

            async def run():
                pass
            return SimpleNamespace(run=run)

        with tempfile.TemporaryDirectory() as directory:
            trials = Path(directory)
            configs = [(SimpleNamespace(trials_dir=trials, trial_name=f"trial-{i}"), f"item-{i}") for i in range(3)]
            for config, _ in configs:
                (trials / config.trial_name / "agent").mkdir(parents=True)  # an earlier attempt that never finished
            with mock.patch("harbor_benchmark.Trial.create", new=create):
                skipped = asyncio.run(run_trials(configs, 1, lambda _config, item: finished.append(item),
                                                 agent_of=lambda _item: "nop", keep_starting=lambda: not finished))
            self.assertEqual(created, [(configs[0][0], False)], "only the first trial started, its earlier attempt moved aside")
            self.assertEqual(len(list(trials.glob("trial-0.interrupted-*"))), 1)
            self.assertTrue((trials / "trial-1").is_dir() and (trials / "trial-2").is_dir(),
                            "a trial that never starts keeps its folder")
        self.assertEqual(finished, ["item-0"])
        self.assertEqual(skipped, ["item-1", "item-2"], "the later trials stay pending for resume")


class FingerprintTest(unittest.TestCase):
    def test_the_fingerprint_covers_every_built_file_and_every_runner_source(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ("dist/src/cli.js", "dist/src/gorilla/protocol.json", "package.json", "bun.lock"):
                (root / name).parent.mkdir(parents=True, exist_ok=True)
                (root / name).write_text(name)
            before = harbor_benchmark.implementation_identity(root)
            for hidden in ("dist/src/.DS_Store", "dist/src/.cache/cli.js"):
                (root / hidden).parent.mkdir(parents=True, exist_ok=True)
                (root / hidden).write_text("hidden")
            self.assertEqual(harbor_benchmark.implementation_identity(root), before, "hidden files do not count")
            (root / "dist/src/gorilla/protocol.json").write_text("changed")
            self.assertNotEqual(harbor_benchmark.implementation_identity(root), before, "built data files count")
        with tempfile.TemporaryDirectory() as directory:
            runner = Path(directory)
            for name in ("harbor_benchmark.py", "swe_rebench.py", "test_harbor_benchmark.py", "._swe_rebench.py", "notes.md",
                         "livecodebench/grade.py", "livecodebench/test.sh", "livecodebench/.DS_Store"):
                (runner / name).parent.mkdir(exist_ok=True)
                (runner / name).write_text(name)
            with mock.patch.object(harbor_benchmark, "BENCHMARK", runner):
                self.assertEqual(harbor_benchmark.runner_sources(),
                                 [runner / "harbor_benchmark.py", runner / "livecodebench/grade.py",
                                  runner / "livecodebench/test.sh", runner / "swe_rebench.py"],
                                 "the LiveCodeBench task templates are runner sources")
        self.assertEqual([p.name for p in harbor_benchmark.runner_sources() if "controls" in p.name], [], "one controls runner")
        self.assertEqual(harbor_benchmark.SOURCES["livecodebench"].__name__, "livecodebench")
        self.assertIn(harbor_benchmark.BENCHMARK / "livecodebench/grade.py", harbor_benchmark.runner_sources())

    def test_tree_digest_has_no_size_limit(self):
        with tempfile.TemporaryDirectory() as directory:
            big = Path(directory) / "big"
            big.write_bytes(b"x" * (5 * 1024 * 1024))
            self.assertEqual(len(tree_digest(Path(directory))), 64)


class DerivedPackageTest(unittest.TestCase):
    def test_a_derived_package_gives_agents_the_frozen_instruction_and_only_the_setup_hosts(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            release, row = release_fixture(root)
            task, _ = derived_package(release, root / "accepted", row, ["registry.example.test"])
            self.assertEqual(task.instruction, "line one\nline two\n")
            self.assertEqual(task.config.environment.allowed_hosts, ["registry.example.test"])
            self.assertEqual(task.config.agent.explicit_phase_policy().network_mode.value, "no-network")
            with self.assertRaisesRegex(ValueError, "^Harbor's instruction differs from the frozen task instruction$"):
                derived_package(release, root / "refused", {**row, "instructionSha256": row["statementSha256"]}, [])


class TrialConfigTest(unittest.TestCase):
    def test_standalone_pi_and_chungus_get_the_same_model_thinking_pi_version_key_and_hosts(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            plan = plan_fixture(root)
            pi, plain, decided = (trial_config(root, plan, plan["tasks"][1], setup, 2) for setup in plan["setups"])
            self.assertEqual(pi.agent.import_path, "harbor_agent:NativePi")
            self.assertEqual(plain.agent.import_path, "harbor_agent:ChungusPi")
            for trial in (pi, plain, decided):
                self.assertEqual(trial.agent.model_name, "acme/big")
                self.assertEqual(trial.agent.model_api_key_name, "ACME_KEY")
                self.assertEqual(trial.agent.extra_allowed_hosts, ["api.acme.test", "api.ranker.test"])
                self.assertEqual(trial.agent.env, {}, "no key value or template is written into the trial config")
                kwargs = trial.agent.kwargs
                self.assertEqual((kwargs["version"], kwargs["reasoning_effort"], kwargs["base_commit"], kwargs["instruction_sha256"]),
                                 ("1.2.3", "high", "1" * 40, "c" * 64))
                self.assertNotIn("max_turns", kwargs)
            self.assertEqual((plain.agent.kwargs["mode"], plain.agent.kwargs["settings_file"], plain.agent.kwargs["decision_key_env"]),
                             ("pi-task-driven", None, None))
            self.assertEqual(Path(decided.agent.kwargs["settings_file"]), root / "settings/pi-task-driven_entry.json")
            self.assertEqual(decided.agent.kwargs["decision_key_env"], "RANKER_KEY")
            self.assertNotIn("mode", pi.agent.kwargs)

    def test_standalone_pi_gets_the_task_s_answer_file_and_chungus_does_not(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            plan = plan_fixture(root)
            for answer_file in ("solution.py", None):
                task = {**plan["tasks"][0], "answerFile": answer_file}
                pi, plain, decided = (trial_config(root, plan, task, setup, 1) for setup in plan["setups"])
                with self.subTest(answer_file=answer_file):
                    self.assertEqual(pi.agent.kwargs["answer_file"], answer_file)
                    self.assertNotIn("answer_file", plain.agent.kwargs, "Chungus writes its answer through its own settings")
                    self.assertNotIn("answer_file", decided.agent.kwargs)

    def test_time_limits_are_lifted_unless_the_settings_turn_on_the_tasks_own(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            plan = plan_fixture(root)
            lifted = [trial_config(root, plan, plan["tasks"][0], plan["setups"][1], 1), control_config(root, plan, plan["tasks"][0], "oracle")]
            for trial in lifted:
                self.assertGreaterEqual(trial.verifier.override_timeout_sec, 7 * 24 * 3600)
                self.assertGreaterEqual(trial.environment_build_timeout_multiplier, 7 * 24 * 3600)
            self.assertGreaterEqual(lifted[0].agent.override_timeout_sec, 7 * 24 * 3600)
            declared = {**plan, "taskTimeLimits": True}
            limited = [trial_config(root, declared, plan["tasks"][0], plan["setups"][1], 1), control_config(root, declared, plan["tasks"][0], "oracle")]
            for trial in limited:
                self.assertIsNone(trial.verifier.override_timeout_sec)
                self.assertIn(trial.environment_build_timeout_multiplier, (None, 1.0))
            self.assertIsNone(limited[0].agent.override_timeout_sec)
            # Installing the agent is Harbor's own step, not a limit the task declares.
            self.assertGreaterEqual(limited[0].agent.override_setup_timeout_sec, 7 * 24 * 3600)

    def test_every_trial_and_control_has_a_run_unique_harbor_name(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            plan = plan_fixture(root)
            names = [trial_config(root, plan, task, setup, attempt).trial_name
                     for task in plan["tasks"] for setup in plan["setups"] for attempt in (1, 2)]
            names += [control_config(root, plan, task, name).trial_name for task in plan["tasks"] for name in ("nop", "oracle")]
            self.assertEqual(len(names), len(set(name.lower() for name in names)))
            other = {**plan, "runNamespace": "abcdef123456"}
            self.assertNotEqual(trial_config(root, plan, plan["tasks"][0], plan["setups"][0], 1).trial_name,
                                trial_config(root, other, plan["tasks"][0], plan["setups"][0], 1).trial_name)

    def test_work_interleaves_tasks_and_setups_and_skips_settled_trials(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            plan = plan_fixture(root)
            items = list(work_items(root, plan, ["task-0", "task-2"]))
            self.assertEqual(len(items), 2 * 3 * 2)
            self.assertNotEqual(items[0][0]["id"], items[1][0]["id"], "consecutive trials use different tasks")
            self.assertNotEqual(items[0][1]["id"], items[1][1]["id"], "early trials exercise more than one setup")
            first = trial_config(root, plan, *items[0])
            saved_trial(first, {})
            self.assertEqual(len(list(work_items(root, plan, ["task-0", "task-2"]))), 2 * 3 * 2 - 1)


class PrepareTest(unittest.TestCase):
    def prepare_fixture(self, root, settings=None, **selection):
        cohort = {"schemaVersion": 1, "dataset": "d", "revision": "r", "sourceTreeSha256": "0" * 64, "networkMode": "no-network",
                  "tasks": [{"id": "task-a", "instructionSha256": "a" * 64}, {"id": "task-b", "instructionSha256": "b" * 64}]}
        (root / "cohort.json").write_text(json.dumps(cohort))
        (root / "inventory.json").write_text(json.dumps(INVENTORY))
        (root / "variants").mkdir()
        (root / "variants/entry.json").write_text(json.dumps({"research": {
            "decision": {"mode": "native-classifier", "model": {"provider": "ranker", "id": "small"}}}}))
        user = root / "bench.json"
        user.write_text(json.dumps({"release": "release", "releaseInventory": "inventory.json", "cohort": "cohort.json",
                                    "attempts": 2, "parallel": 3, "setupHosts": ["registry.example.test"],
                                    "prices": {"ranker/small": {"input": 1, "output": 2, "cacheRead": 0, "cacheWrite": 0}},
                                    "setups": [{"id": "pi", "agent": "pi"}, {"mode": "pi-standard"}, {"settingsFolder": "variants", "modes": ["pi-task-driven"]}],
                                    **(settings or {})}))
        inventory = {row["id"]: {"baseCommit": "e" * 40} for row in cohort["tasks"]}
        derived = []

        def derive(_release, package, row, hosts):
            package.mkdir(parents=True)
            derived.append((row["id"], hosts))
            return SimpleNamespace(name="fixture/" + row["id"], config=SimpleNamespace(agent=SimpleNamespace(timeout_sec=3000.0))), "sum"

        options = {"model": "acme/big", "thinking": "high", "allowed_hosts": ["api.acme.test", "api.ranker.test"],
                   "key_env": "ACME_KEY", "decision_key_env": "RANKER_KEY", **selection}
        with mock.patch("swe_rebench.validate_source", return_value=inventory) as validate, \
             mock.patch("harbor_benchmark.implementation_identity", return_value="frozen"), \
             mock.patch("harbor_benchmark.package_versions", return_value={"pi": "1.2.3", "bun": "4.5.6"}), \
             mock.patch("harbor_benchmark.harbor_version", return_value="9.9.9"), \
             mock.patch("swe_rebench.derived_package", side_effect=derive), \
             mock.patch.dict(os.environ, {"ACME_KEY": SECRET, "RANKER_KEY": SECRET}):
            plan = prepare(root / "run", settings=user, **options)
        return plan, derived, validate

    def test_the_plan_records_what_will_run_and_every_file_it_came_from_with_no_key(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            plan, derived, validate = self.prepare_fixture(root)
            output = root / "run"
            self.assertEqual((plan["model"], plan["thinking"], plan["keyEnv"], plan["decisionKeyEnv"]),
                             ("acme/big", "high", "ACME_KEY", "RANKER_KEY"))
            self.assertEqual(plan["allowedHosts"], ["api.acme.test", "api.ranker.test"])
            self.assertEqual((plan["piVersion"], plan["bunVersion"], plan["harborVersion"]), ("1.2.3", "4.5.6", "9.9.9"))
            self.assertEqual((plan["attempts"], plan["parallel"], plan["taskTimeLimits"], plan["tasksFilter"]), (2, 3, False, None))
            self.assertEqual(plan["setupHosts"], ["registry.example.test"])
            self.assertEqual(plan["prices"], {"ranker/small": {"input": 1, "output": 2, "cacheRead": 0, "cacheWrite": 0}})
            file_hash = lambda name: hashlib.sha256((root / name).read_bytes()).hexdigest()
            self.assertEqual(plan["benchmark"], "swe-rebench")
            self.assertEqual(plan["source"], {"dataset": "d", "revision": "r", "release": str(root / "release"),
                                              "inventory": {"path": str(root / "inventory.json"), "sha256": file_hash("inventory.json")},
                                              "cohort": {"path": str(root / "cohort.json"), "sha256": file_hash("cohort.json")}})
            self.assertEqual({"dataset", "revision", "releasePath", "inventory", "cohort"} & plan.keys(), set(),
                             "the source is recorded once, under source")
            self.assertEqual(plan["settings"]["sha256"], hashlib.sha256((root / "bench.json").read_bytes()).hexdigest())
            self.assertEqual(validate.call_args.args[1:], (cohort_of(root), root / "inventory.json"))
            self.assertEqual([s["id"] for s in plan["setups"]], ["pi", "pi-standard", "pi-task-driven_entry"])
            self.assertEqual(plan["decisionModels"], ["ranker/small"])
            frozen = plan["setups"][2]
            self.assertEqual((output / frozen["settingsFile"]).read_bytes(), (root / "variants/entry.json").read_bytes())
            self.assertEqual(frozen["command"][:3], ["node", "dist/src/cli.js", "run"])
            self.assertIn("--config", frozen["command"])
            self.assertEqual([t["id"] for t in plan["tasks"]], ["task-a", "task-b"])
            self.assertEqual((plan["tasks"][0]["instructionSha256"], plan["tasks"][0]["agentTimeoutSec"]), ("a" * 64, 3000.0))
            self.assertEqual([(t["reference"], t["answerFile"], t["package"]) for t in plan["tasks"]],
                             [(True, None, "tasks/task-a/package"), (True, None, "tasks/task-b/package")])
            (root / "fixture").mkdir()
            self.assertEqual(set(plan["tasks"][0]), set(plan_fixture(root / "fixture")["tasks"][0]),
                             "the fixture plan's task entries have every key a prepared plan has")
            self.assertEqual(derived, [("task-a", ["registry.example.test"]), ("task-b", ["registry.example.test"])])
            for path in output.rglob("*"):
                if path.is_file():
                    self.assertNotIn(SECRET, path.read_text(errors="ignore"), path)

    def test_a_kind_supplies_its_own_rows_and_its_own_settings_reach_the_plan(self):
        # A kind's rows may carry their own fields (LiveCodeBench rows carry question_id); the runner reads only `id`.
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            defaults = {**json.loads(benchmark_settings.DEFAULTS["swe-rebench"].read_text()), "benchmark": "fixture-kind",
                        "images": {"task": "default", "verifier": "default"}}
            (root / "defaults.json").write_text(json.dumps(defaults))
            for name in ("inventory.json", "cohort.json"):
                (root / name).write_text("{}")
            user = root / "bench.json"
            user.write_text(json.dumps({"benchmark": "fixture-kind", "release": "release", "releaseInventory": "inventory.json",
                                        "cohort": "cohort.json", "images": {"task": "pinned", "verifier": "pinned"}, "setups": [{"id": "pi", "agent": "pi"}]}))

            def package(_source, row, destination, _settings):
                destination.mkdir()
                return {"id": row["id"], "baseCommit": None, "instructionSha256": "a" * 64, "agentTimeoutSec": 600.0,
                        "taskName": "fixture/" + row["question_id"], "taskChecksum": "sum", "reference": False,
                        "answerFile": "solution.py"}
            source = SimpleNamespace(load=lambda settings, fetch: {"dataset": "lcb", "revision": "v6",
                                                                   "rows": [{"id": "q1", "question_id": "q1"}]},
                                     package=package)
            with mock.patch.dict(benchmark_settings.DEFAULTS, {"fixture-kind": root / "defaults.json"}), \
                 mock.patch.dict(benchmark_settings.KIND_KEYS, {"fixture-kind": ("images",)}), \
                 mock.patch.dict(harbor_benchmark.SOURCES, {"fixture-kind": source}), \
                 mock.patch("harbor_benchmark.implementation_identity", return_value="frozen"), \
                 mock.patch("harbor_benchmark.package_versions", return_value={"pi": "1.2.3", "bun": "4.5.6"}), \
                 mock.patch("harbor_benchmark.harbor_version", return_value="9.9.9"):
                plan = prepare(root / "run", settings=user, model="acme/big", thinking="high", allowed_hosts=["api.acme.test"],
                               key_env="ACME_KEY")
        self.assertEqual((plan["benchmark"], plan["source"]["dataset"], plan["source"]["revision"]), ("fixture-kind", "lcb", "v6"))
        self.assertEqual([(t["id"], t["reference"], t["answerFile"], t["package"]) for t in plan["tasks"]],
                         [("q1", False, "solution.py", "tasks/q1/package")])
        values = plan["settings"]["values"]
        self.assertEqual(values["images"], {"task": "pinned", "verifier": "pinned"}, "a kind's own settings are recorded")
        self.assertEqual(set(values), set(benchmark_settings.COMMON + ("images",)) - set(benchmark_settings.UNRECORDED))

    def test_a_task_filter_selects_cohort_tasks_and_refuses_unknown_ones(self):
        with tempfile.TemporaryDirectory() as directory:
            plan, _, _ = self.prepare_fixture(Path(directory).resolve(), {"tasks": ["task-b"]})
            self.assertEqual(([t["id"] for t in plan["tasks"]], plan["tasksFilter"]), (["task-b"], ["task-b"]))
        with tempfile.TemporaryDirectory() as directory, self.assertRaisesRegex(ValueError, "task-z"):
            self.prepare_fixture(Path(directory).resolve(), {"tasks": ["task-z"]})

    def test_the_selection_is_checked_before_anything_is_written(self):
        for selection, message in (({"model": "big"}, "provider/id"), ({"thinking": ""}, "thinking"),
                                   ({"allowed_hosts": []}, "host"), ({"allowed_hosts": ["https://x"]}, "host"),
                                   ({"key_env": "not a name"}, "variable"), ({"decision_key_env": None}, "decision model")):
            with self.subTest(selection=selection), tempfile.TemporaryDirectory() as directory:
                root = Path(directory).resolve()
                with self.assertRaisesRegex(ValueError, message):
                    self.prepare_fixture(root, **selection)
                self.assertFalse((root / "run").exists())


class ReportTest(unittest.TestCase):
    def test_a_trial_row_reads_time_and_usage_from_the_trial_with_the_plans_prices(self):
        pi_line = json.dumps({"type": "message_end", "message": {"role": "assistant", "provider": "acme", "model": "big",
                              "usage": {"input": 100, "output": 10, "cacheRead": 0, "cacheWrite": 0, "cost": {"total": 0}}}})
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            plan = plan_fixture(root, prices={"acme/big": {"input": 1, "output": 2, "cacheRead": 0, "cacheWrite": 0}})
            task, setup = plan["tasks"][0], plan["setups"][0]
            config = trial_config(root, plan, task, setup, 1)
            saved_trial(config, {**graded(0, agent_sec=150), "task_name": task["taskName"], "task_checksum": task["taskChecksum"],
                                 "agent_info": {"name": "pi", "version": "1.2.3"}}, {"pi.txt": pi_line})
            row = trial_row(root, plan, task, setup, 1)
        self.assertEqual((row["outcome"], row["agentSec"], row["declaredAgentLimitSec"], row["overDeclaredLimit"]),
                         ("model failure", 150.0, 100.0, True))
        self.assertAlmostEqual(row["usage"]["costUsd"], 120e-6)
        self.assertEqual(row["usage"]["costSources"], ["override"])

    def test_the_report_keeps_the_spend_of_archived_attempts_apart_from_settled_trials(self):
        pi_line = json.dumps({"type": "message_end", "message": {"role": "assistant", "provider": "acme", "model": "big",
                              "usage": {"input": 100, "output": 10, "cacheRead": 0, "cacheWrite": 0, "cost": {"total": 0.5}}}})
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            plan = plan_fixture(root)
            write_control_fixture(root, plan)
            task, setup = plan["tasks"][0], plan["setups"][0]
            config = trial_config(root, plan, task, setup, 1)
            trial = saved_trial(config, {**graded(1), "task_name": task["taskName"], "task_checksum": task["taskChecksum"],
                                         "agent_info": {"name": "pi"}}, {"pi.txt": pi_line})
            for suffix in ("interrupted-0123", "provider-failure-4567"):
                archive = trial.with_name(f"{trial.name}.{suffix}")
                (archive / "agent").mkdir(parents=True)
                (archive / "agent/pi.txt").write_text(pi_line)
            summary = harbor_benchmark.write_report(root, plan, harbor_benchmark.collect(root, plan),
                                                    json.loads((root / "controls.json").read_text()))
            written = json.loads((root / "trials.json").read_text())
            page = (root / "report.html").read_text()
        self.assertIn("<title>swe-rebench benchmark</title>", page)
        self.assertIn("<h1>swe-rebench benchmark · fixture</h1>", page)
        self.assertNotIn("SWE-rebench benchmark", page)
        self.assertEqual([(r["task"], r["setup"], r["outcome"]) for r in written["trials"]], [("task-0", "pi", "solved")])
        self.assertEqual([(r["task"], r["setup"], r["attempt"], r["reason"], r["outcome"], r["usage"]["costUsd"])
                          for r in written["archived"]],
                         [("task-0", "pi", 1, "interrupted", None, 0.5), ("task-0", "pi", 1, "provider failure", "provider failure", 0.5)])
        self.assertEqual(summary["setups"]["pi"]["rerunAttempts"], {"interrupted": 1, "provider failure": 1})
        self.assertEqual(summary["setups"]["pi"]["rerunCostUsd"], 1.0)
        self.assertEqual(summary["setups"]["pi"]["knownCostUsd"], 0.5, "settled trials only")

    def test_summary_counts_every_outcome_and_compares_setups(self):
        def row(task, setup, outcome, cost=0.01, agent_sec=10, over=False, sources=("catalog",)):
            return {"task": task, "setup": setup, "attempt": 1, "outcome": outcome, "error": "E" if outcome == "harness failure" else None,
                    "agentSec": agent_sec, "overDeclaredLimit": over, "decisions": None,
                    "usage": {"costUsd": cost, "costComplete": cost is not None, "costSources": list(sources), "unpricedCalls": 0,
                              "inputTokens": 100, "outputTokens": 10, "cacheReadTokens": 0, "decisionCalls": 0, "decisionCostUsd": 0.0}}
        with tempfile.TemporaryDirectory() as directory:
            plan = plan_fixture(Path(directory))
        rows = [row("a", "pi", "solved"), row("b", "pi", "model failure"),
                row("a", "pi-task-driven", "solved", 0.02), row("b", "pi-task-driven", "harness failure", None, 400, True, ("unpriced",)),
                row("c", "pi-task-driven", "provider failure"),
                row("a", "pi-task-driven_entry", "model failure", 0.04), row("b", "pi-task-driven_entry", "solved", 0.04)]
        summary = summarize(plan, rows)
        setups = summary["setups"]
        self.assertEqual({k: setups["pi-task-driven"][k] for k in ("trials", "solved", "modelFailures", "harnessFailures", "providerFailures")},
                         {"trials": 3, "solved": 1, "modelFailures": 0, "harnessFailures": 1, "providerFailures": 1})
        self.assertEqual(setups["pi-task-driven"]["harnessFailureTypes"], {"E": 1})
        self.assertAlmostEqual(setups["pi-task-driven"]["solveRate"], 1 / 3, msg="provider failures are in the denominator")
        self.assertEqual((setups["pi-task-driven"]["overDeclaredLimit"], setups["pi-task-driven"]["maxAgentSec"]), (1, 400))
        self.assertEqual((setups["pi-task-driven"]["costCompleteTrials"], setups["pi-task-driven"]["costSources"]), (2, ["catalog", "unpriced"]))
        self.assertAlmostEqual(setups["pi"]["solveRate"], 0.5)
        comparisons = {(c["setup"], c["baseline"]): c for c in summary["comparisons"]}
        self.assertEqual(set(comparisons), {("pi-task-driven", "pi"), ("pi-task-driven_entry", "pi"),
                                            ("pi-task-driven_entry", "pi-task-driven")})
        self.assertEqual(comparisons[("pi-task-driven_entry", "pi-task-driven")]["kind"], "same mode without settings")
        self.assertEqual(comparisons[("pi-task-driven_entry", "pi")]["pairedTrials"], 2)
        self.assertAlmostEqual(comparisons[("pi-task-driven_entry", "pi")]["costRatio"], 4.0)
        self.assertEqual(comparisons[("pi-task-driven", "pi")]["costPairs"], 1, "only trials with a complete cost compare cost")


class ControlsAndResumeTest(unittest.TestCase):
    def test_cleanup_removes_only_container_and_network_ids_from_the_run(self):
        own = "task-0__nop__123456789abc__env"
        rows = {("ps", "-a"): f"own-container {own}\nforeign-container task-0__nop__abcdef123456__env\n",
                ("network", "ls"): f"own-network {own}\nforeign-network unrelated__123456789abc__env\n"}
        removed = []

        def run(args, **_kwargs):
            key = tuple(args[1:3])
            if key in rows:
                return SimpleNamespace(stdout=rows[key])
            removed.append(args[1:])
            return SimpleNamespace(stdout="")

        with tempfile.TemporaryDirectory() as directory, mock.patch("harbor_benchmark.subprocess.run", side_effect=run):
            harbor_benchmark.cleanup_trial_projects(plan_fixture(Path(directory)))
        self.assertEqual(removed, [["rm", "-f", "own-container"], ["network", "rm", "own-network"]])

    def test_capacity_probe_removes_allocated_networks_when_the_pool_runs_out(self):
        commands = []

        def run(args, **_kwargs):
            commands.append(args)
            if len(commands) == 3:
                raise subprocess.CalledProcessError(1, args, stderr="no address pool left")

        with mock.patch("harbor_benchmark.subprocess.run", side_effect=run):
            with self.assertRaisesRegex(RuntimeError, "only 2 of 3 trial networks"):
                harbor_benchmark.require_trial_networks(3)
        self.assertEqual(commands[-1], ["docker", "network", "rm", commands[0][-1], commands[1][-1]])

    def test_ungraded_controls_pause_the_run_and_resume_only_ungraded_controls(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            plan = plan_fixture(root)
            grades, broken, state = {}, ("task-0", "oracle"), {"leave_broken": True}

            def receipt(_config, task, name):
                score = grades.get((task["id"], name))
                return None if score is None else SimpleNamespace(
                    reward_valid=True, exception_info=None, verifier_result=SimpleNamespace(rewards={"reward": score}))

            async def dispatch(configs, _parallel, done, agent_of):
                for config, item in configs:
                    task, name = item
                    self.assertEqual(agent_of(item), name, "a control's agent is its name")
                    if (task["id"], name) == broken and state["leave_broken"]:
                        continue
                    grades[task["id"], name] = int(name == "oracle" and task["id"] != "task-1")
                    done(config, item)

            with mock.patch("harbor_benchmark.load_plan", return_value=plan), mock.patch("harbor_benchmark.require_docker"), \
                 mock.patch("harbor_benchmark.cleanup_trial_projects"), \
                 mock.patch("harbor_benchmark.require_trial_networks") as probe, \
                 mock.patch("harbor_benchmark.receipt", side_effect=receipt), \
                 mock.patch("harbor_benchmark.run_trials", side_effect=dispatch) as trials:
                with self.assertRaisesRegex(RuntimeError, "1 control.*valid grade"):
                    asyncio.run(harbor_benchmark.run_controls(root, 2))
                self.assertFalse((root / "controls.json").exists())
                state["leave_broken"] = False
                controls = asyncio.run(harbor_benchmark.run_controls(root, 2))
                self.assertEqual([(task["id"], name) for _, (task, name) in trials.call_args.args[0]], [broken])
                self.assertTrue(controls["task-0"]["eligible"])
                self.assertFalse(controls["task-1"]["eligible"])
                self.assertEqual(probe.call_args_list, [mock.call(2), mock.call(1)])

    def test_controls_skip_the_oracle_for_a_task_without_a_reference(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            plan = plan_fixture(root)
            plan["tasks"][1]["reference"] = False
            grades, started = {}, []

            def receipt(_config, task, name):
                score = grades.get((task["id"], name))
                return None if score is None else SimpleNamespace(
                    reward_valid=True, exception_info=None, verifier_result=SimpleNamespace(rewards={"reward": score}))

            async def dispatch(configs, _parallel, done, agent_of):
                for config, item in configs:
                    task, name = item
                    started.append((task["id"], name))
                    grades[task["id"], name] = int(name == "oracle")
                    done(config, item)

            with mock.patch("harbor_benchmark.load_plan", return_value=plan), mock.patch("harbor_benchmark.require_docker"), \
                 mock.patch("harbor_benchmark.cleanup_trial_projects"), mock.patch("harbor_benchmark.require_trial_networks"), \
                 mock.patch("harbor_benchmark.receipt", side_effect=receipt), \
                 mock.patch("harbor_benchmark.run_trials", side_effect=dispatch):
                controls = asyncio.run(harbor_benchmark.run_controls(root, 2))
            self.assertEqual([name for task, name in started if task == "task-1"], ["nop"])
            self.assertEqual([name for task, name in started if task == "task-0"], ["nop", "oracle"])
            self.assertEqual(controls["task-1"], {"nop": 0, "oracle": None, "eligible": True})
            self.assertEqual(controls["task-0"], {"nop": 0, "oracle": 1, "eligible": True})
            self.assertEqual(json.loads((root / "controls.json").read_text()), controls)
            self.assertEqual(harbor_benchmark.read_controls(root, plan), controls)
            for task, entry in (("task-0", {"nop": 0, "oracle": None, "eligible": True}),
                                ("task-1", {"nop": 0, "oracle": 1, "eligible": True}),
                                ("task-1", {"nop": 1, "oracle": None, "eligible": True}),
                                ("task-1", {"nop": 0, "eligible": True})):
                (root / "controls.json").write_text(json.dumps({**controls, task: entry}))
                with self.subTest(task=task, entry=entry), self.assertRaisesRegex(ValueError, f"eligibility for {task}"):
                    harbor_benchmark.read_controls(root, plan)
            summary = harbor_benchmark.write_report(root, plan, [], controls)
            page = (root / "report.html").read_text()
        self.assertEqual(summary["eligibleWithoutReference"], ["task-1"])
        self.assertIn("1 of them (task-1) eligible without a reference control", page)

    def live(self, root, environ):
        with mock.patch("harbor_benchmark.implementation_identity", return_value="frozen"), \
             mock.patch.dict(os.environ, environ, clear=True), mock.patch("harbor_benchmark.require_docker"), \
             mock.patch("harbor_benchmark.require_trial_networks"), mock.patch("harbor_benchmark.cleanup_trial_projects"), \
             mock.patch("harbor_benchmark.write_report"), mock.patch("harbor_benchmark.collect"), \
             mock.patch("harbor_benchmark.run_trials") as trials:
            asyncio.run(harbor_benchmark.run_live(root, 9))
        return trials

    def test_live_needs_the_named_keys_before_any_trial(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            plan = plan_fixture(root)
            write_plan(root, plan)
            write_control_fixture(root, plan)
            for environ, missing in (({}, "ACME_KEY"), ({"ACME_KEY": "a"}, "RANKER_KEY")):
                with self.subTest(missing=missing), self.assertRaisesRegex(ValueError, f"{missing} is required.*no model calls"):
                    self.live(root, environ)
            self.live(root, {"ACME_KEY": "a", "RANKER_KEY": "r"}).assert_called_once()

    def test_resume_reschedules_interrupted_and_provider_failed_trials_failed_first(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            plan = plan_fixture(root)
            write_plan(root, plan)
            write_control_fixture(root, plan)
            items = list(work_items(root, plan, ["task-0"]))
            self.assertEqual(len(items), 6)
            self.assertEqual((items[3][1]["id"], items[3][2]), ("pi-task-driven", 2))
            finished, partial, cancelled, provider = [trial_config(root, plan, *item) for item in (*items[:3], items[3])]
            dirs = [config.trials_dir / config.trial_name for config in (finished, partial, cancelled, provider)]
            for path in dirs:
                path.mkdir(parents=True)
                (path / "log").write_text("original")
            (dirs[0] / "result.json").write_text("{}")
            (dirs[2] / "result.json").write_text('{"exception_info": {"exception_type": "CancelledError"}}')
            (dirs[3] / "result.json").write_text('{"agent_result": {"metadata": {"chungus": {"state": "provider_error"}}}}')

            pending = [items[3], items[1], items[2], items[4], items[5]]

            async def check_pending(configs, parallel, *args, **kwargs):
                self.assertEqual(parallel, 9)
                self.assertEqual([item for _, item in configs], pending,
                                 "the provider-failed trial runs first, then the rest in their usual order")
                self.assertTrue(all(path.is_dir() for path in dirs), "no folder is moved aside before its own trial starts")
                return await run_trials(configs, parallel, *args, **kwargs)

            started = []
            with mock.patch("harbor_benchmark.implementation_identity", return_value="frozen"):
                self.assertEqual(harbor_benchmark.resume_plan(root), {"version": "fixture", "parallel": 4, "remaining": 5,
                                                                      **FROZEN_SELECTION})
                self.assertTrue(dirs[1].is_dir(), "preflight does not change trial records")
                with mock.patch.dict(os.environ, {"ACME_KEY": "a", "RANKER_KEY": "r"}), mock.patch("harbor_benchmark.require_docker"), \
                     mock.patch("harbor_benchmark.require_trial_networks"), mock.patch("harbor_benchmark.cleanup_trial_projects"), \
                     mock.patch("harbor_benchmark.collect"), mock.patch("harbor_benchmark.write_report"), \
                     mock.patch("sys.stdout", new_callable=io.StringIO), \
                     mock.patch("harbor_benchmark.Trial.create", new=fake_harbor(root, plan, lambda _item: graded(1), started)), \
                     mock.patch("harbor_benchmark.run_trials", side_effect=check_pending):
                    asyncio.run(harbor_benchmark.run_live(root, 9))
            self.assertEqual(started, [(item, False) for item in pending], "each earlier attempt is moved aside as its trial starts")
            self.assertTrue((dirs[0] / "result.json").is_file(), "a finished trial is kept")
            self.assertEqual((dirs[0] / "result.json").read_text(), "{}")
            self.assertEqual(len(list(root.glob("trials/*/*.provider-failure-*/log"))), 1)
            self.assertEqual(len(list(root.glob("trials/*/*.interrupted-*/log"))), 2)
            phases = [json.loads(line) for line in (root / "phases.jsonl").read_text().splitlines()]
            self.assertEqual([(p["phase"], p["parallel"]) for p in phases], [("live", 9)])
            with mock.patch("harbor_benchmark.implementation_identity", return_value="changed"):
                with self.assertRaisesRegex(ValueError, "implementation changed"):
                    harbor_benchmark.resume_plan(root)

    def live_with_fake_harbor(self, root, plan, receipt_for, parallel):
        """run_live with fake_harbor in place of Harbor's trials. Returns the trials started and live's error, if any."""
        started, error = [], None
        with mock.patch("harbor_benchmark.implementation_identity", return_value="frozen"), \
             mock.patch.dict(os.environ, {"ACME_KEY": "a", "RANKER_KEY": "r"}), mock.patch("harbor_benchmark.require_docker"), \
             mock.patch("harbor_benchmark.require_trial_networks"), mock.patch("harbor_benchmark.cleanup_trial_projects"), \
             mock.patch("sys.stdout", new_callable=io.StringIO), \
             mock.patch("harbor_benchmark.Trial.create", new=fake_harbor(root, plan, receipt_for, started)):
            try:
                asyncio.run(harbor_benchmark.run_live(root, parallel))
            except RuntimeError as stopped:
                error = str(stopped)
        return started, error

    def test_a_trial_that_never_starts_keeps_its_provider_failure_for_the_next_resume(self):
        # Three earlier provider failures, one trial at a time, and the first fails on the provider again.
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            plan = plan_fixture(root)
            write_plan(root, plan)
            write_control_fixture(root, plan)
            items = list(work_items(root, plan, ["task-0"]))
            failed = items[1:4]
            self.assertEqual([(item[1]["id"], item[2]) for item in failed],
                             [("pi-task-driven", 1), ("pi-task-driven_entry", 1), ("pi-task-driven", 2)])
            provider = {**graded(0), "agent_result": {"metadata": {"chungus": {"state": "provider_error"}}}}
            for task, setup, attempt in failed:
                saved_trial(trial_config(root, plan, task, setup, attempt),
                            {**provider, "task_name": task["taskName"], "task_checksum": task["taskChecksum"],
                             "agent_info": {"name": "chungus"}})

            started, error = self.live_with_fake_harbor(root, plan, lambda _item: provider, 1)
            self.assertRegex(error, "failed on the model provider")
            self.assertEqual(started, [(failed[0], False)], "only the failed trial ran, its earlier attempt moved aside")
            for item in failed[1:]:
                config = trial_config(root, plan, *item)
                self.assertTrue((config.trials_dir / config.trial_name / "result.json").is_file(),
                                "a trial that never started keeps its receipt")
            summary = json.loads((root / "summary.json").read_text())["setups"]
            self.assertEqual({key: summary["pi-task-driven"][key] for key in ("trials", "providerFailures", "rerunAttempts")},
                             {"trials": 2, "providerFailures": 2, "rerunAttempts": {"provider failure": 1}})
            self.assertEqual({key: summary["pi-task-driven_entry"][key] for key in ("trials", "providerFailures", "rerunAttempts")},
                             {"trials": 1, "providerFailures": 1, "rerunAttempts": {}})

            started, error = self.live_with_fake_harbor(root, plan, lambda _item: graded(1), 1)
            self.assertIsNone(error)
            self.assertEqual([item for item, _ in started], [*failed, items[0], items[4], items[5]],
                             "the next resume runs every provider failure first")
            self.assertFalse(any(existed for _, existed in started), "each earlier attempt is moved aside before its trial")

    def live_with_a_provider_failure(self, root, after_done):
        """run_live where the first finished trial failed on the provider. Returns the error, write_report and the
        keep_starting that live passed to run_trials."""
        passed = {}

        async def one_trial(configs, _parallel, done, agent_of, keep_starting):
            self.assertEqual([agent_of(item) for _, item in configs[:3]], ["pi", "chungus", "chungus"])
            passed["keep_starting"] = keep_starting
            self.assertTrue(keep_starting(), "trials start until one fails on the provider")
            done(*configs[0])
            return after_done(configs)

        failed = {"task": "task-0", "setup": "pi-task-driven", "attempt": 1, "outcome": "provider failure", "error": None,
                  "chungusState": "provider_error", "reward": 0, "agentSec": 30}
        with mock.patch("harbor_benchmark.implementation_identity", return_value="frozen"), \
             mock.patch.dict(os.environ, {"ACME_KEY": "a", "RANKER_KEY": "r"}), mock.patch("harbor_benchmark.require_docker"), \
             mock.patch("harbor_benchmark.require_trial_networks"), mock.patch("harbor_benchmark.cleanup_trial_projects"), \
             mock.patch("harbor_benchmark.collect"), mock.patch("harbor_benchmark.write_report") as report, \
             mock.patch("harbor_benchmark.trial_row", return_value=failed), mock.patch("sys.stdout", new_callable=io.StringIO), \
             mock.patch("harbor_benchmark.run_trials", side_effect=one_trial):
            with self.assertRaises(RuntimeError) as stopped:
                asyncio.run(harbor_benchmark.run_live(root, 9))
        return str(stopped.exception), report, passed["keep_starting"]

    def test_live_stops_starting_trials_after_a_provider_failure(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            plan = plan_fixture(root)
            write_plan(root, plan)
            write_control_fixture(root, plan)
            message, report, keep_starting = self.live_with_a_provider_failure(
                root, lambda configs: [item for _, item in configs[1:]])
            self.assertRegex(message, "failed on the model provider.*Resume")
            self.assertEqual(report.call_count, 2, "the report is written after the trial and again before stopping")
            self.assertFalse(keep_starting(), "no trial starts after a provider failure")

            def could_not_run(_configs):
                raise TrialsNotRun("1 trial(s) could not run; see the lines above. Settled trials are kept.")
            message, report, _ = self.live_with_a_provider_failure(root, could_not_run)
            self.assertRegex(message, "^task-0 pi-task-driven attempt 1 failed on the model provider.*Resume.*"
                                      r" 1 trial\(s\) could not run")
            self.assertEqual(report.call_count, 2)

    def test_resume_and_live_refuse_changed_frozen_inputs(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            plan = plan_fixture(root)
            write_plan(root, plan)
            write_control_fixture(root, plan)
            settings = root / plan["setups"][2]["settingsFile"]
            with mock.patch("harbor_benchmark.implementation_identity", return_value="frozen"), \
                 mock.patch("harbor_benchmark.require_docker"), mock.patch("harbor_benchmark.run_trials") as trials:
                settings.write_text('{"modified": true}')
                with self.assertRaisesRegex(ValueError, "Frozen setup settings changed: pi-task-driven_entry"):
                    harbor_benchmark.resume_plan(root)
                settings.write_text("{}")
                self.assertEqual(harbor_benchmark.resume_plan(root)["remaining"], 6)
                (root / plan["tasks"][0]["package"] / "modified").write_text("changed")
                with self.assertRaisesRegex(ValueError, "Frozen task package changed: task-0"):
                    asyncio.run(harbor_benchmark.run_live(root, 9))
                trials.assert_not_called()

    def test_resume_preflight_accepts_an_interrupted_control_phase(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            write_plan(root, plan_fixture(root))
            with mock.patch("harbor_benchmark.implementation_identity", return_value="frozen"):
                self.assertEqual(harbor_benchmark.resume_plan(root),
                                 {"version": "fixture", "parallel": 4, "remaining": 18, "controlsPending": True,
                                  **FROZEN_SELECTION})


def chatty_source(rows, dates=None):
    """A benchmark kind that prints progress to stdout while it reads its data, as a dataset download does."""
    def load(settings, fetch):
        print("Using validated pinned dataset cache.")
        return {"dataset": "d", "revision": "r", "rows": [{"id": row} for row in rows]}

    def cohort_ids(settings):
        print("Reading the cohort.")
        return list(rows)
    return SimpleNamespace(load=load, cohort_ids=cohort_ids,
                           published=lambda found: dates or {row: ["2026-05-20", "2026-05-21"] for row in rows})


class ReviewTest(unittest.TestCase):
    def test_review_reads_cutoffs_and_dates_from_data_and_never_refuses_a_missing_cutoff(self):
        fetched = []
        source = SimpleNamespace(load=lambda settings, fetch: fetched.append(fetch) or {"dataset": "d", "revision": "r",
                                                                                        "rows": [{"id": t} for t in "abcd"]},
                                 published=lambda found: {"a": ["2026-05-20", "2026-05-21"], "b": ["2026-05-01", "2026-05-02"],
                                                          "c": [None, "2026-05-20"], "d": []})
        settings = {"benchmark": "fixture", "cutoffs": {"acme/big": "2026-05-10"}, "file": "s.json"}
        with mock.patch.dict(harbor_benchmark.SOURCES, {"fixture": source}), \
             mock.patch("harbor_benchmark.load_settings", return_value=settings):
            known = harbor_benchmark.review(None, "acme/big")
            unknown = harbor_benchmark.review(None, "acme/other")
        self.assertEqual(fetched, [False, False], "the review downloads nothing")
        # A task without a known issue or fix date is neither after nor before the cutoff.
        self.assertEqual((known["tasks"], known["afterCutoff"], known["notAfterCutoff"], known["dateUnknown"]),
                         (4, 1, ["b"], ["c", "d"]))
        self.assertEqual((known["benchmark"], known["dataset"], known["revision"], known["cutoff"], known["notes"]),
                         ("fixture", "d", "r", "2026-05-10", []))
        self.assertEqual((unknown["afterCutoff"], unknown["notAfterCutoff"], unknown["dateUnknown"]), (None, None, ["c", "d"]))
        self.assertRegex(unknown["notes"][0], "No training cutoff for acme/other")
        self.assertNotIn("controls", known)

    def test_progress_a_kind_prints_while_reading_its_data_does_not_reach_a_json_reply(self):
        settings = {"benchmark": "fixture", "cutoffs": {}, "file": "s.json", "release": "/release", "runs": "/runs",
                    "attempts": 1, "parallel": 1, "setups": [{"agent": "pi"}]}
        for phase in (["review", "--model", "acme/big"], ["setups"]):
            with self.subTest(phase=phase[0]), mock.patch.dict(harbor_benchmark.SOURCES, {"fixture": chatty_source(["a"])}), \
                 mock.patch("harbor_benchmark.load_settings", return_value=settings), \
                 mock.patch("sys.argv", ["harbor_benchmark.py", *phase]), \
                 mock.patch("sys.stdout", new_callable=io.StringIO) as out, mock.patch("sys.stderr", new_callable=io.StringIO) as err:
                harbor_benchmark.main()
                self.assertEqual(json.loads(out.getvalue())["benchmark"], "fixture")
                self.assertRegex(err.getvalue(), "Using validated pinned dataset cache|Reading the cohort")

    def prepared(self, root, model="acme/big", identity="frozen", built=True, kind="fixture", cohort="cohort.json", **source):
        """Review a fixture run (three tasks, one passing its controls) that was prepared from /elsewhere/bench.json for the
        fixture kind's release d r and cohort.json; `kind`, `cohort` and `source` change what the review or the plan says.
        Chungus here is a fixture package, built unless `built` is false, whose fingerprint is `identity`."""
        package = root / "chungus"
        shutil.rmtree(package, ignore_errors=True)
        if built:
            (package / harbor_benchmark.BUILT_CLI).parent.mkdir(parents=True)
            (package / harbor_benchmark.BUILT_CLI).write_text("cli")
        (root / "cohort.json").write_text('{"tasks": []}')
        write_plan(root, plan_fixture(root, benchmark="fixture", settings={"file": "/elsewhere/bench.json"},
                                      source={"dataset": "d", "revision": "r", **source,
                                              "cohort": {"path": str(root / "cohort.json"),
                                                         "sha256": sha((root / "cohort.json").read_bytes())}}))
        settings = {"benchmark": kind, "cutoffs": {model: "2026-05-10"}, "file": "s.json", "cohort": str(root / cohort)}
        with mock.patch.dict(harbor_benchmark.SOURCES, {kind: chatty_source([f"task-{i}" for i in range(3)])}), \
             mock.patch("harbor_benchmark.load_settings", return_value=settings), \
             mock.patch("harbor_benchmark.implementation_identity", return_value=identity), \
             mock.patch("harbor_benchmark.ROOT", package), mock.patch("sys.stdout", new_callable=io.StringIO):
            return harbor_benchmark.review(None, model, root)

    def test_review_of_a_prepared_run_reports_how_its_controls_graded(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            write_control_fixture(root, plan_fixture(root))
            reviewed = self.prepared(root)
            self.assertEqual((reviewed["tasks"], reviewed["controls"], reviewed["notes"]), (3, {"tasks": 3, "eligible": 1}, []))
            other = self.prepared(root, model="acme/other")
            self.assertEqual((other["controls"], other["notes"]),
                             ({"tasks": 3, "eligible": 1}, [f"{root} was prepared with acme/big, not acme/other."]))
            # A run prepared by other code can still be reviewed; only live and resume refuse it.
            changed = self.prepared(root, identity="other")
            self.assertEqual((changed["controls"], changed["notes"]), ({"tasks": 3, "eligible": 1},
                             ["Chungus changed since this run was prepared; live and resume will refuse it."]))
            unbuilt = self.prepared(root, built=False)
            self.assertEqual((unbuilt["controls"], unbuilt["notes"]), ({"tasks": 3, "eligible": 1},
                             ["Chungus is not built here, so whether it changed since this run was prepared is unknown."]))
            (root / "controls.json").unlink()
            pending = self.prepared(root)
            self.assertNotIn("controls", pending)
            self.assertEqual(pending["notes"], [f"The controls of {root} have not finished; run /chungus benchmark resume {root}."])

    def test_review_refuses_a_run_prepared_from_other_settings(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            (root / "other-cohort.json").write_text('{"tasks": ["x"]}')
            for changes in ({"kind": "other-kind"}, {"cohort": "other-cohort.json"}, {"dataset": "other"}, {"revision": "r2"}):
                revision = changes.get("revision", "r")
                refusal = f"{root} was prepared from /elsewhere/bench.json (fixture {revision}); review it with --settings that file"
                with self.subTest(changes=changes), self.assertRaisesRegex(ValueError, "^" + re.escape(refusal) + "$"):
                    self.prepared(root, **changes)

    def test_review_refuses_a_folder_that_is_not_a_prepared_run(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            settings = {"benchmark": "fixture", "cutoffs": {}, "file": "s.json", "cohort": str(root / "cohort.json")}
            with mock.patch.dict(harbor_benchmark.SOURCES, {"fixture": chatty_source(["a"])}), \
                 mock.patch("harbor_benchmark.load_settings", return_value=settings), mock.patch("sys.stdout", new_callable=io.StringIO), \
                 self.assertRaisesRegex(ValueError, "^" + re.escape(f"{root} is not a prepared benchmark run") + "$"):
                harbor_benchmark.review(None, "acme/big", root)

    def test_review_takes_its_settings_model_and_run_from_the_command_line(self):
        with tempfile.TemporaryDirectory() as directory:
            argv = ["harbor_benchmark.py", "review", "--settings", "s.json", "--model", "acme/big", "--output", directory]
            with mock.patch("harbor_benchmark.review", return_value={"benchmark": "fixture"}) as review, \
                 mock.patch("sys.argv", argv), mock.patch("sys.stdout", new_callable=io.StringIO) as out:
                harbor_benchmark.main()
        self.assertEqual(review.call_args.args, (Path("s.json"), "acme/big", Path(directory).resolve()))
        self.assertEqual(json.loads(out.getvalue()), {"benchmark": "fixture"})


class CommandLineTest(unittest.TestCase):
    def test_setups_lists_what_a_settings_file_would_run_without_preparing(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            (root / "cohort.json").write_text(json.dumps({"schemaVersion": 1, "dataset": "d", "revision": "r",
                                                          "sourceTreeSha256": "0" * 64, "networkMode": "no-network",
                                                          "tasks": [{"id": "a"}, {"id": "b"}]}))
            (root / "s.json").write_text(json.dumps({"research": {
                "decision": {"mode": "chat-json", "model": {"provider": "ranker", "id": "small"}}}}))
            settings = root / "bench.json"
            settings.write_text(json.dumps({"cohort": "cohort.json", "attempts": 1, "tasks": ["b"], "release": "release",
                                            "runs": "runs", "cutoffs": {"acme/big": "2026-05-18"},
                                            "setups": [{"agent": "pi"}, {"mode": "chungus-gorilla", "settings": "s.json"}]}))
            with mock.patch("sys.stdout", new_callable=io.StringIO) as out, \
                 mock.patch("sys.argv", ["harbor_benchmark.py", "setups", "--settings", str(settings)]):
                harbor_benchmark.main()
            described = json.loads(out.getvalue())
            self.assertFalse((root / "runs").exists(), "setups writes nothing")
        self.assertEqual(described["benchmark"], "swe-rebench")
        self.assertEqual([s["id"] for s in described["setups"]], ["pi", "chungus-gorilla_s"])
        self.assertEqual([(s["decisionModel"], s["decisionMode"]) for s in described["setups"]],
                         [(None, None), ("ranker/small", "chat-json")])
        self.assertEqual((described["decisionModels"], described["tasks"], described["trials"]), (["ranker/small"], 1, 2))
        # What the Pi commands read: where runs go and the release. The review phase reads the cutoffs itself.
        self.assertEqual((described["settings"], described["release"], described["runs"]),
                         (str(settings), str(root / "release"), str(root / "runs")))
        self.assertEqual({"review", "cutoffs"} & described.keys(), set())

    def test_a_folder_that_is_not_a_prepared_run_is_refused_in_one_line(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory).resolve()
            (folder / "file").write_text("not a folder")
            for phase in ("resume", "report", "cleanup"):
                for output in (folder, folder / "file"):
                    with self.subTest(phase=phase, output=output.name), \
                         mock.patch("sys.argv", ["harbor_benchmark.py", phase, "--output", str(output)]), \
                         mock.patch("sys.stderr", new_callable=io.StringIO) as err:
                        with self.assertRaises(SystemExit) as stop:
                            harbor_benchmark.main()
                        self.assertEqual((stop.exception.code, err.getvalue()), (1, f"{output} is not a prepared benchmark run\n"))

    def test_a_refused_choice_is_one_line_on_stderr_with_exit_status_1(self):
        with tempfile.TemporaryDirectory() as directory:
            settings = Path(directory) / "bench.json"
            settings.write_text(json.dumps({"attempts": 0}))
            with mock.patch("sys.argv", ["harbor_benchmark.py", "setups", "--settings", str(settings)]), \
                    mock.patch("sys.stderr", new_callable=io.StringIO) as err, self.assertRaises(SystemExit) as stop:
                harbor_benchmark.main()
        self.assertEqual((stop.exception.code, err.getvalue()), (1, "Benchmark setting attempts must be a positive integer\n"))

    def test_prepare_reports_how_many_controls_run_one_or_two_per_task(self):
        # Every task runs the nop control; only a task with a reference solution also runs the oracle.
        plan = {"tasks": [{"reference": True}, {"reference": False}, {"reference": True}], "setups": ["a", "b"], "attempts": 2,
                "parallel": 3}
        argv = ["harbor_benchmark.py", "prepare", "--output", "/nonexistent/run", "--model", "acme/big", "--thinking", "high",
                "--allow-host", "api.acme.test", "--key-env", "ACME_KEY"]
        with mock.patch("sys.argv", argv), mock.patch("harbor_benchmark.prepare", return_value=plan), \
                mock.patch("sys.stdout", new_callable=io.StringIO) as out:
            harbor_benchmark.main()
        self.assertEqual(json.loads(out.getvalue()), {"tasks": 3, "setups": 2, "attempts": 2, "parallel": 3, "trials": 12,
                                                      "controls": 5})

    def test_prepare_requires_the_model_thinking_hosts_and_key_name(self):
        for missing in ("--model", "--thinking", "--allow-host", "--key-env"):
            argv = ["harbor_benchmark.py", "prepare", "--output", "/nonexistent/run", "--model", "acme/big", "--thinking", "high",
                    "--allow-host", "api.acme.test", "--key-env", "ACME_KEY"]
            index = argv.index(missing)
            del argv[index:index + 2]
            with self.subTest(missing=missing), mock.patch("sys.argv", argv), mock.patch("sys.stderr", new_callable=io.StringIO), \
                    self.assertRaises(SystemExit):
                harbor_benchmark.main()


if __name__ == "__main__":
    unittest.main()
