"""LiveCodeBench for the Harbor runner: read the pinned dataset shards and write each cohort problem as a Harbor task.
The benchmark runner reads LiveCodeBench only through `cohort_ids`, `load`, `package` and `published`.

A shard is pinned by its repository, revision and file name, and by `{"sha256": ..., "bytes": ...}` as in
`reference/manifest.json`. A downloaded or cached shard is used only when it matches its pin exactly. The hidden
tests are decoded as data and never unpickled.

A task's environment is the folder the paper's agents work in: the problem as task.md, an empty solution.py, the
problem's own Chungus settings (.chungus.json, whose checks are its stdin public samples) and one Git commit. Its
separate verifier image grades solution.py on every official test with the evaluator files pinned in the manifest.
"""
import base64
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import pickletools
import re
import shutil
import subprocess
import urllib.request
from uuid import uuid4
import warnings
import zlib

from harbor.models.task.task import Task

from release_files import read_regular, sha

ROOT = Path(__file__).resolve().parents[3]
# The task folder templates: the environment and verifier Dockerfiles, the verifier's test.sh and grade.py, and the
# oracle's solve.sh.
TEMPLATES = Path(__file__).resolve().parent / "livecodebench"
# The paper's prompt templates, as Chungus is built with them (npm run build).
PROTOCOL = ROOT / "dist/src/gorilla/protocol.json"
# The workspace file that holds an agent's answer.
ANSWER = "solution.py"
TASK_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,199}")
DIGEST = re.compile(r"\S+@sha256:[0-9a-f]{64}")
REQUIREMENT = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*==\S+")
HASH = re.compile(r"sha256:[0-9a-f]{64}")
GITHUB = "https://github.com/"
# The workspace commit's author, committer and date are fixed, so the same problem always has the same base commit.
COMMIT_DATE = "2000-01-01T00:00:00Z"
EVALUATOR_UNPINNED = ("Pin the LiveCodeBench evaluator files in reference/manifest.json (liveCodeBench.evaluator) "
                      "before preparing")


def shard_url(repository, revision, shard):
    return f"{repository}/resolve/{revision}/{shard}"


def download_shard(path, url, pin):
    """Download a shard into the new file `path`. Refuse it, leaving no file, unless it has exactly the pinned bytes."""
    digest = hashlib.sha256()
    count = 0
    print(f"Downloading the pinned LiveCodeBench shard {url} ({pin['bytes']} bytes)...", flush=True)
    output = path.open("xb")
    try:
        with output, urllib.request.urlopen(url, timeout=120) as response:
            while chunk := response.read(1024 * 1024):
                count += len(chunk)
                if count > pin["bytes"]:
                    raise ValueError("Dataset download is larger than its pinned byte count")
                digest.update(chunk)
                output.write(chunk)
        if count != pin["bytes"]:
            raise ValueError("Dataset download is smaller than its pinned byte count")
        if digest.hexdigest() != pin["sha256"]:
            raise ValueError("Official shard SHA256 mismatch; stop before reading dataset")
    except BaseException:
        path.unlink(missing_ok=True)
        raise


def cached_shard(cache, repository, revision, shard, pin, fetch):
    """The cached shard, checked against its pin. With `fetch`, a missing shard is downloaded first."""
    name = Path(shard)
    path = cache / f"{name.stem}-{pin['sha256']}{name.suffix}"
    if path.is_symlink():
        raise ValueError("Refusing a symlink at the pinned dataset cache path")
    if path.exists():
        digest = hashlib.sha256()
        count = 0
        with path.open("rb") as source:
            while chunk := source.read(1024 * 1024):
                count += len(chunk)
                digest.update(chunk)
        if count != pin["bytes"]:
            raise ValueError("Cached official shard does not have its pinned byte count; stop before reading dataset")
        if digest.hexdigest() != pin["sha256"]:
            raise ValueError("Cached official shard SHA256 mismatch; stop before reading dataset")
        print("Using validated pinned LiveCodeBench dataset cache.", flush=True)
        return path
    if not fetch:
        raise ValueError("Download the dataset first: run prepare")
    cache.mkdir(mode=0o700, parents=True, exist_ok=True)
    temporary = cache / f"{path.name}.{uuid4().hex}.partial"
    try:
        download_shard(temporary, shard_url(repository, revision, shard), pin)
        # Only a fully downloaded, pin-checked file is published. All concurrent writers publish the same bytes.
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)
    return path


def decode_private(raw):
    """Accept only JSON or a pickle containing one data literal; never unpickle."""
    if isinstance(raw, list):
        return raw
    if not isinstance(raw, str):
        raise ValueError("Unexpected private test encoding")
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        pass
    compressed = base64.b64decode("".join(raw.split()), validate=True)
    decoder = zlib.decompressobj()
    data = decoder.decompress(compressed)
    if not decoder.eof or decoder.unused_data:
        raise ValueError("Invalid compressed data")
    literals = []
    harmless = {"PROTO", "FRAME", "MEMOIZE", "BINPUT", "LONG_BINPUT", "PUT", "STOP"}
    strings = {"UNICODE", "BINUNICODE", "SHORT_BINUNICODE", "BINUNICODE8", "BINBYTES", "SHORT_BINBYTES", "BINBYTES8", "STRING"}
    last = None
    for op, arg, pos in pickletools.genops(data):
        last = (op.name, pos)
        if op.name in strings:
            literals.append(arg)
        elif op.name not in harmless:
            raise ValueError(f"Dataset contains a non-literal pickle opcode: {op.name}")
    if last != ("STOP", len(data) - 1) or len(literals) != 1 or not isinstance(literals[0], (str, bytes)):
        raise ValueError("Expected exactly one serialized data string")
    return json.loads(literals[0])


def fill(template, values):
    """Replace {name} placeholders in one pass, as Chungus's protocol `fill` does: inserted values are never re-scanned,
    and a placeholder without a value is refused."""
    def value(match):
        if match.group(1) not in values:
            raise ValueError(f"Protocol template has no value for {{{match.group(1)}}}: {template[:60]!r}")
        return values[match.group(1)]
    return re.sub(r"\{(\w+)\}", value, template, flags=re.ASCII)


def built_protocol():
    """The paper's protocol data, as Chungus is built with it."""
    if not PROTOCOL.is_file():
        raise ValueError("Build Chungus first (npm run build)")
    return json.loads(PROTOCOL.read_text())


def problem_prompt(task, protocol=None):
    """The paper's problem prompt (upstream's buildCodePrompt) for a problem given as {questionContent, starterCode}:
    the question, then the starter-code format or the stdin format. Every agent gets it word for word."""
    protocol = built_protocol() if protocol is None else protocol
    user, prompts = protocol["user"], protocol["prompts"]
    question = fill(user["codeQuestion"], {"question": task["questionContent"]})
    if task.get("starterCode"):
        return question + fill(user["codeStarter"], {"format": prompts["formatStarter"], "starter": task["starterCode"]})
    return question + fill(user["codeStdin"], {"format": prompts["formatStdin"]})


def sample_checks(row, timeout_ms):
    """The problem's Chungus checks: one per public sample whose test type is stdin, the paper's rule. Each runs
    solution.py on the sample's input and compares its output, whatever the exit code."""
    samples = [case for case in json.loads(row["public_test_cases"]) if "stdin" in case["testtype"].lower()]
    return [{"id": f"sample-{number}", "argv": ["python3", ANSWER], "stdin": case["input"], "stdout": case["output"],
             "ignoreExitCode": True, "timeoutMs": timeout_ms} for number, case in enumerate(samples, 1)]


def function_name(row):
    """The function a functional (LeetCode) problem's tests call, or None for a stdin problem."""
    return json.loads(row["metadata"]).get("func_name")


def cohort_ids(settings):
    """The cohort file's problem IDs in order (a JSON array, as lcb100_hardest_v6.json), after the settings' `tasks`
    filter (unknown IDs are refused)."""
    ids = json.loads(read_regular(Path(settings["cohort"])))
    if (not isinstance(ids, list) or not ids or not all(isinstance(i, str) and TASK_ID.fullmatch(i) for i in ids)
            or len(set(ids)) != len(ids)):
        raise ValueError("The cohort file must be a nonempty JSON array of distinct problem IDs")
    selected = settings["tasks"]
    if selected is None:
        return ids
    unknown = [task for task in selected if task not in ids]
    if unknown:
        raise ValueError(f"Tasks not in the cohort: {', '.join(unknown)}")
    return [task for task in ids if task in selected]


def _relative(path):
    parts = PurePosixPath(path).parts if isinstance(path, str) else ()
    if not parts or path.startswith("/") or ".." in parts:
        raise ValueError(f"Invalid LiveCodeBench evaluator path {path!r}")
    return path


def cached_evaluator(cache, evaluator, fetch):
    """The evaluator's pinned files as {path in the verifier's evaluator folder: cached file}, cached under
    cache/evaluator/<commit>/ and each checked against its SHA-256. With `fetch`, a missing file is downloaded from the
    evaluator's GitHub repository at its commit."""
    files, timeout = evaluator.get("files"), evaluator.get("timeoutSec")
    if not files or not isinstance(files, dict) or type(timeout) not in (int, float) or timeout <= 0:
        raise ValueError(EVALUATOR_UNPINNED)
    repository, commit = evaluator.get("repository"), evaluator.get("commit")
    if (not isinstance(repository, str) or not repository.startswith(GITHUB)
            or not re.fullmatch(r"[0-9a-f]{40}", str(commit))):
        raise ValueError("The LiveCodeBench evaluator must name its GitHub repository and full commit")
    found = {}
    for destination, pin in sorted(files.items()):
        if _relative(destination) == "requirements.txt" or not isinstance(pin, dict) \
                or not re.fullmatch(r"[0-9a-f]{64}", str(pin.get("sha256"))):
            raise ValueError(f"Invalid LiveCodeBench evaluator pin for {destination}")
        path = cache / "evaluator" / commit / _relative(pin.get("path"))
        if path.is_symlink():
            raise ValueError("Refusing a symlink at a pinned evaluator cache path")
        if path.exists():
            if sha(path.read_bytes()) != pin["sha256"]:
                raise ValueError(f"Cached evaluator file {pin['path']} SHA256 mismatch")
        elif not fetch:
            raise ValueError("Download the evaluator first: run prepare")
        else:
            url = f"https://raw.githubusercontent.com/{repository[len(GITHUB):]}/{commit}/{pin['path']}"
            print(f"Downloading the pinned LiveCodeBench evaluator file {url}...", flush=True)
            with urllib.request.urlopen(url, timeout=120) as response:
                data = response.read()
            if sha(data) != pin["sha256"]:
                raise ValueError(f"Evaluator file {pin['path']} SHA256 mismatch")
            path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            temporary = path.with_name(f"{path.name}.{uuid4().hex}.partial")
            try:
                temporary.write_bytes(data)
                os.replace(temporary, path)
            finally:
                temporary.unlink(missing_ok=True)
        found[destination] = path
    return found


def requirement_lines(requirements):
    """The verifier's pip requirements file: each pinned requirement with its hashes."""
    if not isinstance(requirements, dict) or not all(
            isinstance(name, str) and REQUIREMENT.fullmatch(name) and isinstance(hashes, list) and hashes
            and all(isinstance(value, str) and HASH.fullmatch(value) for value in hashes)
            for name, hashes in requirements.items()):
        raise ValueError("The LiveCodeBench evaluator requirements must map each name==version to its sha256 hashes")
    return "".join(f"{name} {' '.join(f'--hash={value}' for value in hashes)}\n"
                   for name, hashes in sorted(requirements.items()))


def reference_programs(settings):
    """The settings' reference programs by problem ID (none when `references` is null)."""
    if settings["references"] is None:
        return {}
    programs = json.loads(read_regular(Path(settings["references"])))
    if not isinstance(programs, dict) or not all(isinstance(program, str) and program for program in programs.values()):
        raise ValueError("The references file must map problem IDs to reference programs")
    unknown = sorted(set(programs) - set(cohort_ids({**settings, "tasks": None})))
    if unknown:
        raise ValueError(f"References for problems not in the cohort: {', '.join(unknown)}")
    return programs


def load(settings, fetch):
    """The cohort's problems from the pinned dataset, checked; `fetch` allows downloads (prepare only).

    The manifest (`releaseInventory`) pins the dataset (`liveCodeBench.dataset`), LCB-100's expected counts, and the
    evaluator the verifier grades with (`liveCodeBench.evaluator`): its GitHub `repository` and `commit`; `files`, each
    file's path in the verifier's evaluator folder mapped to {"path": its path in the repository, "sha256": ...};
    `requirements`, each pip requirement name==version mapped to its sha256 hashes; and `timeoutSec`, the official
    evaluator's timeout. Each row is the dataset's row plus `id`, its question_id."""
    manifest = json.loads(read_regular(Path(settings["releaseInventory"])))
    lcb = manifest.get("liveCodeBench") if isinstance(manifest, dict) else None
    if not isinstance(lcb, dict):
        raise ValueError("The release inventory must be the manifest with a liveCodeBench section")
    dataset = lcb["dataset"]
    ids = cohort_ids(settings)
    wanted, found = set(ids), {}
    for shard, pin in dataset["shards"].items():
        path = cached_shard(Path(settings["release"]), dataset["repository"], dataset["revision"], shard, pin, fetch)
        with path.open(encoding="utf-8") as lines:
            for line in lines:
                row = json.loads(line)
                if row["question_id"] in wanted:
                    if row["question_id"] in found:
                        raise ValueError(f"The dataset lists {row['question_id']} more than once")
                    found[row["question_id"]] = {**row, "id": row["question_id"]}
    missing = [task for task in ids if task not in found]
    if missing:
        raise ValueError(f"Cohort problems not in the dataset: {', '.join(missing)}")
    rows = [found[task] for task in ids]
    # The expected counts describe the whole LCB-100 cohort, so only that cohort, unfiltered, is checked against them.
    if settings["tasks"] is None and Path(settings["cohort"]).resolve() == (ROOT / lcb["orderedIds"]["path"]).resolve():
        functional = sum(1 for row in rows if function_name(row) is not None)
        counts = {"problems": len(rows), "stdin": len(rows) - functional, "functional": functional}
        if counts != lcb["expected"]:
            raise ValueError(f"The cohort's problems {counts} differ from the manifest's expected counts {lcb['expected']}")
    references = reference_programs(settings)
    evaluator = lcb.get("evaluator") or {}
    files = cached_evaluator(Path(settings["release"]), evaluator, fetch)
    requirements = requirement_lines(evaluator.get("requirements"))
    for name in ("task", "verifier"):
        if not DIGEST.fullmatch(settings["images"][name]):
            raise ValueError(f"Pin images.{name} by digest in the benchmark settings (NAME@sha256:DIGEST)")
    return {"dataset": dataset["repository"], "revision": dataset["revision"], "rows": rows,
            "evaluator": {"files": files, "requirements": requirements, "timeoutSec": evaluator["timeoutSec"]},
            "protocol": built_protocol(), "references": references}


def task_config(row, setup_hosts):
    """task.toml. The agent and the verifier run offline, and the environment may reach only the setup hosts: the
    network policy SWE-rebench tasks run under. The verifier is a separate image and gets the agent's solution.py. A
    JSON string is a TOML basic string for these dataset values."""
    metadata = "".join(f"{key} = {json.dumps(row[key])}\n" for key in ("platform", "difficulty", "contest_date"))
    return (f'schema_version = "1.4"\nartifacts = ["/workspace/{ANSWER}"]\n\n'
            f'[task]\nname = "livecodebench/{row["id"]}"\n\n[metadata]\n{metadata}\n'
            '[agent]\nnetwork_mode = "no-network"\n\n'
            '[verifier]\nnetwork_mode = "no-network"\nenvironment_mode = "separate"\n\n'
            f'[environment]\nnetwork_mode = "allowlist"\nallowed_hosts = {json.dumps(list(setup_hosts))}\n')


def hidden_tests(row, source):
    """The verifier's copy of the problem: its official evaluation sample, built as the evaluator's
    get_evaluation_sample builds it (every public and then private test, and a functional problem's function name),
    and the starter code that decides whether the paper's corrected grader may regrade it."""
    tests = json.loads(row["public_test_cases"]) + decode_private(row["private_test_cases"])
    sample = json.dumps({"inputs": [test["input"] for test in tests], "outputs": [test["output"] for test in tests],
                         "fn_name": function_name(row)})
    return {"questionId": row["id"], "datasetRevision": source["revision"],
            "timeoutSec": source["evaluator"]["timeoutSec"], "starterCode": row["starter_code"],
            "sample": {"input_output": sample}}


def commit_workspace(workspace):
    """Commit the workspace as the task's base commit, with no user or system Git settings, so it is reproducible."""
    environment = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    environment.update(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1", GIT_AUTHOR_DATE=COMMIT_DATE,
                       GIT_COMMITTER_DATE=COMMIT_DATE)
    git = ["git", "-C", str(workspace), "-c", "user.name=livecodebench", "-c", "user.email=livecodebench@invalid"]
    for args in (["-c", "init.defaultBranch=main", "init", "-q", "--template="], ["add", "--all"],
                 ["commit", "-q", "-m", "base"]):
        subprocess.run([*git, *args], env=environment, check=True, capture_output=True)
    return subprocess.run([*git, "rev-parse", "HEAD"], env=environment, check=True, capture_output=True,
                          text=True).stdout.strip()


def template(name, **values):
    return fill((TEMPLATES / name).read_text(), values)


def package(source, row, destination, settings):
    """Write the problem's Harbor task folder at `destination`; return its entry in the run plan, to which the runner
    adds taskTreeSha256 and package. The answer is solution.py, and only a problem with a reference program has an
    oracle solution."""
    instruction = problem_prompt({"questionContent": row["question_content"], "starterCode": row["starter_code"]},
                                 source["protocol"])
    workspace = destination / "environment/workspace"
    workspace.mkdir(parents=True)
    (destination / "task.toml").write_text(task_config(row, settings["setupHosts"]))
    (destination / "instruction.md").write_text(instruction)
    images = settings["images"]
    (destination / "environment/Dockerfile").write_text(template("environment.Dockerfile", image=images["task"]))
    checks = sample_checks(row, settings["sampleCheckTimeoutMs"])
    (workspace / "task.md").write_text(instruction)
    (workspace / ANSWER).write_text("")
    (workspace / ".chungus.json").write_text(
        json.dumps({"repo": {"allowedPaths": [ANSWER], **({"checks": checks} if checks else {})}}, indent=2) + "\n")
    base_commit = commit_workspace(workspace)
    tests = destination / "tests"
    (tests / "evaluator").mkdir(parents=True)
    (tests / "Dockerfile").write_text(template("verifier.Dockerfile", image=images["verifier"]))
    for name in ("test.sh", "grade.py"):
        shutil.copy(TEMPLATES / name, tests / name)
    (tests / "hidden.json").write_text(json.dumps(hidden_tests(row, source)))
    for name, path in source["evaluator"]["files"].items():
        (tests / "evaluator" / name).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(path, tests / "evaluator" / name)
    (tests / "evaluator/requirements.txt").write_text(source["evaluator"]["requirements"])
    reference = source["references"].get(row["id"])
    if reference is not None:
        (destination / "solution").mkdir()
        shutil.copy(TEMPLATES / "solve.sh", destination / "solution/solve.sh")
        (destination / "solution" / ANSWER).write_text(reference)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", DeprecationWarning)
        task = Task(destination)
        checksum = task.checksum
    return {"id": row["id"], "baseCommit": base_commit, "instructionSha256": sha(task.instruction.encode()),
            "agentTimeoutSec": task.config.agent.timeout_sec, "taskName": task.name, "taskChecksum": checksum,
            "reference": reference is not None, "answerFile": ANSWER}


def published(source):
    """Each cohort problem's contest date (YYYY-MM-DD), when it and its solutions became public."""
    return {row["id"]: [row["contest_date"][:10]] for row in source["rows"]}
