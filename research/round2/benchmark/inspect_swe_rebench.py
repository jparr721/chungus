"""Read the pinned SWE-rebench July 2026 Harbor release without executing it.

The inventory includes identities and hashes only. The official task instruction,
solution and private verifier contents remain in the evaluator's local package.
"""
import hashlib
import json
import re
import sys
import tomllib
import warnings
from datetime import datetime, timezone
from importlib.metadata import version
from pathlib import Path

from harbor.models.task.task import Task

DATASET = "ibragim-badertdinov/swe-rebench-07-2026"
REVISION = "2026-07-r4"
README_SHA256 = "29e2bdcb51fcaec955970e4161c23e5829a83213b3c0bc7603120d370e11ae7d"
COUNT = 111
LANGUAGES = {"go": 21, "java": 21, "python": 20, "rust": 25, "typescript": 24}
NETWORK_REQUIRED = {
    "ubugeeei-prod__vize-1508",
    "livekit__agents-5944",
    "mvanhorn__cli-printing-press-2002",
}
MAX_FILE_BYTES = 4 * 1024 * 1024
MAX_TREE_BYTES = 64 * 1024 * 1024
# Published storage allocation for each pinned July 2026 task.
MAX_CANDIDATE_BYTES = 10 * 1024 * 1024 * 1024


def sha(data):
    return hashlib.sha256(data).hexdigest()


def read_regular(path):
    if path.is_symlink() or not path.is_file() or path.stat().st_size > MAX_FILE_BYTES:
        raise ValueError("Invalid benchmark package file")
    return path.read_bytes()


def candidate_digest(path):
    if path.is_symlink() or not path.is_file():
        raise ValueError("Invalid frozen candidate file")
    size = path.stat().st_size
    if size > MAX_CANDIDATE_BYTES:
        raise ValueError("Frozen candidate exceeds the task storage allocation")
    digest = hashlib.sha256()
    count = 0
    with path.open("rb") as file:
        for chunk in iter(lambda: file.read(1024 * 1024), b""):
            count += len(chunk)
            if count > size:
                raise ValueError("Frozen candidate changed while hashing")
            digest.update(chunk)
    if count != size:
        raise ValueError("Frozen candidate changed while hashing")
    return size, digest.hexdigest()


def tree_digest(root, *, candidate_package=False):
    # Stable path+size+content hash; unlike the Harbor checksum this pins every
    # file in the downloaded tree, including the official verifier artifacts.
    if root.is_symlink() or not root.is_dir():
        raise ValueError("Invalid benchmark package directory")
    entries = []
    total = 0
    for path in sorted(root.rglob("*"), key=lambda p: p.relative_to(root).as_posix()):
        if path.is_symlink():
            raise ValueError("Benchmark packages must not contain symlinks")
        if path.is_dir():
            continue
        relative = path.relative_to(root).as_posix()
        if candidate_package and relative == "solution/candidate.patch":
            size, digest = candidate_digest(path)
            entries.append([relative, size, digest])
            continue
        data = read_regular(path)
        total += len(data)
        if total > MAX_TREE_BYTES:
            raise ValueError("Benchmark package exceeds the inventory size limit")
        entries.append([relative, len(data), sha(data)])
    return sha(json.dumps(entries, ensure_ascii=True, separators=(",", ":")).encode("utf-8"))


def publication_date(value):
    # The actual r4 export stores some dates as Unix milliseconds and others
    # as ISO timestamps without a timezone. Use the source's UTC date.
    if type(value) is int and 10**12 <= value < 10**13:
        moment = datetime.fromtimestamp(value / 1000, tz=timezone.utc)
    elif isinstance(value, str):
        moment = datetime.fromisoformat(value.replace("Z", "+00:00"))
        moment = moment.replace(tzinfo=timezone.utc) if moment.tzinfo is None else moment.astimezone(timezone.utc)
    else:
        raise ValueError("Unrecognized source PR publication date")
    day = moment.date().isoformat()
    if not "2026-05-15" <= day <= "2026-07-01":
        raise ValueError("PR date outside the published July cohort")
    return day


def inspect(root):
    # Do not fetch or install anything. The operator supplies the downloaded
    # revision, and the installed Harbor distribution supplies its own checksum.
    if version("harbor") != "0.27.0":
        raise ValueError("Inventory was reviewed against Harbor 0.27.0")
    if root.is_symlink() or not root.is_dir():
        raise ValueError("Use the downloaded official SWE-rebench directory")
    root = root.resolve(strict=True)
    if sha(read_regular(root / "README.md")) != README_SHA256:
        raise ValueError("Downloaded README does not match the reviewed r4 release")
    snapshot_digest = tree_digest(root)
    entries = sorted(path for path in root.iterdir() if path.is_dir())
    if len(entries) != COUNT or any(path.name != "README.md" and not path.is_dir() for path in root.iterdir()):
        raise ValueError("Expected the complete 111-task r4 export")
    tasks = []
    languages = {key: 0 for key in LANGUAGES}
    for path in entries:
        identifier = path.name
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,199}", identifier):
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
        if language not in LANGUAGES:
            raise ValueError("Unknown language in the r4 snapshot")
        languages[language] += 1
        # Only the published, pinned FROM reference is used here, never run.
        dockerfile = read_regular(path / "environment/Dockerfile").decode("utf-8").strip()
        image = re.fullmatch(r"FROM (docker\.io/swerebenchv2/[A-Za-z0-9_.-]+:v0\.3\.[02]@sha256:[a-f0-9]{64})", dockerfile)
        if image is None:
            raise ValueError("Unexpected evaluator image reference")
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", DeprecationWarning)
            official = Task(path)
            checksum = official.checksum
        if official.name != "ibragim-badertdinov/" + identifier or task_config.get("task", {}).get("name") != official.name:
            raise ValueError("Harbor package name differs from inventory")
        tasks.append({
            "id": identifier,
            "repository": repo,
            "issueUrl": f"https://github.com/{repo}/issues/{issue}",
            "solutionUrl": f"https://github.com/{repo}/pull/{pull}",
            "solutionPublished": publication_date(metadata.get("created_at")),
            "baseCommit": base,
            "language": language,
            "difficulty": task_config.get("metadata", {}).get("difficulty"),
            "image": image.group(1),
            "offlineDeclared": identifier not in NETWORK_REQUIRED,
            "harborTaskName": official.name,
            "harborTaskChecksum": checksum,
            "taskSha256": tree_digest(path),
            "statementSha256": sha(read_regular(path / "instruction.md")),
            # What agents receive: Harbor turns CRLF line endings into LF and strips leading canary lines.
            "instructionSha256": sha(official.instruction.encode("utf-8")),
            "verifierSha256": tree_digest(path / "tests"),
        })
    if languages != LANGUAGES or not NETWORK_REQUIRED.issubset({task["id"] for task in tasks}):
        raise ValueError("Downloaded task set differs from the documented release")
    if tree_digest(root) != snapshot_digest:
        raise ValueError("Task package changed during inspection")
    return {
        "schemaVersion": 1, "dataset": DATASET, "revision": REVISION,
        "harborVersion": version("harbor"), "sourceTreeSha256": snapshot_digest,
        "languages": languages, "tasks": tasks,
    }


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: inspect_swe_rebench.py DOWNLOADED_RELEASE")
    print(json.dumps(inspect(Path(sys.argv[1])), ensure_ascii=True, sort_keys=True, separators=(",", ":")))
