"""Harbor's native lifecycle, with Chungus as the reviewed diagnostic agent."""
import hashlib
import json
import os
import re
from pathlib import Path
import shlex
import shutil
import tempfile

from harbor.agents.capabilities import AgentCapabilities
from harbor.agents.installed.pi import Pi

TASK_ID = "ludo-technologies__pyscn-500"
BASE = "da2236d79042a50fae7f8549791f871fe22af140"
MODEL = "openai/gpt-6-luna"
PI_VERSION = "1.7.0"
BUN_VERSION = "1.3.14"
REMOTE = "/tmp/chungus-diagnostic"


def map_digest(path):
    if path.is_symlink() or not path.is_file():
        raise ValueError("Expected a regular System Control map")
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def pinned_lock(root):
    # Include the exact frozen Bun lock with the built diagnostic package.
    return root / "dist/src/harbor-bun.lock"


# SWE-rebench images set XDG_CONFIG_HOME, so nvm's installer puts nvm in
# $XDG_CONFIG_HOME/nvm while Harbor's Pi install then loads $HOME/.nvm/nvm.sh.
# Linking the two before installation fixes setup without changing the
# environment either agent runs in.
NVM_HOME_LINK = (
    'if [ -n "${XDG_CONFIG_HOME:-}" ] && [ ! -e "$HOME/.nvm" ] && [ ! -L "$HOME/.nvm" ]; then '
    'mkdir -p "$XDG_CONFIG_HOME" && ln -s "$XDG_CONFIG_HOME/nvm" "$HOME/.nvm"; fi'
)


class NativePi(Pi):
    """Harbor's standard Pi agent; only its installation is made image-compatible."""

    async def install(self, environment):
        await self.exec_as_agent(environment, command=NVM_HOME_LINK)
        await super().install(environment)


class ChungusPi(Pi):
    # Native Pi's session resume and trajectory converter do not describe
    # Chungus's separate role sessions. Only claim supported capabilities.
    # base_url must stay enabled: without it Harbor does not resolve the provider
    # endpoint, so the agent phase's network allowlist omits api.openai.com.
    capabilities = AgentCapabilities(reasoning_effort=True, base_url=True)

    def __init__(self, *args, package_root, version_label, calls, task_id=TASK_ID, base_commit=BASE,
                 mode="pi-task-driven", condition=None, config_file=None, decision_key_env=None,
                 map_file=None, map_sha256=None, **kwargs):
        super().__init__(*args, **kwargs)
        self.package_root = Path(package_root).resolve()
        self.version_label = version_label
        self.calls = calls
        # The benchmark names the task, mode and configuration; the paired diagnostic uses these defaults.
        self.base_commit = base_commit
        self.mode = mode
        self.condition = condition or mode
        self.config_text = None if config_file is None else Path(config_file).read_text()
        self.map_file = None if map_file is None else Path(map_file)
        self.map_sha256 = map_sha256
        if (self.map_file is None) != (map_sha256 is None) or (
                map_sha256 is not None and not re.fullmatch(r"[0-9a-f]{64}", map_sha256)):
            raise ValueError("Expected a frozen System Control map and its SHA-256")
        # Only this one extra credential (the decision model's) is forwarded into the trial.
        self.decision_key_env = decision_key_env
        if not mode.startswith("pi-") or (decision_key_env is not None and not decision_key_env.endswith("_API_KEY")):
            raise ValueError("Expected a repository mode and a provider API-key variable")
        if self.model_name != MODEL or self.options.reasoning_effort != "medium":
            raise ValueError("The reviewed diagnostic uses Luna medium")
        # None means no model-turn limit for either arm.
        if calls is not None and (type(calls) is not int or calls < 1):
            raise ValueError("A model-call budget, if given, must be a positive integer")
        scope_bytes = (self.package_root / "research/round2/benchmark/swe-rebench-control-cohort.json").read_bytes()
        if hashlib.sha256(scope_bytes).hexdigest() != "bde5dbaa38d029b52547a3a52e5b67e4254094c0728b3a98eb136a89c6b2c995":
            raise ValueError("Reviewed task scope changed")
        scope = json.loads(scope_bytes)
        self.task = next((row for row in scope["tasks"] if row["id"] == task_id), None)
        if self.task is None:
            raise ValueError("Task is outside the reviewed cohort")

    @staticmethod
    def name():
        return "chungus-pi-diagnostic"

    async def install(self, environment):
        # Reuse Harbor's normal pinned Pi installation; do not copy the
        # operator's auth files or local platform-specific node_modules.
        await self.exec_as_agent(environment, command=NVM_HOME_LINK)
        await super().install(environment)
        with tempfile.TemporaryDirectory(prefix="chungus-harbor-") as temp:
            stage = Path(temp)
            for relative in ("package.json", "configs/research.json",
                             "research/round2/benchmark/swe-rebench-control-cohort.json"):
                target = stage / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(self.package_root / relative, target)
            shutil.copyfile(pinned_lock(self.package_root), stage / "bun.lock")
            shutil.copytree(self.package_root / "dist/src", stage / "dist/src")
            if self.map_file is not None:
                frozen = stage / "map.jsonl"
                shutil.copyfile(self.map_file, frozen, follow_symlinks=False)
                if map_digest(frozen) != self.map_sha256:
                    raise ValueError(f"Frozen System Control map changed for {self.task['id']}")
            await environment.upload_dir(stage, REMOTE)
        if environment.default_user is not None:
            await self.exec_as_root(environment, command=f"chown -R {shlex.quote(str(environment.default_user))} {shlex.quote(REMOTE)}")
        await self.exec_as_agent(environment,
            command=f". ~/.nvm/nvm.sh; npm install -g --no-audit --no-fund --ignore-scripts=false bun@{BUN_VERSION}"
                    f" && test \"$(bun --version)\" = {shlex.quote(BUN_VERSION)}"
                    f" && cd {shlex.quote(REMOTE)} && bun install --frozen-lockfile --ignore-scripts")

    async def run(self, instruction, environment, context):
        if hashlib.sha256(instruction.encode()).hexdigest() != self.task["instructionSha256"]:
            raise ValueError("Instruction differs from the reviewed task statement")
        repo = (await self.exec_as_agent(environment, command="git rev-parse --show-toplevel")).stdout.strip()
        if not repo.startswith("/") or not repo or "\n" in repo:
            raise ValueError("Expected the official Harbor checkout")
        if (await self.exec_as_agent(environment, command="git rev-parse --verify HEAD", cwd=repo)).stdout.strip() != self.base_commit:
            raise ValueError("Unexpected source commit")
        await self._upload_config_text(environment, content=instruction,
            remote_path=f"{REMOTE}/task.md", filename="task.md")
        if self.config_text is not None:
            await self._upload_config_text(environment, content=self.config_text,
                remote_path=f"{REMOTE}/condition.json", filename="condition.json")
        log_dir = str(self.environment_logs_dir)
        args = ["node", f"{REMOTE}/dist/src/harbor-diagnostic.js", "--repo", repo, "--task", f"{REMOTE}/task.md",
                "--output", f"{REMOTE}/runs", "--logs", log_dir, "--version", self.version_label,
                "--task-id", self.task["id"], "--base", self.base_commit, "--mode", self.mode, "--condition", self.condition,
                *([] if self.config_text is None else ["--config", f"{REMOTE}/condition.json"]),
                *([] if self.map_file is None else ["--map", f"{REMOTE}/map.jsonl", "--map-sha256", self.map_sha256]),
                *([] if self.calls is None else ["--calls", str(self.calls)]), "--live"]
        # Harbor resolves the main provider credential through its agent auth flow; the decision
        # model's key comes from the runner's environment. No credential is written to a file.
        env = dict(self.model_connection.env)
        if self.decision_key_env is not None:
            key = os.environ.get(self.decision_key_env, "").strip()
            if not key:
                raise ValueError(f"{self.decision_key_env} is required for this configuration")
            env[self.decision_key_env] = key
        await self.exec_as_agent(environment, command=". ~/.nvm/nvm.sh; " + shlex.join(args), cwd=repo, env=env)
        patch = shlex.quote(f"{log_dir}/chungus-candidate.patch")
        # Working tree only, as standalone Pi's edits are: the verifier's `git ls-files --error-unmatch`
        # reads the index to decide whether a file at a new test path is deleted before the test patch.
        await self.exec_as_agent(environment, cwd=repo, command=(
            f"test \"$(git rev-parse --verify HEAD)\" = {self.base_commit} && "
            f"if test -s {patch}; then git apply --check -- {patch} && git apply -- {patch}; fi"
        ))
        # Harbor now runs the unchanged official verifier.

    def populate_context_post_run(self, context):
        path = self.logs_dir / "chungus-usage.json"
        if not path.is_file():
            return
        receipt = json.loads(path.read_text())
        if (receipt.get("taskId"), receipt.get("baseCommit"), receipt.get("condition"), receipt.get("mode"), receipt.get("model"),
                receipt.get("thinking"), receipt.get("budgetCalls"), receipt.get("version")) != (
                self.task["id"], self.base_commit, self.condition, self.mode, MODEL, "medium", self.calls, self.version_label):
            raise ValueError("Chungus usage receipt identity changed")
        if receipt.get("mapSha256") != self.map_sha256:
            raise ValueError("Chungus usage receipt System Control map identity changed")
        context.metadata = {**(context.metadata or {}), "chungus": receipt}
        usage = receipt.get("usage")
        if not isinstance(usage, dict):
            return
        context.n_input_tokens = usage.get("inputTokens")
        context.n_cache_tokens = usage.get("cachedInputTokens")
        context.n_output_tokens = usage.get("outputTokens")
        context.cost_usd = usage.get("costUsd")
