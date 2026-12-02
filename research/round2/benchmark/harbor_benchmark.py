"""The Harbor benchmark: every cohort task x every setup x attempts, each graded by the task's own verifier.

Every choice comes from a benchmark settings file (defaults: harbor-benchmark.json) or the command line, and the
plan records what it used. The settings name the benchmark kind, and the runner reads that kind's tasks only
through its module (SOURCES). Standalone Pi runs through Harbor's Pi agent; every Chungus setup runs
`node dist/src/cli.js run ...`, the command a user runs, in the task's own container.

Phases:
  setups   [--settings FILE]                    what a settings file would run; no files written
  prepare  --output DIR [--settings FILE] --model PROVIDER/ID --thinking LEVEL --allow-host HOST [--allow-host ...]
           --key-env NAME [--decision-key-env NAME] [--version LABEL]
  controls --output DIR [--parallel N]          the official controls (no model calls)
  live     --output DIR --confirm-live [--parallel N]
  resume   --output DIR                         what a live run would still do, and the frozen selection; changes nothing
  report   --output DIR                         rewrite summary.json, trials.json and report.html
  cleanup  --output DIR                         remove this run's leftover Docker containers and networks
  review   --model PROVIDER/ID [--settings FILE] [--output DIR]
           readiness from data only: the release against its inventory and cohort, publication dates against the
           model's training cutoff in the settings, and a prepared run's controls; nothing is written

Preparation, the review and the controls make no model calls. Live trials run only on tasks whose controls pass (the
untouched task scores 0, and its reference solution, when it has one, scores 1), and only with --confirm-live. A
trial Harbor finished is final unless it failed on the model provider; resume runs those again. After a provider
failure, live starts no further trials. Keys are read by name from the environment of the live phase and are never
written anywhere.
"""
import argparse
import asyncio
from contextlib import contextmanager, redirect_stdout
from datetime import datetime, timezone
import fcntl
import hashlib
import html
from importlib.metadata import version as installed_version
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
from uuid import uuid4
import warnings

from harbor.models.trial.config import AgentConfig, EnvironmentConfig, TaskConfig, TrialConfig, VerifierConfig
from harbor.models.trial.result import TrialResult
from harbor.trial.trial import Trial

from benchmark_settings import (COMMON, HOST as HOST_PATTERN, KIND_KEYS, MODEL as MODEL_PATTERN, UNRECORDED,
                                load_settings, resolve_setups)
from benchmark_usage import chungus_calls, chungus_decisions, pi_calls, trial_usage
from harbor_agent import chungus_argv, package_versions
from outcomes import OUTCOMES, FINISHED_STATES, control_reward, harbor_grade, outcome
from release_files import read_regular, sha, tree_digest
import livecodebench
import swe_rebench

ROOT = Path(__file__).resolve().parents[3]
BENCHMARK = ROOT / "research/round2/benchmark"
# The built Chungus command, relative to the package root: every Chungus trial runs it.
BUILT_CLI = "dist/src/cli.js"
PHASES = ("setups", "prepare", "controls", "live", "resume", "report", "cleanup", "review")
# Each benchmark kind's module. The runner reads a kind only through these four functions:
#   cohort_ids(settings) -> the cohort's task IDs in order, after the settings' `tasks` filter (unknown IDs refused);
#   load(settings, fetch) -> {"dataset", "revision", "rows", ...}: the checked source. Every row has an `id`, the task
#       ID; the rest of a row is the kind's own. `fetch` allows downloads (prepare only);
#   package(source, row, destination, settings) -> writes one Harbor task folder at `destination` and returns its plan
#       entry: id, baseCommit, instructionSha256, agentTimeoutSec, taskName, taskChecksum, reference (the task has a
#       reference solution for the oracle control) and answerFile (the workspace file holding an agent's answer, or
#       None). The runner adds taskTreeSha256 and package;
#   published(source) -> each cohort task's source publication dates (YYYY-MM-DD, or None when unknown).
SOURCES = {"swe-rebench": swe_rebench, "livecodebench": livecodebench}
# Harbor agent and the name its receipts carry, for each kind of setup.
AGENTS = {"pi": ("harbor_agent:NativePi", "pi"), "chungus": ("harbor_agent:ChungusPi", "chungus")}
# Why an attempt's folder was moved aside before it ran again; the suffix names the archive.
ARCHIVES = {"interrupted": "interrupted", "provider failure": "provider-failure"}
VERSION_PATTERN = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,79}")
ENV_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
THINKING = re.compile(r"[a-z][a-z0-9-]{0,31}")
# A lifted limit. Harbor needs a finite value (an infinite one could serialize as null and fall back to the
# task's own limit); a build multiplier of this size lifts any task build limit of at least one second.
NO_LIMIT_SEC = 30 * 24 * 3600


def harbor_version():
    return installed_version("harbor")


def file_sha256(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def hidden(path, root):
    """A file a tool such as Finder may leave behind: some part of its path below `root` starts with a dot."""
    return any(part.startswith(".") for part in path.relative_to(root).parts)


def runner_sources():
    """The runner's own source files and the LiveCodeBench task templates; with the built Chungus package they are the
    implementation a run is tied to."""
    sources = [path for path in BENCHMARK.glob("*.py") if not path.name.startswith("test_")]
    sources += [path for path in BENCHMARK.glob("livecodebench/*") if path.is_file()]
    return sorted(path for path in sources if not hidden(path, BENCHMARK))


def implementation_identity(root):
    """Every built Chungus file, its lockfile, the runner's sources and the installed Harbor. Resume needs the same."""
    if not (root / BUILT_CLI).is_file():
        raise ValueError("Build Chungus first (npm run build)")
    files = sorted(path for path in (root / "dist/src").rglob("*") if path.is_file() and not hidden(path, root / "dist/src"))
    entries = [[p.relative_to(root).as_posix(), file_sha256(p)] for p in files]
    entries += [[name, file_sha256(root / name)] for name in ("package.json", "bun.lock")]
    entries += [[p.relative_to(BENCHMARK).as_posix(), file_sha256(p)] for p in runner_sources()]
    entries.append(["harbor", harbor_version()])
    return hashlib.sha256(json.dumps(entries, separators=(",", ":")).encode()).hexdigest()


def require_docker():
    try:
        subprocess.run(["docker", "info", "--format", "{{.ServerVersion}}"],
                       check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                       text=True, timeout=15)
    except (subprocess.SubprocessError, FileNotFoundError) as exc:
        raise RuntimeError("Docker is not accessible to the Pi process; no trials started") from exc


def check_selection(model, thinking, allowed_hosts, key_env, decision_key_env, decision_models):
    if not isinstance(model, str) or not MODEL_PATTERN.fullmatch(model):
        raise ValueError("Select the model as provider/id")
    if not isinstance(thinking, str) or not THINKING.fullmatch(thinking):
        raise ValueError("Select a thinking level")
    if not allowed_hosts or not all(isinstance(h, str) and HOST_PATTERN.fullmatch(h) for h in allowed_hosts):
        raise ValueError("Name each model host the trials may reach (--allow-host), as a bare host name")
    for name in (key_env, decision_key_env):
        if name is not None and not ENV_NAME.fullmatch(name):
            raise ValueError(f"{name!r} is not an environment variable name")
    if key_env is None:
        raise ValueError("Name the environment variable that holds the model's key (--key-env)")
    if decision_models and decision_key_env is None:
        raise ValueError("Setups use a decision model (" + ", ".join(decision_models)
                         + "); name the environment variable that holds its key (--decision-key-env)")


def describe_setups(settings_path=None):
    """What a settings file would run, without preparing anything. The Pi commands read every benchmark setting they
    use from this: model hosts from the decision models, the release, and where runs go."""
    settings = load_settings(settings_path)
    setups = resolve_setups(settings)
    tasks = SOURCES[settings["benchmark"]].cohort_ids(settings)
    return {"benchmark": settings["benchmark"], "settings": settings["file"], "release": settings["release"], "runs": settings["runs"],
            "setups": [{key: setup[key] for key in ("id", "agent", "mode", "settings", "decisionModel", "decisionMode")}
                       for setup in setups],
            "decisionModels": sorted({s["decisionModel"] for s in setups if s["decisionModel"]}),
            "tasks": len(tasks), "attempts": settings["attempts"], "parallel": settings["parallel"],
            "trials": len(tasks) * len(setups) * settings["attempts"]}


def prepare(output, *, settings=None, model, thinking, allowed_hosts, key_env, decision_key_env=None, version=None):
    loaded = load_settings(settings)
    source = SOURCES[loaded["benchmark"]]
    setups = resolve_setups(loaded)
    decision_models = sorted({s["decisionModel"] for s in setups if s["decisionModel"]})
    check_selection(model, thinking, allowed_hosts, key_env, decision_key_env, decision_models)
    version = output.name if version is None else version
    if not VERSION_PATTERN.fullmatch(version):
        raise ValueError("A version label uses letters, digits, '.', '_' and '-'")
    release, inventory_path, cohort_path = (Path(loaded[key]) for key in ("release", "releaseInventory", "cohort"))
    if output.exists() or output.is_relative_to(release):
        raise ValueError("Use a new run directory outside the benchmark download")
    found = source.load(loaded, fetch=True)
    versions = package_versions(ROOT)
    implementation = implementation_identity(ROOT)
    output.mkdir(parents=True, mode=0o700)
    tasks = []
    for row in found["rows"]:
        package = output / "tasks" / row["id"] / "package"
        package.parent.mkdir(parents=True)
        entry = source.package(found, row, package, loaded)
        # The runner checks this hash before controls, live and resume (validate_frozen_inputs), so it records it here.
        tasks.append({**entry, "taskTreeSha256": tree_digest(package), "package": package.relative_to(output).as_posix()})
    frozen = []
    (output / "settings").mkdir()
    for setup in setups:
        entry = {"id": setup["id"], "agent": setup["agent"], "mode": setup["mode"], "source": setup["settings"],
                 "settingsFile": None, "settingsSha256": setup["settingsSha256"], "decisionModel": setup["decisionModel"],
                 "command": None}
        if setup["settings"] is not None:
            copy = output / "settings" / f"{setup['id']}.json"
            shutil.copyfile(setup["settings"], copy)
            if file_sha256(copy) != setup["settingsSha256"]:
                raise ValueError(f"Settings file changed while preparing: {setup['settings']}")
            entry["settingsFile"] = copy.relative_to(output).as_posix()
        if setup["agent"] == "chungus":
            entry["command"] = chungus_argv(model, thinking, setup["mode"], cli=BUILT_CLI, task_file="TASK_FILE",
                                            repo="REPOSITORY", settings=None if setup["settings"] is None else "SETTINGS_FILE",
                                            output="OUTPUT")
        frozen.append(entry)
    values = {key: loaded[key] for key in COMMON + KIND_KEYS[loaded["benchmark"]] if key not in UNRECORDED}
    plan = {"schemaVersion": 3, "benchmark": loaded["benchmark"], "version": version, "runNamespace": uuid4().hex[:12],
            "implementationSha256": implementation, "harborVersion": harbor_version(), "piVersion": versions["pi"],
            "bunVersion": versions["bun"],
            "source": {"dataset": found["dataset"], "revision": found["revision"], "release": str(release),
                       "inventory": {"path": str(inventory_path), "sha256": file_sha256(inventory_path)},
                       "cohort": {"path": str(cohort_path), "sha256": file_sha256(cohort_path)}},
            "settings": {"file": loaded["file"], "sha256": loaded["sha256"], "defaults": loaded["defaults"],
                         "defaultsSha256": loaded["defaultsSha256"], "values": values},
            "model": model, "thinking": thinking, "keyEnv": key_env, "decisionKeyEnv": decision_key_env,
            "allowedHosts": list(allowed_hosts), "decisionModels": decision_models,
            "attempts": loaded["attempts"], "parallel": loaded["parallel"], "tasksFilter": loaded["tasks"],
            "taskTimeLimits": loaded["taskTimeLimits"], "setupHosts": loaded["setupHosts"], "prices": loaded["prices"],
            "tasks": tasks, "setups": frozen}
    (output / "plan.json").write_text(json.dumps(plan, indent=2) + "\n")
    return plan


def open_plan(output):
    """A prepared run's plan file, opened for reading."""
    try:
        return (output / "plan.json").open("rb")
    except (FileNotFoundError, NotADirectoryError):
        raise ValueError(f"{output} is not a prepared benchmark run") from None


def read_plan(output):
    """A prepared run's plan, in this runner's format; the run may have been prepared by other code."""
    with open_plan(output) as handle:
        plan = json.loads(handle.read())
    if not isinstance(plan, dict) or plan.get("schemaVersion") != 3:
        raise ValueError("This run was prepared by a different runner; prepare a new run")
    return plan


def same_implementation(plan):
    return implementation_identity(ROOT) == plan["implementationSha256"]


def load_plan(output):
    """A prepared run's plan, when the code that prepared it is the code here: what controls, live and resume need."""
    plan = read_plan(output)
    if not same_implementation(plan):
        raise ValueError("The implementation changed since preparation; prepare a new run")
    return plan


def validate_frozen_inputs(output, plan):
    for setup in plan["setups"]:
        if setup["settingsFile"] is not None:
            try:
                matches = sha(read_regular(output / setup["settingsFile"])) == setup["settingsSha256"]
            except (OSError, ValueError):
                matches = False
            if not matches:
                raise ValueError(f"Frozen setup settings changed: {setup['id']}")
    for task in plan["tasks"]:
        try:
            matches = tree_digest(output / task["package"]) == task["taskTreeSha256"]
        except (OSError, ValueError):
            matches = False
        if not matches:
            raise ValueError(f"Frozen task package changed: {task['id']}")


def trial_name(plan, task, label):
    # Harbor derives its Compose project from trial_name, so it must be unique across the whole run.
    return f"{task['id']}__{label}__{plan['runNamespace']}"


def task_limits(plan):
    """Lifted by default; with taskTimeLimits Harbor applies the task's own agent, verifier and build limits."""
    if plan["taskTimeLimits"]:
        return {}, {}
    return ({"override_timeout_sec": NO_LIMIT_SEC},
            {"verifier": VerifierConfig(override_timeout_sec=NO_LIMIT_SEC), "environment_build_timeout_multiplier": float(NO_LIMIT_SEC)})


def trial_config(output, plan, task, setup, attempt):
    agent_limits, trial_limits = task_limits(plan)
    import_path, _ = AGENTS[setup["agent"]]
    kwargs = {"version": plan["piVersion"], "reasoning_effort": plan["thinking"],
              "instruction_sha256": task["instructionSha256"], "base_commit": task["baseCommit"]}
    if setup["agent"] == "chungus":
        kwargs.update(package_root=str(ROOT), mode=setup["mode"],
                      settings_file=None if setup["settingsFile"] is None else str(output / setup["settingsFile"]),
                      decision_key_env=plan["decisionKeyEnv"] if setup["decisionModel"] else None)
    if setup["agent"] == "pi":
        kwargs.update(answer_file=task["answerFile"])
    # Harbor reads the key named keyEnv from the live phase's environment and passes it only to the agent's run.
    # An explicit host list replaces Harbor's own guess at the model host. Installing the agent is Harbor's step,
    # not a limit the task declares, so it is never cut off.
    agent = AgentConfig(import_path=import_path, model_name=plan["model"], model_api_key_name=plan["keyEnv"],
                        extra_allowed_hosts=plan["allowedHosts"], kwargs=kwargs,
                        override_setup_timeout_sec=NO_LIMIT_SEC, **agent_limits)
    return TrialConfig(task=TaskConfig(path=output / task["package"]),
                       trial_name=trial_name(plan, task, f"{setup['id']}-{attempt}"),
                       trials_dir=output / "trials" / task["id"], agent=agent,
                       environment=EnvironmentConfig(type="docker", delete=True, force_build=False), **trial_limits)


def control_config(output, plan, task, name):
    _, trial_limits = task_limits(plan)
    return TrialConfig(task=TaskConfig(path=output / task["package"]), trial_name=trial_name(plan, task, name),
                       trials_dir=output / "trials" / task["id"] / "controls", agent=AgentConfig(name=name),
                       environment=EnvironmentConfig(type="docker", delete=True, force_build=False), **trial_limits)


def saved_result(config):
    path = config.trials_dir / config.trial_name / "result.json"
    try:
        result = json.loads(path.read_text())
    except (FileNotFoundError, UnicodeDecodeError, json.JSONDecodeError):
        return None  # The process may have stopped while writing its receipt.
    if not isinstance(result, dict):
        return None
    error = result.get("exception_info")
    if isinstance(error, dict) and error.get("exception_type") == "CancelledError":
        return None
    return result


def agent_log(config, agent):
    """Standalone Pi's JSON event stream for a trial; Chungus's record is in Harbor's receipt."""
    return optional_text(config.trials_dir / config.trial_name / "agent/pi.txt") if agent == "pi" else None


def trial_outcome(config, agent):
    saved = saved_result(config)
    return None if saved is None else outcome(saved, agent, agent_log(config, agent))


def settled(config, agent):
    # A trial Harbor finished is final, except one that failed on the provider: resume runs that one again.
    result = trial_outcome(config, agent)
    return result is not None and result != "provider failure"


def archive_pending_attempt(config, agent):
    directory = config.trials_dir / config.trial_name
    if directory.exists():
        # Keep the earlier attempt's logs and spend outside the path the new trial will use.
        reason = "provider failure" if trial_outcome(config, agent) == "provider failure" else "interrupted"
        directory.rename(directory.with_name(f"{directory.name}.{ARCHIVES[reason]}-{uuid4().hex}"))


def work_items(output, plan, eligible):
    """Rotate setups across task images so early completions cover more than one setup."""
    tasks = [task for task in plan["tasks"] if task["id"] in eligible]
    setups = plan["setups"]
    for attempt in range(1, plan["attempts"] + 1):
        for offset in range(len(setups)):
            for index, task in enumerate(tasks):
                setup = setups[(offset + index + attempt - 1) % len(setups)]
                if not settled(trial_config(output, plan, task, setup, attempt), setup["agent"]):
                    yield task, setup, attempt


def receipt(config, task, expected_agent):
    saved = saved_result(config)
    if saved is None:
        return None
    result = TrialResult.model_validate(saved)
    if result.task_checksum != task["taskChecksum"] or result.task_name != task["taskName"] or result.agent_info.name != expected_agent:
        raise ValueError(f"Trial receipt does not match its frozen setup: {config.trials_dir / config.trial_name}")
    return result


def seconds(phase):
    try:
        started, finished = (datetime.fromisoformat(phase[key].replace("Z", "+00:00")) for key in ("started_at", "finished_at"))
    except (TypeError, KeyError, AttributeError, ValueError):
        return None
    return (finished - started).total_seconds()


def optional_text(path):
    try:
        return path.read_text()
    except FileNotFoundError:
        return None


def agent_usage(setup, logs, prices):
    """Tokens, cost and decisions from the agent's own records in a trial's agent log folder."""
    if setup["agent"] == "pi":
        return trial_usage(pi_calls(optional_text(logs / "pi.txt")), prices), None
    events = optional_text(logs / "chungus-events.jsonl")
    return trial_usage(chungus_calls(events), prices), chungus_decisions(events) if events is not None else None


def trial_row(output, plan, task, setup, attempt):
    config = trial_config(output, plan, task, setup, attempt)
    saved = saved_result(config)
    if saved is None:
        return None
    _, expected_agent = AGENTS[setup["agent"]]
    if (saved.get("task_checksum"), saved.get("task_name"), (saved.get("agent_info") or {}).get("name")) != (
            task["taskChecksum"], task["taskName"], expected_agent):
        raise ValueError(f"Trial receipt does not match its frozen setup: {config.trials_dir / config.trial_name}")
    usage, decisions = agent_usage(setup, config.trials_dir / config.trial_name / "agent", plan["prices"])
    agent_sec = seconds(saved.get("agent_execution"))
    limit = task.get("agentTimeoutSec")
    error = saved.get("exception_info") or {}
    metadata = ((saved.get("agent_result") or {}).get("metadata") or {}).get("chungus") or {}
    return {"task": task["id"], "setup": setup["id"], "attempt": attempt,
            "outcome": outcome(saved, setup["agent"], agent_log(config, setup["agent"])),
            "reward": harbor_grade(saved), "error": error.get("exception_type"), "chungusState": metadata.get("state"),
            "agentSec": agent_sec, "trialSec": seconds(saved), "declaredAgentLimitSec": limit,
            "overDeclaredLimit": None if agent_sec is None or limit is None else agent_sec > limit,
            "usage": usage, "decisions": decisions}


def archived_rows(output, plan):
    """The spend of attempts moved aside before they ran again: interrupted ones and ones that failed on the provider."""
    rows = []
    for task in plan["tasks"]:
        for setup in plan["setups"]:
            for attempt in range(1, plan["attempts"] + 1):
                config = trial_config(output, plan, task, setup, attempt)
                for reason, suffix in ARCHIVES.items():
                    for archive in sorted(config.trials_dir.glob(f"{config.trial_name}.{suffix}-*")):
                        usage, _ = agent_usage(setup, archive / "agent", plan["prices"])
                        # An interrupted attempt never finished; a provider failure is the outcome it was moved aside for.
                        rows.append({"task": task["id"], "setup": setup["id"], "attempt": attempt, "reason": reason,
                                     "outcome": "provider failure" if reason == "provider failure" else None,
                                     "archive": archive.name, "usage": usage})
    return rows


def require_trial_networks(count):
    # The tasks use one Compose bridge per trial. Hold the probes simultaneously to check capacity at this parallelism.
    networks = []
    prefix = f"chungus-network-check-{uuid4().hex}"
    try:
        for i in range(count):
            name = f"{prefix}-{i}"
            subprocess.run(["docker", "network", "create", "--driver", "bridge", "--internal", name],
                           check=True, capture_output=True, text=True, timeout=15)
            networks.append(name)
    except (OSError, subprocess.SubprocessError):
        raise RuntimeError(f"Docker allocated only {len(networks)} of {count} trial networks. "
                           "Free Docker network capacity or resume with lower parallelism.") from None
    finally:
        if networks:
            try:
                subprocess.run(["docker", "network", "rm", *networks], check=True, capture_output=True, text=True, timeout=15)
            except (OSError, subprocess.SubprocessError):
                raise RuntimeError(f"Docker could not remove temporary networks with prefix {prefix}") from None


def cleanup_trial_projects(plan):
    # Only act on exact Compose project labels from this frozen run.
    if not re.fullmatch(r"[0-9a-f]{12}", plan["runNamespace"]):
        raise ValueError("Invalid benchmark Docker namespace")
    labels = ["nop", "oracle"] + [f"{setup['id']}-{attempt}" for setup in plan["setups"]
                                   for attempt in range(1, plan["attempts"] + 1)]
    projects = {f"{trial_name(plan, task, label).lower()}__env" for task in plan["tasks"] for label in labels}
    project_label = "com.docker.compose.project"
    output_format = '{{.ID}} {{.Label "com.docker.compose.project"}}'
    try:
        for listing, remove in ((["ps", "-a"], ["rm", "-f"]), (["network", "ls"], ["network", "rm"])):
            result = subprocess.run(["docker", *listing, "--no-trunc", "--filter", f"label={project_label}",
                                     "--format", output_format], check=True, capture_output=True, text=True, timeout=15)
            ids = [rid for row in result.stdout.splitlines() for rid, _, project in [row.partition(" ")] if project in projects]
            if ids:
                subprocess.run(["docker", *remove, *ids], check=True, capture_output=True, text=True, timeout=15)
    except (OSError, subprocess.SubprocessError):
        raise RuntimeError("Docker could not complete cleanup for this benchmark. Resume after Docker recovers.") from None


def record_phase(output, phase, parallel):
    with (output / "phases.jsonl").open("a") as log:
        log.write(json.dumps({"phase": phase, "parallel": parallel, "startedAt": datetime.now(timezone.utc).isoformat()}) + "\n")


class TrialsNotRun(RuntimeError):
    """Harbor could not run some trials; the settled ones are kept."""


async def run_trials(configs, parallel, on_done, agent_of, keep_starting=lambda: True):
    """Run each (config, item) through Harbor, `parallel` at a time; agent_of(item) names the item's agent. Returns
    the items never started because keep_starting() turned false; they stay pending for resume."""
    gate = asyncio.Semaphore(parallel)
    failures, skipped = [], []

    async def one(config, item):
        async with gate:
            if not keep_starting():
                skipped.append(item)
                return
            try:
                # Move an earlier attempt aside only now: a trial that never starts keeps its receipt.
                archive_pending_attempt(config, agent_of(item))
                trial = await Trial.create(config)
                await trial.run()
            except Exception as error:
                failures.append(config.trial_name)
                print(f"trial {config.trial_name} could not run: {type(error).__name__}. See private trial logs.", flush=True)
                return
            on_done(config, item)
    await asyncio.gather(*(one(config, item) for config, item in configs))
    if failures:
        raise TrialsNotRun(f"{len(failures)} trial(s) could not run; see the lines above. Settled trials are kept.")
    return skipped


def control_names(task):
    """Every task runs the nop control; only a task with a reference solution also runs the oracle."""
    return ("nop", "oracle") if task["reference"] else ("nop",)


def passes_controls(task, nop, oracle):
    """A task's controls pass when the untouched task scores 0 and its reference solution, when it has one, scores 1."""
    return nop == 0 and (oracle == 1 or not task["reference"])


async def run_controls(output, parallel):
    require_docker()
    plan = load_plan(output)
    validate_frozen_inputs(output, plan)
    grades = {}
    pending = []
    for task in plan["tasks"]:
        for name in control_names(task):
            config = control_config(output, plan, task, name)
            grade = control_reward(receipt(config, task, name))
            grades[task["id"], name] = grade
            if grade is None:
                pending.append((config, (task, name)))

    def done(config, item):
        task, name = item
        grade = control_reward(receipt(config, task, name))
        grades[task["id"], name] = grade
        print(f"control {task['id']} {name}: {'no valid grade' if grade is None else f'reward {grade}'}", flush=True)
    cleanup_trial_projects(plan)
    require_trial_networks(min(parallel, len(pending)))
    await run_trials(pending, parallel, done, agent_of=lambda item: item[1])
    ungraded = [f"{task} {name}" for (task, name), grade in grades.items() if grade is None]
    if ungraded:
        raise RuntimeError(f"{len(ungraded)} control(s) have no valid grade. First: {ungraded[0]}. "
                           "Inspect the trial logs before resuming. Paid trials did not start.")
    controls = {}
    for task in plan["tasks"]:
        nop, oracle = grades[task["id"], "nop"], grades.get((task["id"], "oracle"))
        controls[task["id"]] = {"nop": nop, "oracle": oracle, "eligible": passes_controls(task, nop, oracle)}
    controls_path = output / "controls.json"
    temporary = controls_path.with_suffix(".tmp")
    temporary.write_text(json.dumps(controls, indent=2) + "\n")
    temporary.replace(controls_path)
    eligible = sum(1 for entry in controls.values() if entry["eligible"])
    print(f"controls: {eligible} of {len(controls)} tasks grade correctly", flush=True)
    return controls


def collect(output, plan):
    rows = []
    for task in plan["tasks"]:
        for setup in plan["setups"]:
            for attempt in range(1, plan["attempts"] + 1):
                row = trial_row(output, plan, task, setup, attempt)
                if row is not None:
                    rows.append(row)
    return rows


def mean(values):
    known = [value for value in values if value is not None]
    return sum(known) / len(known) if known else None


def add_counts(total, counts):
    for key, value in (counts or {}).items():
        if isinstance(value, dict):
            add_counts(total.setdefault(key, {}), value)
        else:
            total[key] = total.get(key, 0) + value
    return total


def merge_counts(items):
    """Sum (possibly nested) count maps; None when there are none."""
    items = list(items)
    if not items:
        return None
    total = {}
    for counts in items:
        add_counts(total, counts)
    return total


def failure_reason(row):
    """Why a trial is a harness failure, from its row only."""
    if row.get("chungusState") is not None and row["chungusState"] not in FINISHED_STATES:
        return row["chungusState"]
    if row.get("error"):
        return row["error"]
    if row.get("reward") is None:
        return "no grade"
    return "no usable final reply or state"  # standalone Pi's last reply failed, or Chungus left no status.json


def setup_summary(setup, rows, archived):
    usage = [row["usage"] for row in rows]
    counted = {name: sum(row["outcome"] == name for row in rows) for name in OUTCOMES}
    harness = [failure_reason(row) for row in rows if row["outcome"] == "harness failure"]
    complete = [u for u in usage if u["costComplete"]]
    agent_sec = [row["agentSec"] for row in rows if row["agentSec"] is not None]
    decisions = [row["decisions"] for row in rows if row.get("decisions")]
    return {"agent": setup["agent"], "mode": setup["mode"], "settingsSha256": setup["settingsSha256"],
            "decisionModel": setup["decisionModel"], "trials": len(rows),
            "solved": counted["solved"], "modelFailures": counted["model failure"],
            "harnessFailures": counted["harness failure"], "harnessFailureTypes": merge_counts({r: 1} for r in harness) or {},
            "providerFailures": counted["provider failure"],
            # Every trial Harbor finished is in the denominator, whatever its outcome.
            "solveRate": counted["solved"] / len(rows) if rows else None,
            # Known cost across every trial, and the mean over trials whose every call has a price.
            "knownCostUsd": sum(u["costUsd"] for u in usage if u["costUsd"] is not None),
            "meanCostUsd": mean(u["costUsd"] for u in complete), "costCompleteTrials": len(complete),
            "costSources": sorted({source for u in usage for source in u["costSources"]}),
            "unpricedCalls": sum(u["unpricedCalls"] or 0 for u in usage),
            "meanInputTokens": mean(u["inputTokens"] for u in usage), "meanOutputTokens": mean(u["outputTokens"] for u in usage),
            "meanCacheReadTokens": mean(u["cacheReadTokens"] for u in usage),
            "decisionCalls": sum(u["decisionCalls"] or 0 for u in usage),
            "decisionCostUsd": sum(u["decisionCostUsd"] or 0 for u in usage),
            "meanAgentSec": mean(agent_sec), "maxAgentSec": max(agent_sec) if agent_sec else None,
            "overDeclaredLimit": sum(row["overDeclaredLimit"] is True for row in rows),
            "rerunAttempts": merge_counts({row["reason"]: 1} for row in archived) or {},
            "rerunCostUsd": sum(r["usage"]["costUsd"] for r in archived if r["usage"]["costUsd"] is not None),
            "decisions": merge_counts(d["byReason"] for d in decisions),
            "decisionsByPurpose": merge_counts(d["byPurpose"] for d in decisions)}


def comparison(rows, setup, baseline, kind):
    by_key = {(row["task"], row["attempt"]): row for row in rows if row["setup"] == baseline["id"]}
    pairs = [(by_key[(row["task"], row["attempt"])], row) for row in rows
             if row["setup"] == setup["id"] and (row["task"], row["attempt"]) in by_key]
    costs = [(a["usage"]["costUsd"], b["usage"]["costUsd"]) for a, b in pairs if a["usage"]["costComplete"] and b["usage"]["costComplete"]]
    base_cost = sum(a for a, _ in costs)
    return {"setup": setup["id"], "baseline": baseline["id"], "kind": kind, "pairedTrials": len(pairs),
            "solveRateDifference": (sum((b["outcome"] == "solved") - (a["outcome"] == "solved") for a, b in pairs) / len(pairs))
            if pairs else None,
            "costPairs": len(costs), "costRatio": sum(b for _, b in costs) / base_cost if costs and base_cost else None}


def summarize(plan, rows, archived=()):
    setups = {setup["id"]: setup_summary(setup, [row for row in rows if row["setup"] == setup["id"]],
                                         [row for row in archived if row["setup"] == setup["id"]]) for setup in plan["setups"]}
    comparisons = []
    standalone = [setup for setup in plan["setups"] if setup["agent"] == "pi"]
    for setup in plan["setups"]:
        if setup["agent"] != "chungus":
            continue
        comparisons += [comparison(rows, setup, pi, "standalone Pi") for pi in standalone]
        if setup["settingsFile"] is not None:
            comparisons += [comparison(rows, setup, plain, "same mode without settings") for plain in plan["setups"]
                            if plain["agent"] == "chungus" and plain["mode"] == setup["mode"] and plain["settingsFile"] is None]
    return {"setups": setups, "comparisons": comparisons}


def phases_used(output):
    path = output / "phases.jsonl"
    return [json.loads(line) for line in path.read_text().splitlines()] if path.is_file() else []


def fmt(value, digits=3):
    if value is None:
        return "–"
    return f"{value:.{digits}f}" if isinstance(value, float) else str(value)


def write_report(output, plan, rows, controls):
    archived = archived_rows(output, plan)
    summary = {"version": plan["version"], "model": plan["model"], "thinking": plan["thinking"],
               "decisionModels": plan["decisionModels"], "attempts": plan["attempts"], "taskTimeLimits": plan["taskTimeLimits"],
               "prices": plan["prices"], "phases": phases_used(output),
               "eligibleTasks": sorted(task for task, entry in controls.items() if entry["eligible"]),
               "eligibleWithoutReference": sorted(task for task, entry in controls.items()
                                                  if entry["eligible"] and entry["oracle"] is None),
               **summarize(plan, rows, archived)}
    (output / "summary.json").write_text(json.dumps(summary, indent=2) + "\n")
    (output / "trials.json").write_text(json.dumps({"trials": rows, "archived": archived}, indent=2) + "\n")
    e = html.escape

    def reruns(counts):
        return ", ".join(f"{count} {reason}" for reason, count in counts.items()) or "0"
    by_setup = "".join(
        f"<tr><td>{e(sid)}</td><td>{e(s['mode'] or 'standalone Pi')}</td><td>{fmt(s['solveRate'])}</td><td>{s['solved']}</td>"
        f"<td>{s['modelFailures']}</td><td>{s['harnessFailures']}</td><td>{s['providerFailures']}</td><td>{fmt(s['meanCostUsd'], 4)}</td>"
        f"<td>{s['costCompleteTrials']}/{s['trials']}</td><td>{e(', '.join(s['costSources']) or '–')}</td>"
        f"<td>{fmt(s['decisionCostUsd'], 4)}</td><td>{fmt(s['meanInputTokens'], 0)}</td><td>{fmt(s['meanOutputTokens'], 0)}</td>"
        f"<td>{fmt(s['meanAgentSec'], 0)}</td><td>{fmt(s['maxAgentSec'], 0)}</td><td>{s['overDeclaredLimit']}</td>"
        f"<td>{e(reruns(s['rerunAttempts']))} · {fmt(s['rerunCostUsd'], 4)}</td></tr>"
        for sid, s in summary["setups"].items())
    compare = "".join(f"<tr><td>{e(c['setup'])}</td><td>{e(c['baseline'])}</td><td>{e(c['kind'])}</td><td>{c['pairedTrials']}</td>"
                      f"<td>{fmt(c['solveRateDifference'])}</td><td>{c['costPairs']}</td><td>{fmt(c['costRatio'], 2)}</td></tr>"
                      for c in summary["comparisons"])
    trials = "".join(f"<tr><td>{e(r['task'])}</td><td>{e(r['setup'])}</td><td>{r['attempt']}</td><td>{e(r['outcome'])}</td>"
                     f"<td>{e(r['error'] or '')}</td><td>{fmt(r['agentSec'], 0)}</td><td>{fmt(r['declaredAgentLimitSec'], 0)}</td>"
                     f"<td>{fmt(r['usage']['costUsd'], 4)}</td><td>{e(', '.join(r['usage']['costSources']))}</td></tr>"
                     for r in rows)
    prices = ", ".join(f"{model}: {', '.join(f'{k} ${v}/M' for k, v in price.items())}" for model, price in plan["prices"].items())
    limits = "the tasks' own declared limits" if plan["taskTimeLimits"] else "no time limit (the tasks' declared limits are lifted)"
    # A task without a reference solution passes its controls on the untouched task alone.
    unreferenced = summary["eligibleWithoutReference"]
    without_reference = (f", {len(unreferenced)} of them ({e(', '.join(unreferenced))}) eligible without a reference control"
                         if unreferenced else "")
    (output / "report.html").write_text(f"""<!doctype html><meta charset="utf-8"><title>{e(plan['benchmark'])} benchmark</title>
<style>:root{{--fg:#111;--bg:#fff;--line:#ccc}}@media (prefers-color-scheme: dark){{:root{{--fg:#eee;--bg:#111;--line:#444}}}}
body{{font:14px system-ui;margin:24px;color:var(--fg);background:var(--bg)}}table{{border-collapse:collapse;margin:12px 0 28px}}
td,th{{border:1px solid var(--line);padding:4px 8px;text-align:right}}td:first-child,th:first-child{{text-align:left}}</style>
<h1>{e(plan['benchmark'])} benchmark · {e(plan['version'])}</h1>
<p>{len(summary['eligibleTasks'])} tasks that pass the official controls{without_reference} · {plan['attempts']} attempts · {e(plan['model'])} thinking {e(plan['thinking'])}
· decision models: {e(', '.join(plan['decisionModels']) or 'none')} · {limits}.</p>
<p>Every trial Harbor finished counts, and each one is solved or a model, harness or provider failure.
Solved: Harbor's verifier gave reward 1.
Provider failure: the model provider kept failing until the agent's retries ran out; Chungus records this as its run state
<code>provider_error</code>, and standalone Pi writes it to its JSON event stream.
Model failure: the agent ended normally and Harbor graded the result 0; for Chungus this is the run state <code>completed</code>
or <code>budget_exhausted</code>, whatever error Harbor recorded, and for standalone Pi, Harbor recorded no error and Pi's last
reply ended normally.
Harness failure: everything else. Harbor gave no grade; Chungus ended <code>infra_error</code>, <code>unsupported</code> or
<code>cancelled</code>, or left no state; or, for standalone Pi, Harbor recorded an error, or Pi's last reply ended in an error
(a 401, a 400, a context overflow, retries that stopped early) or was aborted, or Pi recorded no reply.
Resume runs provider failures again and keeps every other finished trial. An attempt that was interrupted or failed on the
provider is kept apart, with its spend, under 'Rerun attempts'.
Each call's cost comes from the provider's bill, a price in the benchmark settings, or Pi's catalog, in that order; a call with
none is unpriced and its tokens are still counted. Mean cost covers only trials whose every call is priced.
Price settings: {e(prices or 'none')}.</p>
<h2>By setup</h2><table><tr><th>Setup</th><th>Mode</th><th>Solve rate</th><th>Solved</th><th>Model failures</th><th>Harness failures</th>
<th>Provider failures</th><th>Mean cost $</th><th>Fully priced</th><th>Cost sources</th><th>Decision model $</th>
<th>Mean input tokens</th><th>Mean output tokens</th><th>Mean agent s</th><th>Max agent s</th><th>Over declared limit</th>
<th>Rerun attempts · known $</th></tr>{by_setup}</table>
<h2>Comparisons (same task and attempt)</h2><table><tr><th>Setup</th><th>Baseline</th><th>Kind</th><th>Pairs</th>
<th>Solve-rate difference</th><th>Cost pairs</th><th>Cost ratio</th></tr>{compare}</table>
<h2>Trials</h2><table><tr><th>Task</th><th>Setup</th><th>Attempt</th><th>Outcome</th><th>Error</th><th>Agent s</th>
<th>Declared limit s</th><th>Cost $</th><th>Cost source</th></tr>{trials}</table>""")
    return summary


def read_controls(output, plan):
    try:
        controls = json.loads((output / "controls.json").read_text())
    except FileNotFoundError:
        raise ValueError("This benchmark has no completed controls and cannot run live trials") from None
    if not isinstance(controls, dict) or controls.keys() != {task["id"] for task in plan["tasks"]}:
        raise ValueError("Saved controls do not match the frozen task set")
    for task in plan["tasks"]:
        entry = controls[task["id"]]
        # The oracle grade is null exactly when the task has no reference solution.
        if (not isinstance(entry, dict) or entry.get("nop") not in (0, 1) or "oracle" not in entry
                or entry["oracle"] not in ((0, 1) if task["reference"] else (None,))
                or entry.get("eligible") is not passes_controls(task, entry["nop"], entry["oracle"])):
            raise ValueError(f"Saved controls do not give a valid grade and eligibility for {task['id']}")
    return controls


def resume_plan(output):
    """What live would still run, the frozen selection, and the variables live reads the keys from."""
    plan = load_plan(output)
    validate_frozen_inputs(output, plan)
    result = {"version": plan["version"], "parallel": plan["parallel"], "model": plan["model"], "thinking": plan["thinking"],
              "keyEnv": plan["keyEnv"], "decisionKeyEnv": plan["decisionKeyEnv"], "decisionModels": plan["decisionModels"]}
    if (output / "controls.json").is_file():
        eligible = {task for task, entry in read_controls(output, plan).items() if entry["eligible"]}
    else:
        # Until the controls finish, every task could still qualify.
        eligible = {task["id"] for task in plan["tasks"]}
        result["controlsPending"] = True
    return {**result, "remaining": sum(1 for _ in work_items(output, plan, eligible))}


def review(settings_path, model, output=None):
    """Readiness from data only: the release matches its inventory and cohort (the same check prepare makes), which
    cohort tasks were published after the model's training cutoff in the settings, and how a prepared run (`output`,
    prepared from the same release and cohort) graded in its controls. Makes no model calls, downloads nothing and
    writes nothing."""
    settings = load_settings(settings_path)
    source = SOURCES[settings["benchmark"]]
    found = source.load(settings, fetch=False)
    cutoff = settings["cutoffs"].get(model)
    dates = source.published(found)
    # A task with a missing date is neither after nor before the cutoff: it is listed as unknown.
    unknown = sorted(task for task, days in dates.items() if not days or None in days)
    known = {task: days for task, days in dates.items() if task not in unknown}
    after = sorted(task for task, days in known.items() if cutoff is not None and min(days) > cutoff)
    result = {"benchmark": settings["benchmark"], "settings": settings["file"], "dataset": found["dataset"],
              "revision": found["revision"], "tasks": len(found["rows"]), "model": model, "cutoff": cutoff,
              "afterCutoff": None if cutoff is None else len(after),
              "notAfterCutoff": None if cutoff is None else sorted(set(known) - set(after)), "dateUnknown": unknown,
              "notes": []}
    if cutoff is None:
        result["notes"].append(f"No training cutoff for {model} in the benchmark settings (cutoffs); "
                               "no task was checked against one.")
    if output is not None:
        plan = read_plan(output)
        # The run must come from the same release and cohort. The settings file's own hash is not compared: it also
        # holds the cutoffs, which a run does not record.
        if (plan["benchmark"], plan["source"]["dataset"], plan["source"]["revision"], plan["source"]["cohort"]["sha256"]) != (
                settings["benchmark"], found["dataset"], found["revision"], file_sha256(settings["cohort"])):
            raise ValueError(f"{output} was prepared from {plan['settings']['file']} ({plan['benchmark']} "
                             f"{plan['source']['revision']}); review it with --settings that file")
        if plan["model"] != model:
            result["notes"].append(f"{output} was prepared with {plan['model']}, not {model}.")
        if not (ROOT / BUILT_CLI).is_file():
            result["notes"].append("Chungus is not built here, so whether it changed since this run was prepared is unknown.")
        elif not same_implementation(plan):
            result["notes"].append("Chungus changed since this run was prepared; live and resume will refuse it.")
        if (output / "controls.json").is_file():
            controls = read_controls(output, plan)
            result["controls"] = {"tasks": len(controls), "eligible": sum(entry["eligible"] for entry in controls.values())}
        else:
            result["notes"].append(f"The controls of {output} have not finished; run /chungus benchmark resume {output}.")
    return result


def require_keys(plan):
    names = [plan["keyEnv"]]
    if any(setup["decisionModel"] for setup in plan["setups"]):
        names.append(plan["decisionKeyEnv"])
    for name in names:
        if not os.environ.get(name, "").strip():
            raise ValueError(f"{name} is required for live trials; no model calls were made")


async def run_live(output, parallel):
    require_docker()
    plan = load_plan(output)
    controls = read_controls(output, plan)
    validate_frozen_inputs(output, plan)
    eligible = [task for task, entry in controls.items() if entry["eligible"]]
    if not eligible:
        raise ValueError("No task passed its official controls; no model calls were made")
    require_keys(plan)
    total = len(eligible) * len(plan["setups"]) * plan["attempts"]
    items = list(work_items(output, plan, eligible))
    # Resume runs a trial that failed on the provider first, then the rest in their usual order (a stable sort).
    items.sort(key=lambda item: trial_outcome(trial_config(output, plan, *item), item[1]["agent"]) != "provider failure")
    done_count = [total - len(items)]
    provider_failures = []

    def done(config, item):
        task, setup, attempt = item
        row = trial_row(output, plan, task, setup, attempt)
        done_count[0] += 1
        if row["outcome"] == "provider failure":
            provider_failures.append(row)
        detail = f" ({failure_reason(row)})" if row["outcome"] == "harness failure" else ""
        print(f"trial {done_count[0]}/{total} {task['id']} {setup['id']} attempt {attempt}: {row['outcome']}{detail}"
              f" · {fmt(row['agentSec'], 0)} s", flush=True)
        write_report(output, plan, collect(output, plan), controls)
    pending = [(trial_config(output, plan, *item), item) for item in items]
    cleanup_trial_projects(plan)
    require_trial_networks(min(parallel, len(pending)))
    record_phase(output, "live", parallel)
    not_run = None
    try:
        await run_trials(pending, parallel, done, agent_of=lambda item: item[1]["agent"],
                         keep_starting=lambda: not provider_failures)
    except TrialsNotRun as error:
        not_run = str(error)
    finally:
        summary = write_report(output, plan, collect(output, plan), controls)
    print(f"report: {output / 'report.html'}", flush=True)
    problems = []
    if provider_failures:
        first = provider_failures[0]
        problems.append(f"{first['task']} {first['setup']} attempt {first['attempt']} failed on the model provider; "
                        "no further trials were started. Resume to run it again and continue.")
    if not_run:
        problems.append(not_run)
    if problems:
        raise RuntimeError(" ".join(problems))  # one message, so neither problem hides the other
    return summary


@contextmanager
def inactive_run(output):
    # The frozen plan also serves as an advisory lock, released on process exit.
    with open_plan(output) as plan:
        try:
            fcntl.flock(plan, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError("This benchmark is already running") from None
        yield


async def run_managed_phase(output, phase, parallel):
    loop = asyncio.get_running_loop()
    loop.add_signal_handler(signal.SIGTERM, asyncio.current_task().cancel)
    try:
        if phase == "controls":
            record_phase(output, "controls", parallel)
            await run_controls(output, parallel)
        else:
            await run_live(output, parallel)
    finally:
        loop.remove_signal_handler(signal.SIGTERM)


def parser():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    phases = parser.add_subparsers(dest="phase", required=True)
    setups = phases.add_parser("setups", help="List what a benchmark settings file would run")
    setups.add_argument("--settings", type=Path, help="Benchmark settings file (default: harbor-benchmark.json)")
    prepare_phase = phases.add_parser("prepare", help="Freeze the tasks, setups and selection; no model calls")
    prepare_phase.add_argument("--output", required=True, type=Path)
    prepare_phase.add_argument("--settings", type=Path, help="Benchmark settings file (default: harbor-benchmark.json)")
    prepare_phase.add_argument("--model", required=True, help="provider/id, for standalone Pi and every Chungus setup")
    prepare_phase.add_argument("--thinking", required=True, help="Thinking level, for standalone Pi and every Chungus setup")
    prepare_phase.add_argument("--allow-host", required=True, action="append", dest="allowed_hosts",
                               help="A host the agents may reach: the model's, and each decision model's (repeat)")
    prepare_phase.add_argument("--key-env", required=True, help="Environment variable holding the model's key")
    prepare_phase.add_argument("--decision-key-env", help="Environment variable holding the decision model's key")
    prepare_phase.add_argument("--version", help="Label for this run (default: the output folder's name)")
    for name in ("controls", "live"):
        phase = phases.add_parser(name)
        phase.add_argument("--output", required=True, type=Path)
        phase.add_argument("--parallel", type=int, help="Trials at once (default: the plan's)")
        if name == "live":
            phase.add_argument("--confirm-live", action="store_true", help="Explicitly approve paid model calls")
    for name in ("resume", "report", "cleanup"):
        phases.add_parser(name).add_argument("--output", required=True, type=Path)
    review_phase = phases.add_parser("review", help="Readiness from data only; no model calls, nothing written")
    review_phase.add_argument("--settings", type=Path, help="Benchmark settings file (default: harbor-benchmark.json)")
    review_phase.add_argument("--model", required=True, help="provider/id, whose training cutoff the settings may give")
    review_phase.add_argument("--output", type=Path, help="A prepared run whose controls to report")
    return parser


def main():
    arguments = parser()
    args = arguments.parse_args()
    try:
        run_phase(arguments, args)
    except (ValueError, RuntimeError) as error:
        arguments.exit(1, f"{error}\n")


def json_reply(work):
    """Print work()'s result as the phase's whole stdout, which the Pi extension parses as one JSON value. Anything
    work() prints, such as a dataset download's progress, goes to stderr."""
    with redirect_stdout(sys.stderr):
        result = work()
    print(json.dumps(result), flush=True)


def run_phase(arguments, args):
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", DeprecationWarning)
        if args.phase == "setups":
            json_reply(lambda: describe_setups(args.settings))
            return
        if args.phase == "review":
            json_reply(lambda: review(args.settings, args.model, None if args.output is None else args.output.resolve()))
            return
        output = args.output.resolve()
        if args.phase == "prepare":
            plan = prepare(output, settings=args.settings, model=args.model, thinking=args.thinking,
                           allowed_hosts=args.allowed_hosts, key_env=args.key_env, decision_key_env=args.decision_key_env,
                           version=args.version)
            tasks, setups, attempts = len(plan["tasks"]), len(plan["setups"]), plan["attempts"]
            controls = sum(len(control_names(task)) for task in plan["tasks"])
            print(json.dumps({"tasks": tasks, "setups": setups, "attempts": attempts, "parallel": plan["parallel"],
                              "trials": tasks * setups * attempts, "controls": controls}), flush=True)
            return
        with inactive_run(output):
            if args.phase == "resume":
                print(json.dumps(resume_plan(output)), flush=True)
            elif args.phase == "report":
                plan = load_plan(output)
                write_report(output, plan, collect(output, plan), read_controls(output, plan))
            elif args.phase == "cleanup":
                cleanup_trial_projects(load_plan(output))
            else:
                parallel = args.parallel if args.parallel is not None else json.loads((output / "plan.json").read_text())["parallel"]
                if parallel < 1:
                    arguments.error("--parallel must be at least 1")
                if args.phase == "live" and not args.confirm_live:
                    arguments.error("live requires --confirm-live")
                asyncio.run(run_managed_phase(output, args.phase, parallel))


if __name__ == "__main__":
    main()
