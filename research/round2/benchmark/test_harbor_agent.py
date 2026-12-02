"""The benchmark's Harbor agents: standalone Pi, and Chungus run through its normal command line.

No trial, container or provider call: Harbor's environment and exec are fakes.
"""
import asyncio
import hashlib
import json
import os
from pathlib import Path
import shlex
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

from harbor.agents.installed.pi import Pi
from harbor_agent import NVM_HOME_LINK, REMOTE, ChungusPi, NativePi, package_versions

INSTRUCTION = "Fix the bug.\n"
BASE = "b" * 40


def sha256(text):
    return hashlib.sha256(text.encode()).hexdigest()


def package_root(root, pi="1.2.3", bun="bun@4.5.6"):
    (root / "dist/src").mkdir(parents=True)
    (root / "dist/src/cli.js").write_text("// cli")
    (root / "bun.lock").write_text("lock")
    (root / "package.json").write_text(json.dumps({"packageManager": bun,
                                                   "devDependencies": {"@earendil-works/pi-coding-agent": pi}}))
    return root


class FakeContainer:
    """Records exec calls and uploads; answers the git checks with the frozen checkout."""

    def __init__(self, head=BASE, fail=None):
        self.calls, self.uploads, self.head, self.fail = [], [], head, fail

    async def exec_as_agent(self, _environment, command, cwd=None, env=None, **_kwargs):
        self.calls.append((command, cwd, env))
        if self.fail and self.fail in command:
            raise RuntimeError("non-zero exit")
        return SimpleNamespace(stdout="/repo\n" if "show-toplevel" in command else self.head + "\n")

    async def upload(self, _environment, content, remote_path, filename):
        self.uploads.append((remote_path, content))


def agent_options(directory, **extra):
    return {"logs_dir": Path(directory) / "logs", "model_name": "acme/big", "version": "1.2.3", "reasoning_effort": "high",
            "instruction_sha256": sha256(INSTRUCTION), "base_commit": BASE, **extra}


class PackageTest(unittest.TestCase):
    def test_pi_and_bun_versions_come_from_the_package(self):
        with tempfile.TemporaryDirectory() as directory:
            self.assertEqual(package_versions(package_root(Path(directory))), {"pi": "1.2.3", "bun": "4.5.6"})
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(ValueError, "exact"):
                package_versions(package_root(Path(directory), pi="^1.2.3"))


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


class SameChecksTest(unittest.TestCase):
    def test_both_agents_refuse_another_task_statement_or_checkout_before_running(self):
        with tempfile.TemporaryDirectory() as directory:
            root = package_root(Path(directory))
            agents = [NativePi(**agent_options(directory)),
                      ChungusPi(**agent_options(directory, package_root=root, mode="pi-standard"))]
            for agent in agents:
                for instruction, head, message in (("Other text.\n", BASE, "statement"), (INSTRUCTION, "c" * 40, "commit")):
                    container = FakeContainer(head=head)
                    with self.subTest(agent=type(agent).__name__, message=message), \
                            mock.patch.object(type(agent), "exec_as_agent", container.exec_as_agent), \
                            mock.patch.object(Pi, "run", new_callable=mock.AsyncMock) as native_run, \
                            self.assertRaisesRegex(ValueError, message):
                        asyncio.run(agent.run(instruction, SimpleNamespace(), None))
                    native_run.assert_not_called()
                    self.assertFalse(any("cli.js" in command for command, _, _ in container.calls))

    def test_standalone_pi_runs_harbors_pi_after_the_checks(self):
        with tempfile.TemporaryDirectory() as directory:
            agent = NativePi(**agent_options(directory))
            container = FakeContainer()
            with mock.patch.object(NativePi, "exec_as_agent", container.exec_as_agent), \
                    mock.patch.object(Pi, "run", new_callable=mock.AsyncMock) as native_run:
                asyncio.run(agent.run(INSTRUCTION, SimpleNamespace(), None))
            native_run.assert_awaited_once()
            self.assertEqual(NativePi.name(), "pi")


class ChungusRunTest(unittest.TestCase):
    def run_chungus(self, settings=None, fail=None, environ=None, **options):
        environ = {"ACME_KEY": "fixture-acme", "OTHER_SECRET": "x"} if environ is None else environ
        with tempfile.TemporaryDirectory() as directory:
            root = package_root(Path(directory))
            settings_file = None
            if settings is not None:
                settings_file = Path(directory) / "variant.json"
                settings_file.write_text(settings)
            agent = ChungusPi(**agent_options(directory, package_root=root, mode="pi-task-driven", settings_file=settings_file,
                                              model_api_key_name="ACME_KEY", **options))
            container = FakeContainer(fail=fail)
            with mock.patch.object(ChungusPi, "exec_as_agent", container.exec_as_agent), \
                    mock.patch.object(ChungusPi, "_upload_config_text", container.upload), \
                    mock.patch.dict(os.environ, environ, clear=True):
                try:
                    asyncio.run(agent.run(INSTRUCTION, SimpleNamespace(), None))
                    error = None
                except RuntimeError as caught:
                    error = caught
            return agent, container, error

    def test_chungus_runs_the_command_a_user_runs(self):
        agent, container, error = self.run_chungus(settings='{"research": {}}')
        self.assertIsNone(error)
        command, cwd, env = next(call for call in container.calls if "cli.js" in call[0])
        argv = shlex.split(command.split(";", 1)[1].split(" 2>&1 |", 1)[0])
        self.assertEqual(argv, ["node", f"{REMOTE}/dist/src/cli.js", "run", "--provider", "acme", "--model", "big",
                                "--thinking", "high", "--mode", "pi-task-driven", "--task-file", f"{REMOTE}/task.md",
                                "--repo", "/repo", "--config", f"{REMOTE}/settings.json", "--output", f"{REMOTE}/output"])
        self.assertEqual(cwd, "/repo")
        self.assertEqual(env, {"ACME_KEY": "fixture-acme"}, "only the selected key, and only to the run")
        self.assertNotIn("fixture-acme", command)
        self.assertTrue(all(env is None for c, _, env in container.calls if "cli.js" not in c))
        self.assertIn((f"{REMOTE}/task.md", INSTRUCTION), container.uploads)
        self.assertIn((f"{REMOTE}/settings.json", '{"research": {}}'), container.uploads)
        self.assertFalse(any("git apply" in command for command, _, _ in container.calls), "Chungus edits the checkout itself")
        self.assertEqual(agent.command[:3], ["node", "dist/src/cli.js", "run"])

    def test_a_decision_model_key_is_forwarded_by_name_only_to_the_run(self):
        _, container, _ = self.run_chungus(settings="{}", decision_key_env="RANKER_KEY",
                                           environ={"ACME_KEY": "a", "RANKER_KEY": "r", "OTHER_SECRET": "x"})
        env = next(call[2] for call in container.calls if "cli.js" in call[0])
        self.assertEqual(env, {"ACME_KEY": "a", "RANKER_KEY": "r"})
        with self.assertRaisesRegex(ValueError, "RANKER_KEY"):
            self.run_chungus(settings="{}", decision_key_env="RANKER_KEY", environ={"ACME_KEY": "a"})

    def test_without_a_settings_file_chungus_gets_no_config(self):
        _, container, _ = self.run_chungus()
        command = next(call[0] for call in container.calls if "cli.js" in call[0])
        self.assertNotIn("--config", command)

    def test_the_recorded_patch_events_and_usage_are_copied_even_when_chungus_fails(self):
        _, container, error = self.run_chungus(fail="cli.js")
        self.assertIsInstance(error, RuntimeError)
        copy = container.calls[-1][0]
        for source, target in (("events.jsonl", "chungus-events.jsonl"), ("usage.json", "chungus-usage.json"),
                               ("attempts/initial/candidate/change.patch", "chungus-candidate.patch"),
                               ("status.json", "chungus-status.json")):
            self.assertIn(source, copy)
            self.assertIn(target, copy)

    def test_the_receipt_records_what_ran_and_what_it_used(self):
        with tempfile.TemporaryDirectory() as directory:
            agent, _, _ = self.run_chungus()
            agent.logs_dir = Path(directory)
            events = [{"type": "inference_start", "id": "1"},
                      {"type": "inference_end", "id": "1", "provider": "acme", "model": "big",
                       "usage": {"inputTokens": 10, "outputTokens": 2, "cacheReadTokens": 5, "cacheWriteTokens": 1,
                                 "billedUsd": None, "estimatedUsd": 0.5}}]
            (agent.logs_dir / "chungus-events.jsonl").write_text("\n".join(json.dumps(e) for e in events))
            (agent.logs_dir / "chungus-usage.json").write_text('{"calls": 1, "totalCostUsd": 0.5}')
            (agent.logs_dir / "chungus-status.json").write_text('{"state": "completed", "calls": 1}')
            context = SimpleNamespace(metadata=None)
            agent.populate_context_post_run(context)
        self.assertEqual((context.n_input_tokens, context.n_cache_tokens, context.n_output_tokens, context.cost_usd), (16, 5, 2, 0.5))
        receipt = context.metadata["chungus"]
        self.assertEqual((receipt["mode"], receipt["model"], receipt["thinking"]), ("pi-task-driven", "acme/big", "high"))
        self.assertEqual(receipt["models"], ["acme/big"])
        self.assertEqual(receipt["usage"], {"calls": 1, "totalCostUsd": 0.5})
        self.assertEqual(receipt["command"], agent.command)
        self.assertEqual(receipt["state"], "completed")


class ChungusInstallTest(unittest.TestCase):
    def test_install_ships_the_built_package_and_its_lockfile_only(self):
        with tempfile.TemporaryDirectory() as directory:
            root = package_root(Path(directory))
            (root / "configs").mkdir()
            (root / "configs/research.json").write_text("{}")
            agent = ChungusPi(**agent_options(directory, package_root=root, mode="pi-standard"))
            container, staged = FakeContainer(), []

            async def upload_dir(stage, remote):
                staged.extend(sorted(p.relative_to(stage).as_posix() for p in Path(stage).rglob("*") if p.is_file()))
                self.assertEqual(remote, REMOTE)

            with mock.patch.object(ChungusPi, "exec_as_agent", container.exec_as_agent), \
                    mock.patch.object(Pi, "install", new_callable=mock.AsyncMock):
                asyncio.run(agent.install(SimpleNamespace(upload_dir=upload_dir, default_user=None)))
        self.assertEqual(staged, ["bun.lock", "dist/src/cli.js", "package.json"])
        self.assertEqual(container.calls[0][0], NVM_HOME_LINK)
        self.assertIn("bun@4.5.6", container.calls[-1][0])
        self.assertIn("bun install --frozen-lockfile", container.calls[-1][0])
        self.assertEqual(ChungusPi.name(), "chungus")


if __name__ == "__main__":
    unittest.main()
