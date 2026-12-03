"""Harbor agents for the benchmark: standalone Pi, and Chungus run through the command line a user runs.

Both agents receive the same provider, model and thinking level, and refuse a task statement or checkout that
differs from the frozen plan before running. Neither has a model, task, version or provider built in: Harbor
passes the plan's values as agent options, and the Pi and Bun versions come from Chungus's package.json.
Provider keys reach only the agent's run step, as environment variables, never a command line or file: Harbor
resolves the selected model's key (`model_api_key_name`), and Chungus also gets the decision model's key by name.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import tempfile

from harbor.agents.capabilities import AgentCapabilities
from harbor.agents.installed.base import NonZeroAgentExitCodeError
from harbor.agents.installed.pi import Pi

from benchmark_usage import chungus_calls, json_lines, trial_usage

# Where the built Chungus package is installed inside the trial container.
REMOTE = "/tmp/chungus"
PI_PACKAGE = "@earendil-works/pi-coding-agent"
# What Chungus records in its run folder, and the name each gets in the trial's agent logs.
EVIDENCE = (("events.jsonl", "chungus-events.jsonl"), ("usage.json", "chungus-usage.json"),
            ("attempts/initial/candidate/change.patch", "chungus-candidate.patch"), ("status.json", "chungus-status.json"))
# The folder of each role's saved reply text in Chungus's run folder, and its name in the trial's agent logs.
REPLIES = ("replies", "chungus-replies")
SHIPPED = ("package.json", "bun.lock")

# SWE-rebench images set XDG_CONFIG_HOME, so nvm's installer puts nvm in
# $XDG_CONFIG_HOME/nvm while Harbor's Pi install then loads $HOME/.nvm/nvm.sh.
# Linking the two before installation fixes setup without changing the
# environment either agent runs in.
NVM_HOME_LINK = (
    'if [ -n "${XDG_CONFIG_HOME:-}" ] && [ ! -e "$HOME/.nvm" ] && [ ! -L "$HOME/.nvm" ]; then '
    'mkdir -p "$XDG_CONFIG_HOME" && ln -s "$XDG_CONFIG_HOME/nvm" "$HOME/.nvm"; fi'
)
# Harbor's run commands load nvm in the agent's own shell, which puts the Node it installed for Pi before the image's
# on PATH, so every command the agent ran used that Node, not the project's. Here nvm is loaded only in a subshell, to
# find its Node: `pi` and `node` in the run command start on it, and the agent and its commands keep the image's
# environment, as harnesses that run the agent outside the container give them (SWE-agent, mini-swe-agent).
LOAD_NVM = ". ~/.nvm/nvm.sh; "
AGENT_NODE = ('agent_node="$(. ~/.nvm/nvm.sh >/dev/null && command -v node)" || exit 1; '
              'node() { "$agent_node" "$@"; }; pi() { "$agent_node" "${agent_node%/*}/pi" "$@"; }; ')


def package_versions(root):
    """The Pi version Chungus is built against and the Bun version that installs it, from package.json."""
    package = json.loads((Path(root) / "package.json").read_text())
    pi = (package.get("devDependencies") or {}).get(PI_PACKAGE)
    manager = package.get("packageManager")
    bun = manager[len("bun@"):] if isinstance(manager, str) and manager.startswith("bun@") else None
    exact = re.compile(r"\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?")
    if not isinstance(pi, str) or not exact.fullmatch(pi) or not bun or not exact.fullmatch(bun):
        raise ValueError(f"package.json must pin an exact {PI_PACKAGE} version and packageManager bun@VERSION")
    return {"pi": pi, "bun": bun}


def chungus_argv(model_name, thinking, mode, *, cli, task_file, repo, settings, output):
    """The `chungus run` command line, exactly as a user types it."""
    if not isinstance(model_name, str) or "/" not in model_name:
        raise ValueError("Select the model as provider/id")
    if not thinking:
        raise ValueError("Select a thinking level")
    provider, model_id = model_name.split("/", 1)
    return ["node", cli, "run", "--provider", provider, "--model", model_id, "--thinking", thinking, "--mode", mode,
            "--task-file", task_file, "--repo", repo, *([] if settings is None else ["--config", settings]), "--output", output]


def merged_settings(setup_text, task_text):
    """The settings Chungus runs with: the setup's file plus the task's own facts (its `.chungus.json`), like a user who
    writes one settings file for this problem. A key both define is refused, never silently chosen."""
    if task_text is None or setup_text is None:
        return setup_text  # no task facts, or Chungus reads the task's .chungus.json itself
    setup, task = json.loads(setup_text), json.loads(task_text)
    both = sorted(set(setup) & set(task))
    if both:
        raise ValueError(f"The setup settings and the task's .chungus.json both set {', '.join(both)}")
    return json.dumps({**setup, **task}, indent=2) + "\n"


def final_reply(log):
    """The text of standalone Pi's final reply: the text parts of the last assistant message in its JSON event stream."""
    text = ""
    for event in json_lines(log):
        message = event.get("message") or {}
        if event.get("type") == "message_end" and message.get("role") == "assistant":
            text = "".join(part.get("text", "") for part in message.get("content") or [] if part.get("type") == "text")
    return text


def last_code_block(text):
    """The answer in a reply: the lines between its last two fence lines. This is LiveCodeBench's rule, the one
    Chungus's `extractSubmission` (src/gorilla/parse.ts:120-126) applies. No fenced block gives an empty answer."""
    lines = text.split("\n")
    fences = [index for index, line in enumerate(lines) if "```" in line]
    return "\n".join(lines[fences[-2] + 1:fences[-1]]) if len(fences) >= 2 else ""


class TaskChecks:
    """Refuse a task statement or checkout that differs from the frozen plan, the same way for both agents."""

    def _take_checks(self, kwargs):
        self.instruction_sha256 = kwargs.pop("instruction_sha256")
        self.base_commit = kwargs.pop("base_commit")
        return kwargs

    async def _checked_repository(self, instruction, environment):
        if hashlib.sha256(instruction.encode()).hexdigest() != self.instruction_sha256:
            raise ValueError("Instruction differs from the frozen task statement")
        repo = (await self.exec_as_agent(environment, command="git rev-parse --show-toplevel")).stdout.strip()
        if not repo.startswith("/") or "\n" in repo:
            raise ValueError("Expected the task's Git checkout")
        head = (await self.exec_as_agent(environment, command="git rev-parse --verify HEAD", cwd=repo)).stdout.strip()
        if head != self.base_commit:
            raise ValueError("The checkout is not at the task's base commit")
        return repo


class NativePi(TaskChecks, Pi):
    """Harbor's standard Pi agent; its installation is made image-compatible and its commands keep the image's PATH
    (AGENT_NODE). On a task with an answer file
    (LiveCodeBench), the answer is the last fenced code block of Pi's final reply, the rule every agent gets."""

    def __init__(self, *args, answer_file=None, **kwargs):
        super().__init__(*args, **self._take_checks(kwargs))
        self.answer_file = answer_file

    async def install(self, environment):
        await self.exec_as_agent(environment, command=NVM_HOME_LINK)
        await super().install(environment)

    async def exec_as_agent(self, environment, command, env=None, cwd=None, timeout_sec=None):
        # Harbor's Pi run command, with nvm loaded only to find Pi's Node.
        if "pi --print" in command:
            if command.count(LOAD_NVM) != 1:
                raise ValueError("Harbor's Pi command no longer loads nvm as this agent expects")
            command = command.replace(LOAD_NVM, AGENT_NODE)
        return await super().exec_as_agent(environment, command, env=env, cwd=cwd, timeout_sec=timeout_sec)

    async def run(self, instruction, environment, context):
        repo = await self._checked_repository(instruction, environment)
        try:
            await super().run(instruction, environment, context)
        finally:
            if self.answer_file is not None:
                await self._write_answer(environment, repo)

    async def _write_answer(self, environment, repo):
        """Replace the answer file with the final reply's last code block, whatever Pi's tools wrote there."""
        log = shlex.quote(str(self.environment_logs_dir / self._OUTPUT_FILENAME))
        reply = final_reply((await self.exec_as_agent(environment, command=f"cat {log} 2>/dev/null || true")).stdout)
        with tempfile.TemporaryDirectory(prefix="pi-answer-") as temp:
            answer = Path(temp) / "answer"
            answer.write_text(last_code_block(reply))
            await environment.upload_file(answer, f"{repo}/{self.answer_file}")


class ChungusPi(TaskChecks, Pi):
    """Chungus's own command line, run in the task's checkout, which Chungus edits directly as standalone Pi does."""

    # Native Pi's session resume and trajectory converter do not describe
    # Chungus's separate role sessions. Only claim supported capabilities.
    capabilities = AgentCapabilities(reasoning_effort=True, base_url=True)

    def __init__(self, *args, package_root, mode, settings_file=None, decision_key_env=None, **kwargs):
        super().__init__(*args, **self._take_checks(kwargs))
        self.package_root = Path(package_root).resolve()
        self.decision_key_env = decision_key_env
        self.versions = package_versions(self.package_root)
        self.mode = mode
        self.settings_text = None if settings_file is None else Path(settings_file).read_text()
        self.settings_sha256 = None if self.settings_text is None else hashlib.sha256(self.settings_text.encode()).hexdigest()
        self.run_settings_sha256 = None  # the hash of the settings Chungus ran with, once it runs
        self.command = self._command("dist/src/cli.js", "TASK_FILE", "REPOSITORY",
                                     None if settings_file is None else "SETTINGS_FILE", "OUTPUT")

    @staticmethod
    def name():
        return "chungus"

    def get_version_command(self):
        return f". ~/.nvm/nvm.sh; node -p \"require('{REMOTE}/package.json').version\""

    def _command(self, cli, task_file, repo, settings, output):
        return chungus_argv(self.model_name, self.options.reasoning_effort, self.mode,
                            cli=cli, task_file=task_file, repo=repo, settings=settings, output=output)

    async def install(self, environment):
        # Harbor's Pi installation provides Node; Chungus then installs its own locked dependencies.
        # No auth file or local node_modules is copied.
        await self.exec_as_agent(environment, command=NVM_HOME_LINK)
        await super().install(environment)
        with tempfile.TemporaryDirectory(prefix="chungus-harbor-") as temp:
            stage = Path(temp)
            for relative in SHIPPED:
                shutil.copyfile(self.package_root / relative, stage / relative)
            shutil.copytree(self.package_root / "dist/src", stage / "dist/src")
            await environment.upload_dir(stage, REMOTE)
        if environment.default_user is not None:
            await self.exec_as_root(environment, command=f"chown -R {shlex.quote(str(environment.default_user))} {shlex.quote(REMOTE)}")
        bun = self.versions["bun"]
        await self.exec_as_agent(environment,
            command=f". ~/.nvm/nvm.sh; npm install -g --no-audit --no-fund --ignore-scripts=false bun@{bun}"
                    f" && test \"$(bun --version)\" = {shlex.quote(bun)}"
                    f" && cd {shlex.quote(REMOTE)} && bun install --frozen-lockfile --ignore-scripts")

    def _evidence_command(self, output):
        logs = str(self.environment_logs_dir)
        copies = "".join(f"if [ -f \"$run/{source}\" ]; then cp \"$run/{source}\" {shlex.quote(f'{logs}/{target}')}; fi; "
                         for source, target in EVIDENCE)
        replies, target = REPLIES
        copies += f"if [ -d \"$run/{replies}\" ]; then cp -R \"$run/{replies}\" {shlex.quote(f'{logs}/{target}')}; fi; "
        # The output folder is new for this trial, so Chungus's run folder is its only subfolder.
        return (f"runs=$(find {shlex.quote(output)} -mindepth 1 -maxdepth 1 -type d 2>/dev/null); "
                f"[ -n \"$runs\" ] && [ \"$(printf '%s\\n' \"$runs\" | wc -l)\" -eq 1 ] || exit 0; run=$runs; {copies}")

    def _run_env(self):
        # The same key resolution Harbor's Pi uses, plus the decision model's key under its own name.
        env = dict(self.model_connection.env)
        if self.decision_key_env is not None:
            key = os.environ.get(self.decision_key_env, "").strip()
            if not key:
                raise ValueError(f"{self.decision_key_env} is required for this setup's decision model")
            env[self.decision_key_env] = key
        return env

    async def run(self, instruction, environment, context):
        env = self._run_env()
        repo = await self._checked_repository(instruction, environment)
        try:
            task_text = (await self.exec_as_agent(environment, command=f"cat {shlex.quote(f'{repo}/.chungus.json')}")).stdout
        except NonZeroAgentExitCodeError:
            task_text = None
        # What Chungus runs with: the setup's settings plus the task's facts, or else the task's .chungus.json,
        # which Chungus then reads itself.
        merged = merged_settings(self.settings_text, task_text)
        ran = task_text if merged is None else merged
        if ran is not None:
            (self.logs_dir / "chungus-settings.json").write_text(ran)
            self.run_settings_sha256 = hashlib.sha256(ran.encode()).hexdigest()
        task_file, settings, output = f"{REMOTE}/task.md", f"{REMOTE}/settings.json", f"{REMOTE}/output"
        await self._upload_config_text(environment, content=instruction, remote_path=task_file, filename="task.md")
        if merged is not None:
            await self._upload_config_text(environment, content=merged, remote_path=settings, filename="settings.json")
        argv = self._command(f"{REMOTE}/dist/src/cli.js", task_file, repo, None if merged is None else settings, output)
        log = shlex.quote(f"{self.environment_logs_dir}/chungus.txt")
        try:
            await self.exec_as_agent(environment, cwd=repo, env=env,
                                     command=f"{AGENT_NODE}{shlex.join(argv)} 2>&1 | tee {log}")
        finally:
            # Harbor grades the checkout as Chungus left it. Its recorded patch, events, usage and saved replies are kept:
            # the trial container is deleted afterwards.
            try:
                await self.exec_as_agent(environment, command=self._evidence_command(output))
            except Exception:
                self.logger.warning("Could not copy Chungus's run records into the trial logs")

    def _json_log(self, name):
        try:
            return json.loads((self.logs_dir / name).read_text())
        except (OSError, json.JSONDecodeError):
            return None

    def populate_context_post_run(self, context):
        events = self.logs_dir / "chungus-events.jsonl"
        record = chungus_calls(events.read_text()) if events.is_file() else None
        usage = trial_usage(record, {})
        reported, status = (self._json_log(name) for name in ("chungus-usage.json", "chungus-status.json"))
        context.metadata = {**(context.metadata or {}), "chungus": {
            "command": self.command, "mode": self.mode, "model": self.model_name, "thinking": self.options.reasoning_effort,
            "settingsSha256": self.run_settings_sha256, "setupSettingsSha256": self.settings_sha256,
            "models": sorted(usage["byModel"]), "usage": reported,
            "state": status.get("state") if isinstance(status, dict) else None}}
        context.n_input_tokens = usage["inputTokens"]
        context.n_cache_tokens = usage["cacheReadTokens"]
        context.n_output_tokens = usage["outputTokens"]
        context.cost_usd = usage["costUsd"] if usage["costComplete"] else None
