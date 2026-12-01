"""Prepare the first reviewed Pi/Chungus diagnostic using Harbor's own trials.

Preparation makes no model calls. Controls must pass before a separately
authorized live phase. The first task is a diagnostic, not a benchmark score.
"""
import argparse
import asyncio
import hashlib
import json
from pathlib import Path
import re
import signal
import subprocess
import tempfile
import warnings

from harbor.models.trial.config import AgentConfig, EnvironmentConfig, TaskConfig, TrialConfig, VerifierConfig
from harbor.models.trial.result import TrialResult
from harbor.trial.trial import Trial

from harbor_agent import TASK_ID, BASE, MODEL, PI_VERSION, pinned_lock
from inspect_swe_rebench import Task, read_regular, sha, tree_digest
from run_swe_rebench_controls import load_scope, materialize_control, require_docker, validate_source

ROOT = Path(__file__).resolve().parents[3]
SCOPE = ROOT / "research/round2/benchmark/swe-rebench-control-cohort.json"
VERSION_PATTERN = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,79}")
TRIAL_NAMES = ("nop", "oracle", "pi", "chungus")
# The task declares a 3000 s agent deadline and Harbor a 360 s agent-install limit.
# Neither model arm is cut off by wall-clock
# time; the shared model-turn budget bounds both. Harbor needs a finite value here
# (an infinite one could serialize as null and fall back to the task deadline).
NO_AGENT_DEADLINE_SEC = 30 * 24 * 3600
# No deadline anywhere in a trial: the task spec's verifier (3000 s) and image build/start (1800 s) limits
# are lifted like the agent's. The build limit is a multiplier of the task's value; any value of at least
# one second becomes at least NO_AGENT_DEADLINE_SEC.
NO_DEADLINES = {"verifier": VerifierConfig(override_timeout_sec=NO_AGENT_DEADLINE_SEC),
                "environment_build_timeout_multiplier": float(NO_AGENT_DEADLINE_SEC)}


def implementation_identity(root):
    files = sorted((root / "dist/src").rglob("*.js"))
    if not files or not (root / "dist/src/harbor-diagnostic.js").is_file():
        raise ValueError("Build the pinned Chungus package first")
    entries = [[p.relative_to(root).as_posix(), hashlib.sha256(p.read_bytes()).hexdigest()] for p in files]
    for name in ("package.json", "configs/research.json",
                 "research/round2/benchmark/harbor_agent.py", "research/round2/benchmark/harbor_pair.py"):
        entries.append([name, hashlib.sha256((root / name).read_bytes()).hexdigest()])
    entries.append(["bun.lock", hashlib.sha256(pinned_lock(root).read_bytes()).hexdigest()])
    return hashlib.sha256(json.dumps(entries, separators=(",", ":")).encode()).hexdigest()


def derived_package(release, destination, reviewed):
    package = materialize_control(release, destination, reviewed)
    # Tool installation uses Harbor's explicit setup phase. Source repositories
    # and verifier outputs are not allowed network destinations during a trial.
    # Harbor adds only the configured provider endpoint to the agent phase.
    config = package / "task.toml"
    raw = read_regular(config)
    for section in (b"[agent]\n", b"[verifier]\n"):
        if raw.count(section) != 1:
            raise ValueError("Unexpected task network configuration")
        raw = raw.replace(section, section + b'network_mode = "no-network"\n')
    raw = raw.replace(b'network_mode = "no-network"\nbuild_timeout_sec', 
        b'network_mode = "allowlist"\nallowed_hosts = ["registry.npmjs.org", "nodejs.org", "raw.githubusercontent.com", "github.com"]\nbuild_timeout_sec')
    config.write_bytes(raw)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", DeprecationWarning)
        task = Task(package)
        checksum = task.checksum
    if (task.name != reviewed["harborTaskName"] or tree_digest(package / "tests") != reviewed["verifierSha256"]
            or sha(read_regular(package / "instruction.md")) != reviewed["statementSha256"]
            or read_regular(package / "environment/Dockerfile") != read_regular(release / reviewed["id"] / "environment/Dockerfile")
            or task.config.agent.explicit_phase_policy().network_mode.value != "no-network"
            or task.config.verifier.explicit_phase_policy().network_mode.value != "no-network"
            or task.config.environment.network_mode.value != "allowlist"):
        raise ValueError("The derived package changed the reviewed verification contract")
    if sha(task.instruction.encode()) != reviewed["instructionSha256"]:
        raise ValueError("Harbor's instruction differs from the reviewed task instruction")
    return task, checksum


def prepare_release(release, output, version, calls=None):
    if not VERSION_PATTERN.fullmatch(version) or (calls is not None and calls < 1):
        raise ValueError("Provide a version label and, optionally, a positive model-turn budget")
    scope = load_scope(SCOPE)
    inventory = validate_source(release, scope)
    reviewed = next(row for row in scope["tasks"] if row["id"] == TASK_ID)
    if inventory[TASK_ID]["baseCommit"] != BASE:
        raise ValueError("The reviewed diagnostic source changed")
    implementation = implementation_identity(ROOT)
    if output.exists() or output.is_relative_to(release):
        raise ValueError("Use a new run directory outside the benchmark download")
    output.mkdir(parents=True, mode=0o700)
    package = output / "task"
    task, checksum = derived_package(release, package, reviewed)
    plan = {"schemaVersion": 1, "dataset": scope["dataset"], "revision": scope["revision"],
        "releasePath": str(release),
        "sourceTreeSha256": scope["sourceTreeSha256"], "taskId": TASK_ID, "taskName": task.name,
        "baseCommit": BASE, "taskChecksum": checksum, "taskTreeSha256": tree_digest(package),
        "verifierSha256": reviewed["verifierSha256"], "version": version, "implementationSha256": implementation,
        "piVersion": PI_VERSION, "model": MODEL, "thinking": "medium", "budgetCalls": calls,
        "timeoutSec": None, "phase": "diagnostic", "conditions": ["pi", "chungus"]}
    (output / "pair-plan.json").write_text(json.dumps(plan, indent=2) + "\n")
    return plan


def load_plan(output):
    plan = json.loads((output / "pair-plan.json").read_text())
    if (plan["taskId"], plan["baseCommit"], plan["model"], plan["thinking"], plan["piVersion"]) != (
            TASK_ID, BASE, MODEL, "medium", PI_VERSION):
        raise ValueError("Not the reviewed diagnostic plan")
    scope = load_scope(SCOPE)
    reviewed = next(row for row in scope["tasks"] if row["id"] == TASK_ID)
    release = Path(plan["releasePath"]).resolve(strict=True)
    inventory = validate_source(release, scope)
    if inventory[TASK_ID]["baseCommit"] != BASE:
        raise ValueError("The reviewed diagnostic source changed")
    pkg = output / "task"
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", DeprecationWarning)
        task = Task(pkg)
    if (tree_digest(pkg) != plan["taskTreeSha256"] or task.checksum != plan["taskChecksum"]
            or task.name != reviewed["harborTaskName"] or tree_digest(pkg / "tests") != reviewed["verifierSha256"]
            or sha(read_regular(pkg / "instruction.md")) != reviewed["statementSha256"]):
        raise ValueError("Prepared package or verifier changed")
    # Reconstruct the only approved derivation, rather than trusting a digest
    # supplied by an editable local plan.
    with tempfile.TemporaryDirectory(prefix="chungus-diagnostic-audit-") as temp:
        expected = Path(temp) / "task"
        _, checksum = derived_package(release, expected, reviewed)
        if checksum != plan["taskChecksum"] or tree_digest(expected) != plan["taskTreeSha256"]:
            raise ValueError("Prepared task is not the reviewed derivation")
    if implementation_identity(ROOT) != plan["implementationSha256"]:
        raise ValueError("The implementation changed; prepare a new version")
    return plan


def trial_config(output, plan, name):
    if name not in TRIAL_NAMES:
        raise ValueError("Unknown diagnostic condition")
    # Without a budget Harbor installs no turn-limit extension, so native Pi runs until it finishes.
    options = {"version": PI_VERSION, "reasoning_effort": "medium",
               **({} if plan["budgetCalls"] is None else {"max_turns": plan["budgetCalls"]})}
    if name in ("nop", "oracle"):
        agent = AgentConfig(name=name)
    elif name == "pi":
        agent = AgentConfig(import_path="harbor_agent:NativePi", model_name=MODEL, kwargs=options, override_timeout_sec=NO_AGENT_DEADLINE_SEC, override_setup_timeout_sec=NO_AGENT_DEADLINE_SEC)
    else:
        agent = AgentConfig(import_path="harbor_agent:ChungusPi", model_name=MODEL, override_timeout_sec=NO_AGENT_DEADLINE_SEC, override_setup_timeout_sec=NO_AGENT_DEADLINE_SEC,
            kwargs={**options, "package_root": str(ROOT), "version_label": plan["version"], "calls": plan["budgetCalls"]})
    return TrialConfig(task=TaskConfig(path=output / "task"), trial_name=name, trials_dir=output / "trials",
        agent=agent, environment=EnvironmentConfig(type="docker", delete=True, force_build=False), **NO_DEADLINES)


def receipt(output, plan, name):
    path = output / "trials" / name / "result.json"
    if not path.is_file():
        return None
    result = TrialResult.model_validate_json(path.read_text())
    expected_agent = "chungus-pi-diagnostic" if name == "chungus" else name
    if (result.task_checksum != plan["taskChecksum"] or result.task_name != plan["taskName"]
            or result.agent_info.name != expected_agent):
        raise ValueError("Trial receipt does not match its frozen condition")
    return result


def reward(result):
    if result is None or not result.reward_valid or result.exception_info is not None:
        return None
    values = result.verifier_result.rewards
    return values["reward"] if values and set(values) == {"reward"} and values["reward"] in (0, 1) else None


def refresh_report(output, *, check=True):
    subprocess.run(["node", str(ROOT / "research/round2/benchmark/harbor-report.mjs"),
                    str(output / "report.html"), str(output)], check=check)


async def run_phase(output, phase):
    plan = load_plan(output)
    require_docker()
    if phase == "live" and (reward(receipt(output, plan, "nop")) != 0
                            or reward(receipt(output, plan, "oracle")) != 1):
        raise ValueError("Official baseline and reference controls must pass before any model calls")
    for name in (("nop", "oracle") if phase == "controls" else ("pi", "chungus")):
        existing = receipt(output, plan, name)
        if existing is not None:
            if reward(existing) is None:
                raise ValueError("An existing trial has no valid reward; inspect before proceeding")
            continue  # retain settled results; never retry an unfavorable score
        if (output / "trials" / name).exists():
            raise ValueError("An interrupted trial needs review before another attempt")
        print(f"Starting Harbor {name}", flush=True)
        trial = await Trial.create(trial_config(output, plan, name))
        await trial.run()
        result = receipt(output, plan, name)
        print(f"{name}: reward {reward(result)}", flush=True)
        refresh_report(output)
        if reward(result) is None:
            raise RuntimeError("Harbor did not produce a valid grade; inspect the private trial logs")
    if phase == "controls" and (reward(receipt(output, plan, "nop")) != 0
                                or reward(receipt(output, plan, "oracle")) != 1):
        raise ValueError("Official control did not give its expected reward")


async def run_managed_phase(output, phase):
    # Give Harbor a chance to clean up its current trial when cancelled from
    # the interactive Pi command. Do not start another trial after cancellation.
    loop = asyncio.get_running_loop()
    current = asyncio.current_task()
    loop.add_signal_handler(signal.SIGTERM, current.cancel)
    try:
        await run_phase(output, phase)
    finally:
        loop.remove_signal_handler(signal.SIGTERM)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=("prepare", "controls", "live"))
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--release", type=Path)
    parser.add_argument("--version")
    parser.add_argument("--calls", type=int)
    parser.add_argument("--confirm-live", action="store_true",
        help="Explicitly approve native model calls; there is no turn, time or dollar limit unless --calls was given at prepare")
    args = parser.parse_args()
    output = args.output.resolve()
    if args.phase == "prepare":
        if args.release is None or args.version is None:
            parser.error("prepare requires --release and --version (--calls is optional)")
        print(json.dumps(prepare_release(args.release.resolve(), output, args.version, args.calls), indent=2))
        refresh_report(output)
    else:
        if args.phase == "live" and not args.confirm_live:
            parser.error("live requires explicit --confirm-live after provider-budget approval")
        try:
            asyncio.run(run_managed_phase(output, args.phase))
        finally:
            if (output / "pair-plan.json").is_file():
                refresh_report(output, check=False)


if __name__ == "__main__":
    main()
