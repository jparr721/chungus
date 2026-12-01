"""Harbor configuration checks only; no trial or provider calls."""
import asyncio
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

from harbor.agents.installed.pi import Pi
from harbor_agent import NVM_HOME_LINK, ChungusPi, NativePi
from harbor_pair import derived_package, trial_config, reward, MODEL, PI_VERSION
from inspect_swe_rebench import Task, sha, tree_digest
from run_swe_rebench_controls import validate_source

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
    """A one-task release whose instruction.md has CRLF line endings, and its reviewed cohort row."""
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


class _StopAfterLink(Exception):
    pass


class InferenceEndpointTest(unittest.TestCase):
    def test_both_arms_resolve_the_same_allowlisted_inference_endpoint(self):
        # Harbor adds only this host to the agent phase's network allowlist.
        root = Path(__file__).resolve().parents[3]
        options = {"version": PI_VERSION, "reasoning_effort": "medium", "max_turns": 20}
        with tempfile.TemporaryDirectory() as directory, mock.patch.dict(os.environ, {"OPENAI_API_KEY": "fixture-not-a-key"}):
            native = NativePi(logs_dir=Path(directory) / "native", model_name=MODEL, **options)
            chungus = ChungusPi(logs_dir=Path(directory) / "chungus", model_name=MODEL, package_root=root,
                                version_label="fixture", calls=20, **options)
            self.assertEqual(native.model_connection.inference_base_url, "https://api.openai.com/v1")
            self.assertEqual(chungus.model_connection.inference_base_url, native.model_connection.inference_base_url)


class NvmHomeTest(unittest.TestCase):
    def test_link_follows_xdg_config_home_only_when_needed(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            home, xdg = root / "home", root / "xdg"
            home.mkdir()
            env = {"HOME": str(home), "XDG_CONFIG_HOME": str(xdg), "PATH": os.environ["PATH"]}
            subprocess.run(["bash", "-c", NVM_HOME_LINK], env=env, check=True)
            self.assertEqual(os.readlink(home / ".nvm"), str(xdg / "nvm"))
            subprocess.run(["bash", "-c", NVM_HOME_LINK], env=env, check=True)  # idempotent
            plain = root / "plain"
            plain.mkdir()
            subprocess.run(["bash", "-c", NVM_HOME_LINK], env={"HOME": str(plain), "PATH": os.environ["PATH"]}, check=True)
            self.assertFalse(os.path.lexists(plain / ".nvm"))

    def test_both_arms_link_nvm_home_before_harbor_installs_pi(self):
        for cls in (NativePi, ChungusPi):
            agent = cls.__new__(cls)
            commands = []

            async def record(_self, _environment, command, **_kwargs):
                commands.append(command)

            async def harbor_install(_self, _environment):
                commands.append("harbor-pi-install")
                raise _StopAfterLink()

            with mock.patch.object(cls, "exec_as_agent", record), mock.patch.object(Pi, "install", harbor_install):
                with self.assertRaises(_StopAfterLink):
                    asyncio.run(agent.install(SimpleNamespace(default_user=None)))
            self.assertEqual(commands, [NVM_HOME_LINK, "harbor-pi-install"], cls.__name__)
        self.assertEqual(NativePi.name(), "pi")


class HarborPairTest(unittest.TestCase):
    def test_same_task_model_pi_version_effort_and_turn_budget(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "task").mkdir()
            plan = {"budgetCalls": 20, "version": "fixture"}
            pi = trial_config(root, plan, "pi")
            chungus = trial_config(root, plan, "chungus")
            self.assertEqual(pi.task, chungus.task)
            self.assertEqual(pi.agent.model_name, MODEL)
            self.assertEqual(chungus.agent.model_name, MODEL)
            for key, expected in (("version", PI_VERSION), ("reasoning_effort", "medium"), ("max_turns", 20)):
                self.assertEqual(pi.agent.kwargs[key], expected)
                self.assertEqual(chungus.agent.kwargs[key], expected)
            self.assertEqual(chungus.agent.import_path, "harbor_agent:ChungusPi")
            self.assertEqual(pi.agent.import_path, "harbor_agent:NativePi")
            # Neither model arm inherits the task's 3000 s agent deadline or Harbor's 360 s install limit.
            self.assertEqual(pi.agent.override_timeout_sec, chungus.agent.override_timeout_sec)
            self.assertGreaterEqual(pi.agent.override_timeout_sec, 7 * 24 * 3600)
            for trial in (pi, chungus):
                self.assertGreaterEqual(trial.agent.override_setup_timeout_sec, 7 * 24 * 3600)
            for name in ("pi", "chungus", "nop", "oracle"):
                trial = trial_config(root, plan, name)
                self.assertGreaterEqual(trial.verifier.override_timeout_sec, 7 * 24 * 3600)
                self.assertGreaterEqual(trial.environment_build_timeout_multiplier, 7 * 24 * 3600)
            self.assertEqual(trial_config(root, plan, "nop").agent.name, "nop")
            self.assertEqual(trial_config(root, plan, "oracle").agent.name, "oracle")
            with self.assertRaises(ValueError):
                trial_config(root, plan, "other")

    def test_no_model_turn_limit_unless_one_is_requested(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "task").mkdir()
            plan = {"budgetCalls": None, "version": "fixture"}
            pi = trial_config(root, plan, "pi")
            chungus = trial_config(root, plan, "chungus")
            self.assertNotIn("max_turns", pi.agent.kwargs)
            self.assertNotIn("max_turns", chungus.agent.kwargs)
            self.assertIsNone(chungus.agent.kwargs["calls"])
        options = {"version": PI_VERSION, "reasoning_effort": "medium"}
        with tempfile.TemporaryDirectory() as directory, mock.patch.dict(os.environ, {"OPENAI_API_KEY": "fixture-not-a-key"}):
            ChungusPi(logs_dir=Path(directory), model_name=MODEL, package_root=Path(__file__).resolve().parents[3],
                      version_label="fixture", calls=None, **options)

    def test_invalid_native_grades_are_unknown(self):
        result = SimpleNamespace(reward_valid=True, exception_info=None,
                                 verifier_result=SimpleNamespace(rewards={"reward": 0}))
        self.assertEqual(reward(result), 0)
        result.exception_info = object()
        self.assertIsNone(reward(result))
        self.assertIsNone(reward(None))


class ReviewedInstructionTest(unittest.TestCase):
    def test_a_derived_package_must_give_agents_the_reviewed_instruction(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            release, row = release_fixture(root)
            task, _ = derived_package(release, root / "accepted", row)
            self.assertEqual(task.instruction, "line one\nline two\n")
            with self.assertRaisesRegex(ValueError, "^Harbor's instruction differs from the reviewed task instruction$"):
                derived_package(release, root / "refused", {**row, "instructionSha256": row["statementSha256"]})

    def test_preparation_refuses_a_cohort_instruction_hash_the_release_does_not_have(self):
        row = {"id": "fixture-1", "taskSha256": "a" * 64, "statementSha256": "b" * 64, "instructionSha256": "c" * 64,
               "verifierSha256": "d" * 64, "harborTaskChecksum": "e" * 64, "harborTaskName": "fixture/fixture-1",
               "image": "fixture@sha256:" + "f" * 64}
        scope = {"sourceTreeSha256": "0" * 64, "tasks": [row]}
        inventory = {"sourceTreeSha256": "0" * 64, "tasks": [{**row, "offlineDeclared": True}]}
        with mock.patch("run_swe_rebench_controls.inspect", return_value=inventory):
            self.assertIn("fixture-1", validate_source(Path("release"), scope))
            with self.assertRaisesRegex(ValueError, "^Control task differs from reviewed package$"):
                validate_source(Path("release"), {**scope, "tasks": [{**row, "instructionSha256": "1" * 64}]})


if __name__ == "__main__":
    unittest.main()
