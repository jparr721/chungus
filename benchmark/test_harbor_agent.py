"""The benchmark's Harbor agents: standalone Pi, and Chungus run through its normal command line.

No trial, container or provider call: Harbor's environment and exec are fakes.
"""
import asyncio
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shlex
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

from harbor.agents.installed.base import NonZeroAgentExitCodeError
from harbor.agents.installed.pi import Pi
from harbor_agent import (AGENT_NODE, NVM_HOME_LINK, REMOTE, ChungusPi, NativePi, final_reply, last_code_block,
                          merged_settings, package_versions)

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
    """Records exec calls and uploads; answers the git checks with the frozen checkout, and `cat PATH` with `files`
    (a missing file exits non-zero, unless the command ends in `|| true`)."""

    def __init__(self, head=BASE, fail=None, files=None):
        self.calls, self.uploads, self.head, self.fail = [], [], head, fail
        self.files = dict(files or {})

    async def exec_as_agent(self, _environment, command, cwd=None, env=None, **_kwargs):
        self.calls.append((command, cwd, env))
        if self.fail and self.fail in command:
            raise RuntimeError("non-zero exit")
        if command.startswith("cat "):
            text = self.files.get(shlex.split(command)[1])
            if text is None and not command.endswith("|| true"):
                raise NonZeroAgentExitCodeError("cat: No such file or directory")
            return SimpleNamespace(stdout=text or "")
        return SimpleNamespace(stdout="/repo\n" if "show-toplevel" in command else self.head + "\n")

    async def upload(self, _environment, content, remote_path, filename):
        self.uploads.append((remote_path, content))


class FakeEnvironment:
    """Harbor's environment: the container's files by path, and every `upload_file` with its text."""

    def __init__(self):
        self.files, self.uploads = {}, []

    async def upload_file(self, source_path, target_path):
        text = Path(source_path).read_text()
        self.uploads.append((target_path, text))
        self.files[target_path] = text


def pi_reply(*texts):
    """Pi's JSON event stream with one assistant message per text; the last one is the final reply."""
    return "\n".join(json.dumps({"type": "message_end", "message": {"role": "assistant", "stopReason": "stop",
                                                                   "content": [{"type": "text", "text": text}]}})
                     for text in texts)


def receipt_of(agent):
    context = SimpleNamespace(metadata=None)
    agent.populate_context_post_run(context)
    return context.metadata["chungus"]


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


class TaskSettingsTest(unittest.TestCase):
    def test_the_setup_s_settings_and_the_task_s_own_facts_are_combined_and_never_overlap(self):
        setup = '{"replyFile": "solution.py", "roles": {"worker": {"tools": false}}}'
        task = '{"repo": {"allowedPaths": ["solution.py"], "checks": []}}'
        self.assertEqual(json.loads(merged_settings(setup, task)), {**json.loads(setup), **json.loads(task)})
        self.assertEqual(merged_settings(setup, None), setup, "SWE-rebench tasks have no .chungus.json")
        self.assertIsNone(merged_settings(None, task), "without setup settings Chungus reads .chungus.json itself")
        with self.assertRaisesRegex(ValueError, "both set repo"):
            merged_settings('{"repo": {}}', task)


class AnswerRuleTest(unittest.TestCase):
    def test_a_final_reply_with_unicode_line_separators_is_still_the_final_reply(self):
        # Pi writes each event with JSON.stringify, which leaves U+2028, U+2029 and U+0085 unescaped; only "\n" ends an event.
        def stringify(text):
            return json.dumps({"type": "message_end", "message": {"role": "assistant", "stopReason": "stop",
                                                                  "content": [{"type": "text", "text": text}]}}, ensure_ascii=False)
        for separator in ("\u2028", "\u2029", "\x85"):
            final = f"Done{separator}here:\n```python\nB\n```"
            log = "\n".join([stringify("```python\nA\n```"), stringify(final)])
            with self.subTest(separator=repr(separator)):
                self.assertEqual(final_reply(log), final)
                self.assertEqual(last_code_block(final_reply(log)), "B")

    def test_the_answer_is_the_last_fenced_block_of_the_final_reply(self):
        self.assertEqual(last_code_block(final_reply(pi_reply("Here:\n```python\nprint(1)\n```\n"))), "print(1)")
        self.assertEqual(last_code_block("```python\nA\n```\nthen\n```python\nB\n```"), "B", "the last block wins")
        self.assertEqual(last_code_block(final_reply(pi_reply("I could not solve it."))), "", "no block, no answer")
        self.assertEqual(final_reply(pi_reply("```python\nA\n```", "Done.")), "Done.", "only the final reply counts")
        self.assertEqual(final_reply(""), "")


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

    def test_standalone_pi_runs_harbors_pi_command_with_nvm_loaded_only_to_find_its_node(self):
        with tempfile.TemporaryDirectory() as directory:
            agent = NativePi(**agent_options(directory, model_api_key_name="ACME_KEY"))
            container = FakeContainer()
            with mock.patch.object(Pi, "exec_as_agent", container.exec_as_agent), \
                    mock.patch.dict(os.environ, {"ACME_KEY": "fixture-acme"}, clear=True):
                asyncio.run(agent.run(INSTRUCTION, SimpleNamespace(), None))
        command = next(command for command, _, _ in container.calls if "pi --print" in command)
        self.assertNotIn(". ~/.nvm/nvm.sh; ", command.replace(AGENT_NODE, ""))
        self.assertEqual(command.count(AGENT_NODE), 1)
        self.assertLess(command.index(AGENT_NODE), command.index("pi --print"))

    def test_a_pi_command_that_does_not_load_nvm_as_harbor_did_is_refused(self):
        with tempfile.TemporaryDirectory() as directory:
            agent = NativePi(**agent_options(directory))
            container = FakeContainer()

            async def pi_run(_instruction, environment, _context):
                await agent.exec_as_agent(environment, command="source ~/.nvm/nvm.sh; pi --print")

            with mock.patch.object(Pi, "exec_as_agent", container.exec_as_agent), \
                    mock.patch.object(Pi, "run", new=mock.AsyncMock(side_effect=pi_run)), \
                    self.assertRaisesRegex(ValueError, "nvm"):
                asyncio.run(agent.run(INSTRUCTION, SimpleNamespace(), None))
            self.assertFalse(any("pi --print" in command for command, _, _ in container.calls))


class StandalonePiAnswerTest(unittest.TestCase):
    def run_pi(self, log, answer_file="solution.py", pi_error=None):
        """Run standalone Pi on a task whose answer file Pi's own tools wrote "tool output" to; `log` is Pi's event
        stream (None: no log)."""
        with tempfile.TemporaryDirectory() as directory:
            agent = NativePi(**agent_options(directory, answer_file=answer_file))
            container = FakeContainer(files={} if log is None else {str(agent.environment_logs_dir / "pi.txt"): log})
            environment = FakeEnvironment()

            async def pi_run(_instruction, environment, _context):
                environment.files["/repo/solution.py"] = "tool output"
                if pi_error is not None:
                    raise pi_error

            with mock.patch.object(NativePi, "exec_as_agent", container.exec_as_agent), \
                    mock.patch.object(Pi, "run", new=mock.AsyncMock(side_effect=pi_run)):
                try:
                    asyncio.run(agent.run(INSTRUCTION, environment, None))
                    error = None
                except RuntimeError as caught:
                    error = caught
        return environment, container, error

    def test_the_final_reply_s_code_block_replaces_what_pi_s_tools_wrote(self):
        environment, _, error = self.run_pi(pi_reply("Working.", "Here:\n```python\nprint(input())\n```\n"))
        self.assertIsNone(error)
        self.assertEqual(environment.files["/repo/solution.py"], "print(input())")

    def test_a_final_reply_without_a_block_or_no_log_gives_an_empty_answer(self):
        for log in (pi_reply("```python\nprint(1)\n```", "I could not solve it."), None):
            with self.subTest(log=log):
                environment, _, _ = self.run_pi(log)
                self.assertEqual(environment.uploads, [("/repo/solution.py", "")], "what Pi's tools wrote is not graded")

    def test_the_last_of_several_blocks_is_the_answer(self):
        environment, _, _ = self.run_pi(pi_reply("Try:\n```python\nA\n```\nBetter:\n```python\nB\n```"))
        self.assertEqual(environment.uploads, [("/repo/solution.py", "B")])

    def test_the_answer_is_written_when_pi_fails_and_the_error_still_reaches_the_caller(self):
        failure = RuntimeError("pi exited 1")
        environment, _, error = self.run_pi(pi_reply("```python\nA\n```"), pi_error=failure)
        self.assertIs(error, failure)
        self.assertEqual(environment.files["/repo/solution.py"], "A")

    def test_a_task_without_an_answer_file_reads_no_log_and_uploads_nothing(self):
        environment, container, _ = self.run_pi(pi_reply("```python\nA\n```"), answer_file=None)
        self.assertEqual(environment.uploads, [])
        self.assertEqual(environment.files["/repo/solution.py"], "tool output")
        self.assertFalse(any("pi.txt" in command for command, _, _ in container.calls))


def script(path, body):
    path.write_text("#!/bin/sh\n" + body + "\n")
    path.chmod(0o755)


class AgentNodeTest(unittest.TestCase):
    """The agent runs on the Node Harbor installed with nvm; the commands it runs see the image's own PATH and Node."""

    def run_in_image(self, command, nvm=True):
        home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        nvm_bin, image_bin = home / "nvm/bin", home / "image/bin"
        nvm_bin.mkdir(parents=True)
        image_bin.mkdir(parents=True)
        if nvm:
            (home / ".nvm").mkdir()
            (home / ".nvm/nvm.sh").write_text(f'export PATH="{nvm_bin}:$PATH" NVM_BIN="{nvm_bin}"\n')
        # nvm's Node says it runs, then runs its script; each script reports what its own commands see.
        script(nvm_bin / "node", 'echo "on nvm node"; exec /bin/sh "$@"')
        script(nvm_bin / "pi", 'echo "pi $*"; node; echo "NVM_BIN=${NVM_BIN-unset}"')
        script(image_bin / "node", 'echo "image node"')
        script(home / "cli.js", 'echo "chungus $*"; node')
        return subprocess.run(["bash", "-c", AGENT_NODE + command], cwd=home,
                              env={"HOME": str(home), "PATH": f"{image_bin}:/usr/bin:/bin"},
                              stdin=subprocess.DEVNULL, capture_output=True, text=True)

    def test_pi_runs_on_nvm_s_node_and_its_shell_commands_on_the_image_s(self):
        result = self.run_in_image("pi --print")
        self.assertEqual(result.stdout.splitlines(), ["on nvm node", "pi --print", "image node", "NVM_BIN=unset"])

    def test_chungus_s_command_line_runs_on_nvm_s_node_and_its_shell_commands_on_the_image_s(self):
        result = self.run_in_image("node cli.js run")
        self.assertEqual(result.stdout.splitlines(), ["on nvm node", "chungus run", "image node"])

    def test_without_nvm_nothing_runs_not_even_on_the_image_s_node(self):
        result = self.run_in_image("node cli.js run", nvm=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")


class ChungusRunTest(unittest.TestCase):
    def run_chungus(self, settings=None, fail=None, environ=None, task_settings=None, **options):
        """Run Chungus on a task whose checkout holds `task_settings` as .chungus.json (None: no such file). The agent's
        logs folder lives until the test ends."""
        environ = {"ACME_KEY": "fixture-acme", "OTHER_SECRET": "x"} if environ is None else environ
        directory = self.enterContext(tempfile.TemporaryDirectory())
        root = package_root(Path(directory))
        (Path(directory) / "logs").mkdir()
        settings_file = None
        if settings is not None:
            settings_file = Path(directory) / "variant.json"
            settings_file.write_text(settings)
        agent = ChungusPi(**agent_options(directory, package_root=root, mode="pi-task-driven", settings_file=settings_file,
                                          model_api_key_name="ACME_KEY", **options))
        container = FakeContainer(fail=fail, files={} if task_settings is None else {"/repo/.chungus.json": task_settings})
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
        self.assertTrue(command.startswith(AGENT_NODE))
        argv = shlex.split(command.removeprefix(AGENT_NODE).split(" 2>&1 |", 1)[0])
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
        agent, container, _ = self.run_chungus()
        command = next(call[0] for call in container.calls if "cli.js" in call[0])
        self.assertNotIn("--config", command)
        self.assertFalse((agent.logs_dir / "chungus-settings.json").exists())
        self.assertEqual((receipt_of(agent)["settingsSha256"], receipt_of(agent)["setupSettingsSha256"]), (None, None))

    def test_the_setup_s_settings_and_the_task_s_chungus_json_run_as_one_file(self):
        setup, task = '{"replyFile": "solution.py"}\n', '{"repo": {"allowedPaths": ["solution.py"]}}\n'
        agent, container, error = self.run_chungus(settings=setup, task_settings=task)
        self.assertIsNone(error)
        merged = merged_settings(setup, task)
        self.assertEqual([content for path, content in container.uploads if path == f"{REMOTE}/settings.json"], [merged])
        self.assertEqual((agent.logs_dir / "chungus-settings.json").read_text(), merged)
        receipt = receipt_of(agent)
        self.assertEqual((receipt["settingsSha256"], receipt["setupSettingsSha256"]), (sha256(merged), sha256(setup)))

    def test_setup_settings_alone_are_what_chungus_runs_with(self):
        agent, _, _ = self.run_chungus(settings='{"research": {}}')
        self.assertEqual((agent.logs_dir / "chungus-settings.json").read_text(), '{"research": {}}')
        receipt = receipt_of(agent)
        self.assertEqual((receipt["settingsSha256"], receipt["setupSettingsSha256"]), (sha256('{"research": {}}'),) * 2)

    def test_without_setup_settings_chungus_reads_the_task_s_chungus_json_itself(self):
        task = '{"repo": {"allowedPaths": ["solution.py"]}}\n'
        agent, container, error = self.run_chungus(task_settings=task)
        self.assertIsNone(error)
        command = next(call[0] for call in container.calls if "cli.js" in call[0])
        self.assertNotIn("--config", command)
        self.assertFalse(any(path == f"{REMOTE}/settings.json" for path, _ in container.uploads))
        self.assertEqual((agent.logs_dir / "chungus-settings.json").read_text(), task)
        receipt = receipt_of(agent)
        self.assertEqual((receipt["settingsSha256"], receipt["setupSettingsSha256"]), (sha256(task), None))

    def test_a_key_both_the_setup_and_the_task_set_is_refused_before_chungus_runs(self):
        with self.assertRaisesRegex(ValueError, "both set repo"):
            self.run_chungus(settings='{"repo": {}}', task_settings='{"repo": {"allowedPaths": ["solution.py"]}}')

    def test_the_recorded_patch_events_and_usage_are_copied_even_when_chungus_fails(self):
        _, container, error = self.run_chungus(fail="cli.js")
        self.assertIsInstance(error, RuntimeError)
        copy = container.calls[-1][0]
        for source, target in (("events.jsonl", "chungus-events.jsonl"), ("usage.json", "chungus-usage.json"),
                               ("attempts/initial/candidate/change.patch", "chungus-candidate.patch"),
                               ("status.json", "chungus-status.json")):
            self.assertIn(source, copy)
            self.assertIn(target, copy)
        self.assertIn('if [ -d "$run/replies" ]; then cp -R "$run/replies" ', copy)
        self.assertIn("chungus-replies", copy)

    def test_saved_replies_are_copied_only_when_the_run_saved_some(self):
        agent, _, _ = self.run_chungus()
        for saved in (True, False):
            with self.subTest(saved=saved), tempfile.TemporaryDirectory() as directory:
                output, logs = Path(directory) / "output", Path(directory) / "logs"
                run = output / "run-1"
                run.mkdir(parents=True)
                logs.mkdir()
                (run / "status.json").write_text('{"state": "completed"}')
                if saved:
                    (run / "replies").mkdir()
                    (run / "replies/0001-worker.txt").write_text("```python\nA\n```")
                agent.environment_logs_dir = PurePosixPath(logs)
                subprocess.run(["bash", "-c", agent._evidence_command(str(output))], check=True)
                self.assertEqual((logs / "chungus-status.json").read_text(), '{"state": "completed"}')
                replies = logs / "chungus-replies"
                self.assertEqual(sorted(p.name for p in replies.iterdir()) if saved else replies.exists(),
                                 ["0001-worker.txt"] if saved else False)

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
