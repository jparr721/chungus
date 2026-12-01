"""Export the non-cohort tasks from the pinned Harbor download to a private file."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

BENCHMARK = Path(__file__).resolve().parents[1] / "round2/benchmark"
sys.path.insert(0, str(BENCHMARK))
from inspect_swe_rebench import Task, read_regular
from run_swe_rebench_controls import load_scope, validate_source


def gold_paths(patch, cwd):
    files = set()
    # Git already handles C-quoted names, spaces, binary diffs and special
    # headers. In reverse it reports the old path of a rename or copy.
    for direction in ([], ["--reverse"]):
        result = subprocess.run(
            ["git", "apply", "--numstat", "-z", *direction], input=patch.encode("utf-8"),
            cwd=cwd, env={"PATH": os.environ["PATH"], "LC_ALL": "C", "GIT_CONFIG_NOSYSTEM": "1",
                          "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CEILING_DIRECTORIES": str(cwd.parent)},
            capture_output=True, check=True,
        )
        for row in result.stdout.split(b"\0"):
            if row:
                path = row.split(b"\t", 2)[2].decode("utf-8")
                if path != "/dev/null":
                    files.add(path)
    if not files:
        raise ValueError("Reference diff did not identify any files")
    return sorted(files)


def export_devset(release, output, scope, inventory):
    excluded = {row["id"] for row in scope["tasks"]}
    tasks = []
    with tempfile.TemporaryDirectory(prefix="chungus-devset-") as scratch:
        for identifier in sorted(inventory.keys() - excluded):
            source = inventory[identifier]
            directory = release / identifier
            metadata = json.loads(read_regular(directory / "tests/config.json"))
            if (metadata["instance_id"], metadata["repo"], metadata["base_commit"]) != (
                identifier, source["repository"], source["baseCommit"]
            ):
                raise ValueError(f"Development task identity changed: {identifier}")
            try:
                gold = gold_paths(metadata["patch"], Path(scratch))
            except (subprocess.CalledProcessError, ValueError) as error:
                raise ValueError(f"Could not identify reference files for {identifier}") from error
            tasks.append({"id": identifier, "repository": source["repository"], "baseCommit": source["baseCommit"],
                          "statement": Task(directory).instruction, "goldFiles": gold})
    artifact = {"schemaVersion": 1, "dataset": scope["dataset"], "revision": scope["revision"],
                "sourceTreeSha256": scope["sourceTreeSha256"], "tasks": tasks}
    output.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=output.parent, delete=False) as file:
        pending = Path(file.name)
        try:
            json.dump(artifact, file, indent=2, ensure_ascii=False)
            file.write("\n")
            file.flush()
            os.fsync(file.fileno())
            file.close()
            pending.replace(output)
        finally:
            pending.unlink(missing_ok=True)
    return tasks


def main():
    default = Path.home() / ".cache/chungus"
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--release", type=Path, default=default / "benchmarks/swe-rebench-07-2026")
    parser.add_argument("--output", type=Path, default=default / "system-control/devset.json")
    args = parser.parse_args()
    if args.output.resolve().is_relative_to(args.release.resolve()):
        parser.error("The development export must be outside the downloaded release")
    scope = load_scope(BENCHMARK / "swe-rebench-control-cohort.json")
    tasks = export_devset(args.release, args.output, scope, validate_source(args.release, scope))
    print(f"{len(tasks)} tasks, {len({task['repository'] for task in tasks})} repositories: {args.output}")


if __name__ == "__main__":
    main()
