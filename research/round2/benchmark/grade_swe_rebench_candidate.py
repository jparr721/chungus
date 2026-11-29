"""Grade a previously frozen ordinary-engineering patch using Harbor.

The only accepted task identities are the shipped reviewed control cohort.
No model calls, custom agents, remote task acquisition, or network fallback.
The reference solution is removed from the candidate package.
"""
import asyncio
import hashlib
import json
import re
import shutil
import signal
import sys
import warnings
from pathlib import Path

from inspect_swe_rebench import read_regular, sha, tree_digest, candidate_digest, MAX_CANDIDATE_BYTES, Task
from run_swe_rebench_controls import SCOPE_SHA256, load_scope, materialize_control, validate_source, require_docker


def validate_candidate(path, expected_sha):
    if not re.fullmatch(r"[a-f0-9]{64}", expected_sha):
        raise ValueError("A frozen candidate digest is required")
    if path.is_symlink() or not path.is_file():
        raise ValueError("Use an existing regular frozen candidate artifact")
    if path.stat().st_size > MAX_CANDIDATE_BYTES:
        raise ValueError("Frozen candidate exceeds the task storage allocation")
    size = path.stat().st_size
    digest = hashlib.sha256()
    count = 0
    # This evaluator consumes ordinary source edits, not link, submodule or
    # executable-mode changes. Git's normal path checks remain in effect.
    with path.open("rb") as patch:
        for number, raw in enumerate(patch):
            count += len(raw)
            if count > size:
                raise ValueError("Frozen candidate changed while validating")
            digest.update(raw)
            text = raw.decode("utf-8")
            if "\x00" in text or (number == 0 and not text.startswith("diff --git ")):
                raise ValueError("Expected a nonempty frozen text Git patch")
            for line in text.splitlines():
                if line.startswith(("old mode ", "new mode ", "rename from ", "rename to ",
                                    "copy from ", "copy to ", "GIT binary patch", "Binary files ")):
                    raise ValueError("Unsupported candidate patch entry")
                if line.startswith(("new file mode ", "deleted file mode ")) and not line.endswith("100644"):
                    raise ValueError("Only regular non-executable file additions/deletions are supported")
                if line.startswith("index ") and len(line.split()) == 3 and line.split()[-1] not in ("100644", "100755"):
                    raise ValueError("Nonregular Git entries cannot be changed by the candidate")
    if not count or count != size or digest.hexdigest() != expected_sha:
        raise ValueError("Frozen candidate digest differs from its artifact")
    return path


def candidate_script(base):
    if not re.fullmatch(r"[a-f0-9]{40}", base):
        raise ValueError("Missing exact base commit")
    # The program and task image are fixed; the candidate is data in a file.
    return (
        '#!/bin/sh\nset -eu\n'
        'patch="$(cd "$(dirname "$0")" && pwd)/candidate.patch"\n'
        'root="$(git rev-parse --show-toplevel)"\n'
        'cd "$root"\n'
        'test "$(git rev-parse --verify HEAD)" = "' + base + '"\n'
        'git apply --check --index -- "$patch"\n'
        'git apply --index -- "$patch"\n'
    ).encode("utf-8")


def materialize_candidate(root, destination, task, base, patch, expected_sha):
    package = materialize_control(root, destination, task)
    # Only the solution directory of the newly derived evaluator package is
    # replaced. The original release and the independent verifier are immutable.
    solution = package / "solution"
    shutil.rmtree(solution)
    solution.mkdir(mode=0o700)
    script = candidate_script(base)
    (solution / "solve.sh").write_bytes(script)
    (solution / "solve.sh").chmod(0o755)
    shutil.copyfile(patch, solution / "candidate.patch")
    if candidate_digest(solution / "candidate.patch")[1] != expected_sha:
        raise ValueError("Copied candidate differs from its frozen artifact")
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", DeprecationWarning)
        derived = Task(package)
        checksum = derived.checksum
    if (derived.name != task["harborTaskName"] or checksum == task["offlineTaskChecksum"]
            or derived.config.environment.network_mode.value != "no-network"
            or derived.has_steps or sha(read_regular(package / "task.toml")) != task["offlineConfigSha256"]
            or sha(read_regular(package / "instruction.md")) != task["statementSha256"]
            or tree_digest(package / "tests") != task["verifierSha256"]
            or read_regular(package / "environment/Dockerfile") != read_regular(root / task["id"] / "environment/Dockerfile")):
        raise ValueError("Candidate derivation changed the independent grader")
    return {"taskChecksum": checksum, "taskSha256": tree_digest(package, candidate_package=True), "applyScriptSha256": sha(script)}


async def grade_candidate(root, scope, task_id, candidate, expected_sha, output):
    from harbor.models.trial.config import AgentConfig, EnvironmentConfig, TaskConfig, TrialConfig
    from harbor.trial.trial import Trial

    inventory = validate_source(root, scope)
    task = next((row for row in scope["tasks"] if row["id"] == task_id), None)
    if task is None:
        raise ValueError("Task is not in the frozen ordinary-engineering cohort")
    base = inventory[task_id]["baseCommit"]
    patch = validate_candidate(candidate, expected_sha)
    require_docker()
    if output.exists() or output.is_relative_to(root):
        raise ValueError("Use a new evaluator-private output directory")
    output.mkdir(mode=0o700, parents=True)
    task_dir = output / "package"
    derived = materialize_candidate(root, task_dir, task, base, patch, expected_sha)
    receipt = {
        "schemaVersion": 1, "kind": "frozen-candidate", "dataset": scope["dataset"],
        "revision": scope["revision"], "sourceTreeSha256": scope["sourceTreeSha256"],
        "scopeSha256": SCOPE_SHA256, "taskId": task_id, "baseCommit": base,
        "candidateSha256": expected_sha, "harborTaskName": task["harborTaskName"],
        "offlineTaskChecksum": task["offlineTaskChecksum"], "offlineTaskSha256": task["offlineTaskSha256"],
        "verifierSha256": task["verifierSha256"], "derivedTaskChecksum": derived["taskChecksum"],
        "derivedTaskSha256": derived["taskSha256"], "applyScriptSha256": derived["applyScriptSha256"],
    }
    (output / "candidate-index.json").write_text(json.dumps(receipt, indent=2) + "\n")
    config = TrialConfig(task=TaskConfig(path=task_dir),
        trial_name="candidate", trials_dir=output / "trials",
        agent=AgentConfig(name="oracle"),
        environment=EnvironmentConfig(type="docker", delete=True, force_build=False))
    loop = asyncio.get_running_loop()
    current = asyncio.current_task()
    loop.add_signal_handler(signal.SIGTERM, current.cancel)
    try:
        trial = await Trial.create(config)
        await trial.run()
    finally:
        loop.remove_signal_handler(signal.SIGTERM)
    result = read_regular(output / "trials" / "candidate" / "result.json")
    if tree_digest(task_dir, candidate_package=True) != derived["taskSha256"] or candidate_digest(candidate)[1] != expected_sha:
        raise ValueError("Frozen candidate or grader changed during the trial")
    (output / "result.json").write_bytes(result)
    receipt["resultSha256"] = sha(result)
    temp = output / "candidate-index.tmp"
    temp.write_text(json.dumps(receipt, indent=2) + "\n")
    temp.replace(output / "candidate-index.json")


if __name__ == "__main__":
    if len(sys.argv) != 7:
        raise SystemExit("Usage: grade_swe_rebench_candidate.py RELEASE COHORT TASK FROZEN_PATCH SHA256 NEW_OUTPUT")
    try:
        root = Path(sys.argv[1]).resolve(strict=True)
        scope = load_scope(Path(sys.argv[2]))
        asyncio.run(grade_candidate(root, scope, sys.argv[3], Path(sys.argv[4]), sys.argv[5], Path(sys.argv[6]).resolve()))
    except Exception:
        print("Independent candidate grading did not produce a valid trial receipt; inspect the evaluator-private output", file=sys.stderr)
        raise SystemExit(1)
