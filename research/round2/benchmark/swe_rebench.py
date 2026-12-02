"""SWE-rebench: read a downloaded Harbor release without executing it, check it against the release's inventory
file and the cohort, and write each cohort task's offline Harbor package. The benchmark runner reads SWE-rebench
only through `cohort_ids`, `load`, `package` and `published`.

The inventory file (`releaseInventory` in the benchmark settings) records the facts the release is checked
against: dataset, revision, tree hash, the Harbor version its task checksums were taken with, its languages,
the tasks that need network access, and each task's source publication date. The output includes identities
and hashes only. The official task instruction, solution and private verifier contents stay in the release.
"""
import json
import re
import shutil
import sys
import tomllib
import warnings
from datetime import datetime, timezone
from importlib.metadata import version
from pathlib import Path

from harbor.models.task.task import Task

from release_files import read_regular, sha, tree_digest

TASK_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,199}")


def publication_date(value):
    # Some exports store dates as Unix milliseconds and others as ISO timestamps
    # without a timezone. Use the source's UTC date.
    if type(value) is int and 10**12 <= value < 10**13:
        moment = datetime.fromtimestamp(value / 1000, tz=timezone.utc)
    elif isinstance(value, str):
        moment = datetime.fromisoformat(value.replace("Z", "+00:00"))
        moment = moment.replace(tzinfo=timezone.utc) if moment.tzinfo is None else moment.astimezone(timezone.utc)
    else:
        raise ValueError("Unrecognized source PR publication date")
    return moment.date().isoformat()


def load_inventory(path):
    """The release's inventory file: what the downloaded release must contain."""
    inventory = json.loads(read_regular(Path(path)))
    tasks = inventory.get("tasks") if isinstance(inventory, dict) else None
    if (not isinstance(tasks, list) or not tasks or inventory.get("schemaVersion") != 1
            or not all(isinstance(inventory.get(key), str) and inventory[key]
                       for key in ("dataset", "revision", "sourceTreeSha256", "harborVersion"))
            or not isinstance(inventory.get("networkRequired"), list)
            or not (inventory.get("languages") is None or isinstance(inventory["languages"], dict))):
        raise ValueError("The release inventory needs dataset, revision, sourceTreeSha256, harborVersion, "
                         "networkRequired and tasks")
    ids = [row.get("id") if isinstance(row, dict) else None for row in tasks]
    if not all(isinstance(i, str) and TASK_ID.fullmatch(i) for i in ids) or len(set(ids)) != len(ids):
        raise ValueError("The release inventory lists an invalid or repeated task ID")
    return inventory


def inspect(root, inventory_path=None):
    # Do not fetch or install anything. The operator supplies the downloaded release;
    # the installed Harbor distribution supplies its own checksum.
    if inventory_path is None:
        from benchmark_settings import load_settings
        inventory_path = load_settings()["releaseInventory"]
    inventory = load_inventory(inventory_path)
    if version("harbor") != inventory["harborVersion"]:
        raise ValueError(f"The release inventory was taken with Harbor {inventory['harborVersion']}; "
                         f"Harbor {version('harbor')} is installed")
    if root.is_symlink() or not root.is_dir():
        raise ValueError("Use the downloaded release directory")
    root = root.resolve(strict=True)
    snapshot_digest = tree_digest(root)
    if snapshot_digest != inventory["sourceTreeSha256"]:
        raise ValueError("Downloaded release does not match its inventory")
    entries = sorted(path for path in root.iterdir() if path.is_dir())
    listed = {row["id"]: row for row in inventory["tasks"]}
    if ({path.name for path in entries} != set(listed)
            or any(path.name != "README.md" and not path.is_dir() for path in root.iterdir())):
        raise ValueError("Downloaded task list differs from the release inventory")
    network_required = set(inventory["networkRequired"])
    if not network_required <= set(listed):
        raise ValueError("The inventory names network-required tasks that are not in the release")
    tasks = []
    languages = {}
    for path in entries:
        identifier = path.name
        if not TASK_ID.fullmatch(identifier):
            raise ValueError("Invalid official task directory identity")
        task_config = tomllib.loads(read_regular(path / "task.toml").decode("utf-8"))
        metadata = json.loads(read_regular(path / "tests/config.json"))
        # Only these provenance fields leave the private grader configuration.
        repo, issue, pull = metadata.get("repo"), metadata.get("issue_number"), metadata.get("pull_number")
        if not isinstance(repo, str) or not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo):
            raise ValueError("Invalid repository metadata")
        if type(issue) is not int or issue < 1 or type(pull) is not int or pull < 1:
            raise ValueError("Invalid issue/PR metadata")
        if metadata.get("instance_id") != identifier or repo.replace("/", "__") + "-" + str(pull) != identifier:
            raise ValueError("Official task identity differs from source metadata")
        base = metadata.get("base_commit")
        if not isinstance(base, str) or not re.fullmatch(r"[a-f0-9]{40}", base):
            raise ValueError("Missing official base commit")
        language = metadata.get("language")
        if not isinstance(language, str) or not language:
            raise ValueError("Missing task language")
        languages[language] = languages.get(language, 0) + 1
        published = publication_date(metadata.get("created_at"))
        if published != listed[identifier].get("solutionPublished"):
            raise ValueError(f"{identifier}: source publication date differs from the release inventory")
        # Only the published FROM reference is read here, never run. It must be pinned by digest.
        dockerfile = read_regular(path / "environment/Dockerfile").decode("utf-8").strip()
        image = re.fullmatch(r"FROM (\S+@sha256:[a-f0-9]{64})", dockerfile)
        if image is None:
            raise ValueError("Task environment image is not pinned by digest")
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", DeprecationWarning)
            official = Task(path)
            checksum = official.checksum
        if task_config.get("task", {}).get("name") != official.name:
            raise ValueError("Harbor package name differs from inventory")
        tasks.append({
            "id": identifier,
            "repository": repo,
            "issueUrl": f"https://github.com/{repo}/issues/{issue}",
            "solutionUrl": f"https://github.com/{repo}/pull/{pull}",
            "solutionPublished": published,
            "baseCommit": base,
            "language": language,
            "difficulty": task_config.get("metadata", {}).get("difficulty"),
            "image": image.group(1),
            "offlineDeclared": identifier not in network_required,
            "harborTaskName": official.name,
            "harborTaskChecksum": checksum,
            "taskSha256": tree_digest(path),
            "statementSha256": sha(read_regular(path / "instruction.md")),
            # What agents receive: Harbor turns CRLF line endings into LF and strips leading canary lines.
            "instructionSha256": sha(official.instruction.encode("utf-8")),
            "verifierSha256": tree_digest(path / "tests"),
        })
    if inventory.get("languages") is not None and languages != inventory["languages"]:
        raise ValueError("Downloaded task languages differ from the release inventory")
    if tree_digest(root) != snapshot_digest:
        raise ValueError("Task package changed during inspection")
    return {
        "schemaVersion": 1, "dataset": inventory["dataset"], "revision": inventory["revision"],
        "harborVersion": version("harbor"), "sourceTreeSha256": snapshot_digest,
        "languages": dict(sorted(languages.items())), "tasks": tasks,
    }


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


def derived_package(release, destination, row, setup_hosts):
    """The cohort task with its agent and verifier offline; the environment may reach only the setup hosts."""
    package = materialize_control(release, destination, row)
    config = package / "task.toml"
    raw = read_regular(config)
    for section in (b"[agent]\n", b"[verifier]\n"):
        if raw.count(section) != 1:
            raise ValueError("Unexpected task network configuration")
        raw = raw.replace(section, section + b'network_mode = "no-network"\n')
    hosts = json.dumps(list(setup_hosts)).encode()
    raw = raw.replace(b'network_mode = "no-network"\nbuild_timeout_sec',
                      b'network_mode = "allowlist"\nallowed_hosts = ' + hosts + b"\nbuild_timeout_sec")
    config.write_bytes(raw)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", DeprecationWarning)
        task = Task(package)
        checksum = task.checksum
    if (task.name != row["harborTaskName"] or tree_digest(package / "tests") != row["verifierSha256"]
            or sha(read_regular(package / "instruction.md")) != row["statementSha256"]
            or read_regular(package / "environment/Dockerfile") != read_regular(release / row["id"] / "environment/Dockerfile")
            or task.config.agent.explicit_phase_policy().network_mode.value != "no-network"
            or task.config.verifier.explicit_phase_policy().network_mode.value != "no-network"
            or task.config.environment.network_mode.value != "allowlist"):
        raise ValueError("The derived package changed the task's verification contract")
    if sha(task.instruction.encode()) != row["instructionSha256"]:
        raise ValueError("Harbor's instruction differs from the frozen task instruction")
    return task, checksum


def cohort_rows(scope, selected):
    """The cohort's rows in order, only those `selected` names when it is not None."""
    rows = scope["tasks"]
    if selected is None:
        return rows
    known = {row["id"] for row in rows}
    unknown = [task for task in selected if task not in known]
    if unknown:
        raise ValueError(f"Tasks not in the cohort: {', '.join(unknown)}")
    return [row for row in rows if row["id"] in set(selected)]


def cohort_ids(settings):
    """The cohort's task IDs in order, after the settings' `tasks` filter (unknown IDs are refused)."""
    return [row["id"] for row in cohort_rows(load_scope(settings["cohort"]), settings["tasks"])]


def load(settings, fetch):
    """Check the downloaded release against its inventory and the cohort. The operator downloads the release, so
    `fetch` changes nothing here."""
    release, inventory_path = Path(settings["release"]), Path(settings["releaseInventory"])
    scope = load_scope(settings["cohort"])
    rows = cohort_rows(scope, settings["tasks"])
    tasks = validate_source(release, scope, inventory_path)
    listed = {row["id"]: row for row in load_inventory(inventory_path)["tasks"]}
    return {"dataset": scope["dataset"], "revision": scope["revision"], "rows": rows, "release": release,
            "tasks": tasks, "inventory": listed}


def package(source, row, destination, settings):
    """Write the cohort task's offline Harbor package at `destination`; return its entry in the run plan, to which the
    runner adds taskTreeSha256 and package. The answer is the checkout itself, and every task has a reference fix for
    the oracle control."""
    task, checksum = derived_package(source["release"], destination, row, settings["setupHosts"])
    found = source["tasks"][row["id"]]
    return {"id": row["id"], "baseCommit": found["baseCommit"], "instructionSha256": row["instructionSha256"],
            "agentTimeoutSec": task.config.agent.timeout_sec, "taskName": task.name, "taskChecksum": checksum,
            "reference": True, "answerFile": None}


def published(source):
    """Each cohort task's source publication dates (YYYY-MM-DD): its issue's and its fix's, from the inventory."""
    return {row["id"]: [day for day in (source["inventory"][row["id"]].get(key) for key in ("issuePublished", "solutionPublished"))
                        if day is not None] for row in source["rows"]}


if __name__ == "__main__":
    if len(sys.argv) not in (2, 3):
        raise SystemExit("Usage: swe_rebench.py DOWNLOADED_RELEASE [RELEASE_INVENTORY]")
    print(json.dumps(inspect(Path(sys.argv[1]), sys.argv[2] if len(sys.argv) == 3 else None),
                     ensure_ascii=True, sort_keys=True, separators=(",", ":")))
