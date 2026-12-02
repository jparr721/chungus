"""Validate official SWE-rebench graders with nop/oracle controls only.

This runner has no model, agent import, arbitrary task selection or candidate
execution interface. The downloaded release stays immutable. The cohort file and
the release's inventory file are data; their hashes are recorded, not pinned.
"""
import asyncio
import json
import re
import shutil
import signal
import subprocess
import sys
import warnings
from pathlib import Path

from inspect_swe_rebench import inspect, read_regular, sha, tree_digest, Task

CONTROL_KINDS = (("baseline", "nop"), ("reference", "oracle"))
PREFIX = "CHUNGUS_CONTROL "


def load_scope(path):
    """The reviewed cohort: which release tasks run, with the hashes each must have."""
    scope = json.loads(read_regular(Path(path)))
    tasks = scope.get("tasks") if isinstance(scope, dict) else None
    if (scope.get("schemaVersion") != 1 or scope.get("networkMode") != "no-network" or not isinstance(tasks, list) or not tasks
            or not all(isinstance(scope.get(key), str) for key in ("dataset", "revision", "sourceTreeSha256"))):
        raise ValueError("Expected a cohort with dataset, revision, sourceTreeSha256, networkMode no-network and tasks")
    ids = [row.get("id") if isinstance(row, dict) else None for row in tasks]
    if not all(isinstance(i, str) and i for i in ids) or len(set(ids)) != len(ids):
        raise ValueError("The cohort lists an invalid or repeated task ID")
    return scope


def scope_sha256(path):
    return sha(read_regular(Path(path)))


def validate_source(root, scope, inventory_path=None):
    inventory = inspect(root, inventory_path)
    if any(inventory[key] != scope[key] for key in ("dataset", "revision", "sourceTreeSha256")):
        raise ValueError("Downloaded release does not match the cohort's release")
    by_id = {task["id"]: task for task in inventory["tasks"]}
    for task in scope["tasks"]:
        source = by_id.get(task["id"])
        if source is None:
            raise ValueError(f"Cohort task {task['id']} is not in the release")
        for key in ("taskSha256", "statementSha256", "instructionSha256", "verifierSha256",
                    "harborTaskChecksum", "harborTaskName", "image"):
            if source[key] != task[key]:
                raise ValueError("Control task differs from reviewed package")
        if not source["offlineDeclared"]:
            raise ValueError("Control task must be declared offline-compatible")
    return by_id


def materialize_control(root, destination, task):
    """Create exactly the reviewed no-network derivation, never modify source."""
    identifier = task["id"]
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,199}", identifier):
        raise ValueError("Invalid frozen control task")
    original = root / identifier
    if tree_digest(original) != task["taskSha256"]:
        raise ValueError("Original task changed before control preparation")
    shutil.copytree(original, destination)
    config = destination / "task.toml"
    raw = read_regular(config)
    if raw.count(b'network_mode = "public"') != 1:
        raise ValueError("Unexpected original network policy")
    derived = raw.replace(b'network_mode = "public"', b'network_mode = "no-network"')
    if sha(derived) != task["offlineConfigSha256"]:
        raise ValueError("Offline policy derivation differs from review")
    config.write_bytes(derived)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", DeprecationWarning)
        package = Task(destination)
        checksum = package.checksum
    if (package.name != task["harborTaskName"] or checksum != task["offlineTaskChecksum"]
            or tree_digest(destination) != task["offlineTaskSha256"]
            or package.config.environment.network_mode.value != "no-network"
            or package.has_steps):
        raise ValueError("Derived task differs from reviewed offline package")
    return destination


def progress(done, total, identifier, kind, state):
    print(PREFIX + json.dumps({"done": done, "total": total, "task": identifier,
                               "kind": kind, "state": state}, separators=(",", ":")), flush=True)


def write_index(output, scope, done, complete):
    data = {"schemaVersion": 1, "dataset": scope["dataset"], "revision": scope["revision"],
            "sourceTreeSha256": scope["sourceTreeSha256"], "scopeSha256": scope["sha256"],
            "controlReceipts": done, "complete": complete}
    temp = output / "control-index.tmp"
    temp.write_text(json.dumps(data, indent=2) + "\n")
    temp.replace(output / "control-index.json")


def require_docker():
    try:
        subprocess.run(["docker", "info", "--format", "{{.ServerVersion}}"],
                       check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                       text=True, timeout=15)
    except (subprocess.SubprocessError, FileNotFoundError) as exc:
        raise RuntimeError("Docker is not accessible to the Pi process; no trials started") from exc


async def run_controls(root, output, scope, inventory_path=None):
    # Imports are from the installed Harbor distribution the release inventory names.
    from harbor.models.trial.config import AgentConfig, EnvironmentConfig, TaskConfig, TrialConfig
    from harbor.trial.trial import Trial

    validate_source(root, scope, inventory_path)
    require_docker()
    if output.exists() or output.is_relative_to(root):
        raise ValueError("Controls require a new output directory outside the dataset")
    output.mkdir(mode=0o700, parents=True)
    (output / "packages").mkdir(mode=0o700)
    (output / "trials").mkdir(mode=0o700)
    (output / "controls").mkdir(mode=0o700)
    total = len(scope["tasks"]) * len(CONTROL_KINDS)
    done = 0
    write_index(output, scope, done, False)
    current = asyncio.current_task()
    loop = asyncio.get_running_loop()
    loop.add_signal_handler(signal.SIGTERM, current.cancel)
    try:
        for index, task in enumerate(scope["tasks"], 1):
            task_dir = materialize_control(root, output / "packages" / task["id"], task)
            receipts = output / "controls" / task["id"]
            receipts.mkdir(mode=0o700)
            for kind, agent in CONTROL_KINDS:
                # The only agents are Harbor's built-in no-op and official reference.
                # No model, injected skills, extra allowed hosts or host mounts.
                if tree_digest(task_dir) != task["offlineTaskSha256"]:
                    raise ValueError("Offline task changed before control trial")
                progress(done, total, task["id"], kind, "starting")
                config = TrialConfig(task=TaskConfig(path=task_dir),
                    trial_name=f"control-{index:02d}-{kind}", trials_dir=output / "trials",
                    agent=AgentConfig(name=agent),
                    environment=EnvironmentConfig(type="docker", delete=True, force_build=False))
                try:
                    trial = await Trial.create(config)
                    await trial.run()
                except asyncio.CancelledError:
                    raise
                except Exception:
                    # A failed construction is not a trial receipt. Retain Harbor logs
                    # and stop instead of treating infrastructure as a negative grade.
                    progress(done, total, task["id"], kind, "error")
                    raise
                finally:
                    receipt = output / "trials" / config.trial_name / "result.json"
                    if receipt.is_file():
                        target = receipts / (kind + ".json")
                        target.write_bytes(read_regular(receipt))
                        done += 1
                        write_index(output, scope, done, False)
                if not (receipts / (kind + ".json")).is_file():
                    raise RuntimeError("Harbor did not write an official trial receipt")
                progress(done, total, task["id"], kind, "settled")
        write_index(output, scope, done, True)
    finally:
        loop.remove_signal_handler(signal.SIGTERM)


if __name__ == "__main__":
    if len(sys.argv) not in (4, 5):
        raise SystemExit("Usage: run_swe_rebench_controls.py DOWNLOADED_RELEASE OUTPUT COHORT [RELEASE_INVENTORY]")
    try:
        source = Path(sys.argv[1]).resolve(strict=True)
        output = Path(sys.argv[2]).resolve()
        scope = {**load_scope(Path(sys.argv[3])), "sha256": scope_sha256(Path(sys.argv[3]))}
        asyncio.run(run_controls(source, output, scope, Path(sys.argv[4]) if len(sys.argv) == 5 else None))
    except asyncio.CancelledError:
        raise SystemExit("Harbor control validation cancelled")
    except Exception as exc:
        # Don't expose private verifier output in Pi; Harbor retains its original logs.
        if isinstance(exc, RuntimeError) and str(exc).startswith("Docker is not accessible"):
            print(str(exc), file=sys.stderr)
        else:
            print("Harbor control validation stopped; inspect the retained trial directory", file=sys.stderr)
        raise SystemExit(1)
