"""LiveCodeBench dataset reader and Harbor task builder checks only; no network, container or provider calls."""
import ast
import base64
from contextlib import contextmanager
import hashlib
import importlib.util
import io
import json
import pickle
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
import zlib

from harbor.models.task.task import Task
from harbor.models.task.verifier_mode import resolve_task_verifier_mode, resolve_verifier_environment_definition

import benchmark_settings
import livecodebench

ROOT = Path(__file__).resolve().parents[3]
REPOSITORY = "https://huggingface.co/datasets/livecodebench/code_generation_lite"
REVISION = "0fe84c3912ea0c4d4a78037083943e8f0c4dd505"
SHARD = "test6.jsonl"
GVS5H = json.loads((ROOT / "reference/manifest.json").read_text())["gvs5h"]
# The paper's corrected grader: where each pinned upstream file goes in the verifier's evaluator folder. The repository
# keeps a copy of each under reference/fixtures/patched_grader/.
GRADER = {"patched_grader/rescore.py": "codebase/v2-current/escalation/patched_grader/rescore.py",
          "patched_grader/checkers.py": "codebase/v2-current/escalation/patched_grader/checkers.py"}
UPSTREAM_COPIES = ROOT / "reference/fixtures/patched_grader"
TASK_IMAGE = "python@sha256:" + "1" * 64
VERIFIER_IMAGE = "python@sha256:" + "2" * 64


def packed(cases):
    """Private tests as the dataset stores them: a compressed pickle of one JSON string."""
    return base64.b64encode(zlib.compress(pickle.dumps(json.dumps(cases)))).decode()


STDIN = {"question_id": "abc100_a", "question_title": "Double", "question_content": "Print twice the integer N.",
         "platform": "atcoder", "contest_id": "abc100", "contest_date": "2025-03-01T00:00:00", "starter_code": "",
         "difficulty": "hard", "metadata": "{}",
         "public_test_cases": json.dumps([{"input": "1\n", "output": "2\n", "testtype": "stdin"},
                                          {"input": "5\n", "output": "10\n", "testtype": "stdin"}]),
         "private_test_cases": packed([{"input": "7\n", "output": "private-out-14\n", "testtype": "stdin"},
                                       {"input": "9\n", "output": "private-out-18\n", "testtype": "stdin"}])}
FUNCTIONAL = {"question_id": "3001", "question_title": "Double", "question_content": "Return twice x.",
              "platform": "leetcode", "contest_id": "weekly-contest-400", "contest_date": "2025-04-05T00:00:00",
              "starter_code": "class Solution:\n    def double(self, x: int) -> int:\n        ", "difficulty": "hard",
              "metadata": json.dumps({"func_name": "double"}),
              "public_test_cases": json.dumps([{"input": "3", "output": "6", "testtype": "functional"}]),
              "private_test_cases": packed([{"input": "4", "output": "private-out-8", "testtype": "functional"}])}
PRIVATE_OUTPUTS = ("private-out-14", "private-out-18", "private-out-8")
# A stand-in for the official evaluator: every test passes exactly when the program says OFFICIAL-PASS.
STUB_EVALUATOR = '''import json


def evaluate_generations_by_problem(args):
    generations, sample, debug, timeout = args
    count = len(json.loads(sample["input_output"])["inputs"])
    return [[True] * count if "OFFICIAL-PASS" in generations[0] else [False] * count], [{}]
'''


def case(i):
    return {"input": f"input-{i}", "output": f"output-{i}", "testtype": "stdin"}


def fixture_bytes():
    rows = [{"question_id": task, "question_content": "A benign programming question.", "starter_code": "",
             "platform": "atcoder", "public_test_cases": json.dumps([case(0)]),
             "private_test_cases": json.dumps([case(i) for i in range(1, 5)])} for task in ("abc001_a", "abc002_b")]
    return ("\n".join(json.dumps(row) for row in rows) + "\n").encode()


def pin(payload):
    return {"sha256": hashlib.sha256(payload).hexdigest(), "bytes": len(payload)}


class DatasetTests(unittest.TestCase):
    def test_private_data_only_encoding(self):
        cases = [case(1), case(2)]
        payload = base64.b64encode(zlib.compress(pickle.dumps(json.dumps(cases)))).decode()
        self.assertEqual(livecodebench.decode_private(payload), cases)
        self.assertEqual(livecodebench.decode_private(json.dumps(cases)), cases)
        ordinary_list_pickle = base64.b64encode(zlib.compress(pickle.dumps([1, 2]))).decode()
        with self.assertRaises(ValueError):
            livecodebench.decode_private(ordinary_list_pickle)

    def test_pinned_cache_validates_digest_before_reusing(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache = Path(tmp).resolve() / "cache"
            payload = fixture_bytes()
            def download_fixture(path):
                path.write_bytes(payload)
            with patch.object(livecodebench, "download_shard",
                              side_effect=lambda path, _url, _pin: download_fixture(path)) as download:
                path = livecodebench.cached_shard(cache, REPOSITORY, REVISION, SHARD, pin(payload), fetch=True)
                self.assertEqual(path.read_bytes(), payload)
                self.assertEqual(livecodebench.cached_shard(cache, REPOSITORY, REVISION, SHARD, pin(payload), fetch=True),
                                 path)
                self.assertEqual(download.call_count, 1)
                flipped = bytearray(payload)
                flipped[0] ^= 1
                path.write_bytes(bytes(flipped))
                with self.assertRaisesRegex(ValueError, "SHA256 mismatch"):
                    livecodebench.cached_shard(cache, REPOSITORY, REVISION, SHARD, pin(payload), fetch=True)
                path.write_bytes(payload + b"\n")
                with self.assertRaisesRegex(ValueError, "pinned byte count"):
                    livecodebench.cached_shard(cache, REPOSITORY, REVISION, SHARD, pin(payload), fetch=True)
                self.assertEqual(download.call_count, 1)

    def test_a_download_must_have_the_pinned_byte_count_and_sha256(self):
        payload = fixture_bytes()
        url = livecodebench.shard_url(REPOSITORY, REVISION, SHARD)
        self.assertEqual(url, f"{REPOSITORY}/resolve/{REVISION}/{SHARD}")
        with tempfile.TemporaryDirectory() as tmp, \
                patch("urllib.request.urlopen", side_effect=lambda *_args, **_kwargs: io.BytesIO(payload)) as urlopen:
            accepted = Path(tmp) / "accepted.jsonl"
            livecodebench.download_shard(accepted, url, pin(payload))
            self.assertEqual(accepted.read_bytes(), payload)
            self.assertEqual(urlopen.call_args.args[0], url)
            for name, count in (("one-byte-more", len(payload) - 1), ("one-byte-fewer", len(payload) + 1)):
                refused = Path(tmp) / f"{name}.jsonl"
                with self.subTest(name), self.assertRaisesRegex(ValueError, "pinned byte count"):
                    livecodebench.download_shard(refused, url, {**pin(payload), "bytes": count})
                self.assertFalse(refused.exists())
            other = hashlib.sha256(b"other bytes").hexdigest()
            refused = Path(tmp) / "wrong-sha256.jsonl"
            with self.assertRaisesRegex(ValueError, "SHA256 mismatch"):
                livecodebench.download_shard(refused, url, {**pin(payload), "sha256": other})
            self.assertFalse(refused.exists())
            self.assertEqual(sorted(path.name for path in Path(tmp).iterdir()), ["accepted.jsonl"])

    def test_without_fetch_a_missing_shard_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(livecodebench, "download_shard") as download:
            cache = Path(tmp).resolve() / "cache"
            with self.assertRaisesRegex(ValueError, "Download the dataset first"):
                livecodebench.cached_shard(cache, REPOSITORY, REVISION, SHARD, pin(fixture_bytes()), fetch=False)
            download.assert_not_called()


def problems(root, rows=(STDIN, FUNCTIONAL), **settings):
    """A downloaded release (one cached shard holding `rows`, and the paper's grader files), a manifest pinning both,
    a cohort of the rows' IDs, and LiveCodeBench settings naming every value, with `settings` overriding them. The
    kind's shipped defaults file is absent, as it is until the LiveCodeBench data files arrive."""
    shard = ("\n".join(json.dumps(row) for row in rows) + "\n").encode()
    release = root / "release"
    release.mkdir()
    (release / f"test6-{pin(shard)['sha256']}.jsonl").write_bytes(shard)
    files = {}
    for destination, path in GRADER.items():
        cached = release / "evaluator" / GVS5H["commit"] / path
        cached.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(UPSTREAM_COPIES / Path(path).name, cached)
        files[destination] = {"path": path, "sha256": GVS5H["sha256"][path]}
    manifest = {"liveCodeBench": {
        "orderedIds": {"path": "cohort.json"},
        "dataset": {"repository": REPOSITORY, "revision": REVISION, "shards": {SHARD: pin(shard)}},
        "expected": {"problems": 2, "stdin": 1, "functional": 1},
        "evaluator": {"repository": GVS5H["repository"], "commit": GVS5H["commit"], "files": files,
                      "requirements": {"numpy==2.2.6": ["sha256:" + "3" * 64]}, "timeoutSec": 6}}}
    (root / "manifest.json").write_text(json.dumps(manifest))
    (root / "cohort.json").write_text(json.dumps([row["question_id"] for row in rows]))
    values = {"benchmark": "livecodebench", "release": "release", "releaseInventory": "manifest.json",
              "cohort": "cohort.json", "runs": "runs", "tasks": None, "attempts": 1, "parallel": 1, "taskTimeLimits": False,
              "setupHosts": ["registry.npmjs.org"], "prices": {}, "cutoffs": {},
              "images": {"task": TASK_IMAGE, "verifier": VERIFIER_IMAGE}, "references": None, "sampleCheckTimeoutMs": 10000,
              "setups": [{"id": "pi", "agent": "pi"}], **settings}
    (root / "bench.json").write_text(json.dumps(values))
    with patch.dict(benchmark_settings.DEFAULTS, {"livecodebench": root / "not-shipped-yet.json"}):
        return benchmark_settings.load_settings(root / "bench.json")


def edit_manifest(settings, change):
    path = Path(settings["releaseInventory"])
    manifest = json.loads(path.read_text())
    change(manifest["liveCodeBench"])
    path.write_text(json.dumps(manifest))


def build(settings, destination, task_id):
    found = livecodebench.load(settings, fetch=False)
    row = next(row for row in found["rows"] if row["id"] == task_id)
    return livecodebench.package(found, row, destination, settings)


def workspace_head(package):
    return subprocess.run(["git", "-C", str(package / "environment/workspace"), "rev-parse", "HEAD"], check=True,
                          capture_output=True, text=True).stdout.strip()


@contextmanager
def grader(package, stub):
    """The packaged task's grade.py, imported as the verifier runs it: the evaluator folder on the path, with `stub`
    standing in for the official LiveCodeBench evaluator. The path and modules are restored afterwards."""
    evaluation = stub / "lcb_runner/evaluation"
    evaluation.mkdir(parents=True)
    for folder in (stub / "lcb_runner", evaluation):
        (folder / "__init__.py").write_text("")
    (evaluation / "compute_code_generation_metrics.py").write_text(STUB_EVALUATOR)
    path, modules = list(sys.path), set(sys.modules)
    sys.path[:0] = [str(package / "tests/evaluator"), str(stub)]
    try:
        spec = importlib.util.spec_from_file_location("lcb_task_grade", package / "tests/grade.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        yield module
    finally:
        sys.path[:] = path
        for name in set(sys.modules) - modules:
            del sys.modules[name]


class TaskTests(unittest.TestCase):
    def test_problem_prompt_is_the_paper_s(self):
        # Reads the templates from the built protocol.json: run `npm run build` first.
        oracle = json.loads((ROOT / "reference/fixtures/upstream-oracle.json").read_text())
        single = [case for case in oracle["cases"] if case["mode"] == "single"]
        self.assertEqual({bool(case["task"]["starterCode"]) for case in single}, {True, False}, "both prompt forms")
        for case in single:
            with self.subTest(case=case["id"]):
                messages = case["expected"]["requests"][0]["messages"]
                self.assertEqual(livecodebench.problem_prompt(case["task"]),
                                 next(message["content"] for message in messages if message["role"] == "user"))
        self.assertEqual(livecodebench.fill("{a}{b}", {"a": "{b}", "b": "x"}), "{b}x", "one pass")
        with self.assertRaisesRegex(ValueError, "no value for {b}"):
            livecodebench.fill("{a}{b}", {"a": "x"})

    def test_a_task_folder_is_a_valid_harbor_task(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            settings = problems(root)
            entry = build(settings, root / "first", "abc100_a")
            task = Task(root / "first")
            self.assertEqual(resolve_task_verifier_mode(task.config).value, "separate")
            self.assertTrue(resolve_verifier_environment_definition(task.config, task.paths).bundled_tests)
            self.assertEqual(task.config.artifacts, ["/workspace/solution.py"])
            self.assertEqual(task.config.agent.explicit_phase_policy().network_mode.value, "no-network")
            self.assertEqual(task.config.verifier.explicit_phase_policy().network_mode.value, "no-network")
            self.assertEqual((task.config.environment.network_mode.value, task.config.environment.allowed_hosts),
                             ("allowlist", ["registry.npmjs.org"]))
            self.assertEqual(task.config.metadata, {"platform": "atcoder", "difficulty": "hard",
                                                    "contest_date": "2025-03-01T00:00:00"})
            self.assertEqual((root / "first/instruction.md").read_text(),
                             (root / "first/environment/workspace/task.md").read_text())
            self.assertEqual((root / "first/environment/workspace/solution.py").read_text(), "")
            self.assertEqual(workspace_head(root / "first"), entry["baseCommit"])
            self.assertEqual(build(settings, root / "second", "abc100_a")["baseCommit"], entry["baseCommit"],
                             "the workspace commit is reproducible")
            self.assertEqual(entry, {"id": "abc100_a", "baseCommit": entry["baseCommit"],
                                     "instructionSha256": hashlib.sha256(task.instruction.encode()).hexdigest(),
                                     "agentTimeoutSec": task.config.agent.timeout_sec, "taskName": "livecodebench/abc100_a",
                                     "taskChecksum": entry["taskChecksum"], "reference": False, "answerFile": "solution.py"})
            self.assertEqual(task.name, entry["taskName"])
            self.assertRegex(entry["taskChecksum"], r"^[0-9a-f]{64}$")
            self.assertEqual(livecodebench.published(livecodebench.load(settings, fetch=False)),
                             {"abc100_a": ["2025-03-01"], "3001": ["2025-04-05"]})

    def test_checks_come_from_stdin_samples_only(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            settings = problems(root, sampleCheckTimeoutMs=2500)
            entries = [build(settings, root / task, task) for task in ("abc100_a", "3001")]
            stdin = json.loads((root / "abc100_a/environment/workspace/.chungus.json").read_text())
            functional = json.loads((root / "3001/environment/workspace/.chungus.json").read_text())
            dockerfile = (root / "abc100_a/environment/Dockerfile").read_text()
        self.assertEqual(stdin, {"repo": {"allowedPaths": ["solution.py"], "checks": [
            {"id": "sample-1", "argv": ["python3", "solution.py"], "stdin": "1\n", "stdout": "2\n", "ignoreExitCode": True,
             "timeoutMs": 2500},
            {"id": "sample-2", "argv": ["python3", "solution.py"], "stdin": "5\n", "stdout": "10\n", "ignoreExitCode": True,
             "timeoutMs": 2500}]}})
        self.assertEqual(functional, {"repo": {"allowedPaths": ["solution.py"]}})
        self.assertEqual(dockerfile.splitlines(), [f"FROM {TASK_IMAGE}", "COPY workspace /workspace", "WORKDIR /workspace"])
        self.assertEqual([entry["answerFile"] for entry in entries], ["solution.py", "solution.py"])

    def test_hidden_tests_are_every_official_test_and_stay_out_of_the_workspace(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            settings = problems(root)
            for task in ("abc100_a", "3001"):
                build(settings, root / task, task)
            hidden = {task: json.loads((root / task / "tests/hidden.json").read_text()) for task in ("abc100_a", "3001")}
            environment = [path.read_bytes() for task in ("abc100_a", "3001")
                           for path in (root / task / "environment").rglob("*") if path.is_file()]
            verifier = (root / "abc100_a/tests/Dockerfile").read_text()
            evaluator = sorted(path.relative_to(root / "abc100_a/tests/evaluator").as_posix()
                               for path in (root / "abc100_a/tests/evaluator").rglob("*") if path.is_file())
            requirements = (root / "abc100_a/tests/evaluator/requirements.txt").read_text()
        self.assertEqual(hidden["abc100_a"], {
            "questionId": "abc100_a", "datasetRevision": REVISION, "timeoutSec": 6, "starterCode": "",
            "sample": {"input_output": json.dumps({"inputs": ["1\n", "5\n", "7\n", "9\n"],
                                                   "outputs": ["2\n", "10\n", "private-out-14\n", "private-out-18\n"],
                                                   "fn_name": None})}})
        self.assertEqual(json.loads(hidden["3001"]["sample"]["input_output"]),
                         {"inputs": ["3", "4"], "outputs": ["6", "private-out-8"], "fn_name": "double"})
        self.assertEqual(hidden["3001"]["starterCode"], FUNCTIONAL["starter_code"])
        for data in environment:
            for output in PRIVATE_OUTPUTS:
                self.assertNotIn(output.encode(), data)
        self.assertEqual(verifier.splitlines(), [
            f"FROM {VERIFIER_IMAGE}", "COPY evaluator/ /grader/",
            "RUN pip install --no-deps --require-hashes -r /grader/requirements.txt",
            "COPY hidden.json grade.py test.sh /tests/"])
        self.assertEqual(evaluator, ["patched_grader/checkers.py", "patched_grader/rescore.py", "requirements.txt"])
        self.assertEqual(requirements, f"numpy==2.2.6 --hash=sha256:{'3' * 64}\n")

    def test_load_refuses_a_shard_that_does_not_match_its_pin_and_never_downloads_without_fetch(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            settings = problems(root)
            shard = next((root / "release").glob("test6-*.jsonl"))
            data = shard.read_bytes()
            shard.write_bytes(data.replace(b"abc100_a", b"abc100_b"))
            with self.assertRaisesRegex(ValueError, "SHA256 mismatch"):
                livecodebench.load(settings, fetch=False)
            shard.unlink()
            with patch.object(livecodebench, "download_shard") as download:
                with self.assertRaisesRegex(ValueError, "Download the dataset first"):
                    livecodebench.load(settings, fetch=False)
                download.assert_not_called()
            shard.write_bytes(data)
            # The evaluator files: refused until the manifest pins them, never fetched without fetch, checked by SHA-256.
            rescore = root / "release/evaluator" / GVS5H["commit"] / GRADER["patched_grader/rescore.py"]
            rescore.unlink()
            with patch("urllib.request.urlopen") as urlopen:
                with self.assertRaisesRegex(ValueError, "Download the evaluator first"):
                    livecodebench.load(settings, fetch=False)
                urlopen.assert_not_called()
            upstream = (UPSTREAM_COPIES / "rescore.py").read_bytes()
            for served, message in ((upstream + b"\n", "SHA256 mismatch"), (upstream, None)):
                with self.subTest(message=message), \
                        patch("urllib.request.urlopen", side_effect=lambda *_a, **_k: io.BytesIO(served)) as urlopen:
                    if message:
                        with self.assertRaisesRegex(ValueError, message):
                            livecodebench.load(settings, fetch=True)
                        self.assertFalse(rescore.exists())
                    else:
                        livecodebench.load(settings, fetch=True)
                        self.assertEqual(rescore.read_bytes(), upstream)
                    self.assertEqual(urlopen.call_args.args[0], "https://raw.githubusercontent.com/slee-persis/GVS5H/"
                                     f"{GVS5H['commit']}/{GRADER['patched_grader/rescore.py']}")
            shipped = json.loads((ROOT / "reference/manifest.json").read_text())["liveCodeBench"]["evaluator"]
            self.assertEqual((shipped["repository"], shipped["commit"]), (GVS5H["repository"], GVS5H["commit"]),
                             "the evaluator comes from the pinned GVS5H source")
            for change in (lambda lcb: lcb["evaluator"].update(files={}), lambda lcb: lcb["evaluator"].update(timeoutSec=None)):
                edit_manifest(settings, change)
                with self.assertRaisesRegex(ValueError, r"^Pin the LiveCodeBench evaluator files in reference/manifest.json "
                                                        r"\(liveCodeBench.evaluator\) before preparing$"):
                    livecodebench.load(settings, fetch=True)

    def test_lcb100_counts_are_checked_against_the_manifest(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            settings = problems(root)
            with patch.object(livecodebench, "ROOT", root):
                self.assertEqual(len(livecodebench.load(settings, fetch=False)["rows"]), 2)
                edit_manifest(settings, lambda lcb: lcb["expected"].update(stdin=2, functional=0))
                with self.assertRaisesRegex(ValueError, "expected counts"):
                    livecodebench.load(settings, fetch=False)
                filtered = {**settings, "tasks": ["abc100_a"]}
                self.assertEqual([row["id"] for row in livecodebench.load(filtered, fetch=False)["rows"]], ["abc100_a"],
                                 "a task filter is not the LCB-100 cohort")
                (root / "other.json").write_text((root / "cohort.json").read_text())
                other = {**settings, "cohort": str(root / "other.json")}
                self.assertEqual(len(livecodebench.load(other, fetch=False)["rows"]), 2, "another cohort file is not LCB-100")
            self.assertEqual(livecodebench.cohort_ids(filtered), ["abc100_a"])
            with self.assertRaisesRegex(ValueError, "abc999_z"):
                livecodebench.cohort_ids({**settings, "tasks": ["abc999_z"]})
            (root / "cohort.json").write_text(json.dumps(["abc100_a", "abc100_a"]))
            with self.assertRaisesRegex(ValueError, "cohort"):
                livecodebench.cohort_ids(settings)
            (root / "cohort.json").write_text(json.dumps(["abc100_a", "abc999_z"]))
            with self.assertRaisesRegex(ValueError, "abc999_z"):
                livecodebench.load(settings, fetch=False)

    def test_images_must_be_pinned_by_digest(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            settings = problems(root, images={"task": "python:3.12-bookworm", "verifier": VERIFIER_IMAGE})
            self.assertEqual(settings["images"]["task"], "python:3.12-bookworm", "the settings accept a tag")
            with self.assertRaisesRegex(ValueError, "images.task.*digest"):
                livecodebench.load(settings, fetch=True)
            with self.assertRaisesRegex(ValueError, "images.verifier.*digest"):
                livecodebench.load({**settings, "images": {"task": TASK_IMAGE, "verifier": "python:3.12-slim"}}, fetch=True)
        for value, message in (({"images": {"task": TASK_IMAGE}}, "images"), ({"sampleCheckTimeoutMs": 0}, "sampleCheckTimeoutMs"),
                               ({"references": 3}, "references")):
            with self.subTest(value=value), tempfile.TemporaryDirectory() as directory, \
                    self.assertRaisesRegex(ValueError, message):
                problems(Path(directory).resolve(), **value)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            problems(root)
            (root / "bench.json").write_text(json.dumps({"benchmark": "livecodebench", "attempts": 1}))
            with patch.dict(benchmark_settings.DEFAULTS, {"livecodebench": root / "not-shipped-yet.json"}), \
                    self.assertRaisesRegex(ValueError, "omit"):
                benchmark_settings.load_settings(root / "bench.json")

    def test_a_reference_program_becomes_the_oracle_solution(self):
        program = "print(2 * int(input()))\n"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            (root / "refs").mkdir()
            (root / "refs/references.json").write_text(json.dumps({"abc100_a": program}))
            settings = problems(root, references="refs/references.json")
            self.assertEqual(settings["references"], str(root / "refs/references.json"), "resolved beside the settings")
            with_reference = build(settings, root / "with", "abc100_a")
            without_reference = build(settings, root / "without", "3001")
            solve = (root / "with/solution/solve.sh").read_text()
            solution = (root / "with/solution/solution.py").read_text()
            self.assertFalse((root / "without/solution").exists())
            (root / "plain").mkdir()
            plain = build(problems(root / "plain"), root / "plain/task", "abc100_a")
            (root / "refs/references.json").write_text(json.dumps({"abc999_z": program}))
            with self.assertRaisesRegex(ValueError, "abc999_z"):
                livecodebench.load(settings, fetch=False)
        self.assertEqual((with_reference["reference"], without_reference["reference"], plain["reference"]), (True, False, False))
        self.assertEqual(solve, "#!/bin/bash\nset -euo pipefail\ncp /solution/solution.py /workspace/solution.py\n")
        self.assertEqual(solution, program)

    def test_grade_calls_the_paper_s_corrected_grader_the_way_rescore_py_does(self):
        # The repository's copies are the pinned upstream files.
        for path in GRADER.values():
            self.assertEqual(hashlib.sha256((UPSTREAM_COPIES / Path(path).name).read_bytes()).hexdigest(), GVS5H["sha256"][path])
        rescore = ast.parse((UPSTREAM_COPIES / "rescore.py").read_text())
        defined = {node.name: node for node in rescore.body if isinstance(node, ast.FunctionDef)}
        assigned = {target.id for node in rescore.body if isinstance(node, ast.Assign) for target in node.targets
                    if isinstance(target, ast.Name)}
        imports = [ast.unparse(node) for node in rescore.body if isinstance(node, ast.ImportFrom)]
        # rescore.py judges with checkers.py, which sits beside it, and regrades with regrade(qid, code, tests).
        self.assertEqual(imports, ["from concurrent.futures import ProcessPoolExecutor", "from checkers import check, CHECKERS"])
        self.assertEqual([arg.arg for arg in defined["regrade"].args.args], ["qid", "code", "tests"])
        self.assertIn("MISJUDGED", assigned)
        grade_source = (livecodebench.TEMPLATES / "grade.py").read_text()
        grade_imports = [ast.unparse(node) for node in ast.parse(grade_source).body if isinstance(node, ast.ImportFrom)]
        self.assertIn("from patched_grader.rescore import MISJUDGED, regrade", grade_imports,
                      "grade.py takes the paper's regrade and its misjudged problems from the pinned rescore.py")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            settings = problems(root)
            build(settings, root / "stdin", "abc100_a")
            build(settings, root / "functional", "3001")
            stdin = json.loads((root / "stdin/tests/hidden.json").read_text())
            functional = json.loads((root / "functional/tests/hidden.json").read_text())
            tests = [("1\n", "2\n"), ("5\n", "10\n"), ("7\n", "private-out-14\n"), ("9\n", "private-out-18\n")]
            with grader(root / "stdin", root / "stub") as grade:
                with patch.object(grade, "regrade", return_value=(True, "ok")) as regrade:
                    self.assertTrue(grade.passes(stdin, "print('OFFICIAL-PASS')"))
                    regrade.assert_not_called()
                    # A stdin program the official evaluator failed is regraded exactly when rescore.py would.
                    buffered = "import sys\nsys.stdout.buffer.write(b'2')"
                    self.assertTrue(grade.passes(stdin, buffered))
                    self.assertEqual(regrade.call_args.args, ("abc100_a", buffered, tests))
                    self.assertTrue(grade.passes({**stdin, "questionId": "abc396_e"}, "print(2)"))
                    self.assertEqual(regrade.call_args.args, ("abc396_e", "print(2)", tests))
                    regrade.reset_mock()
                    self.assertFalse(grade.passes(stdin, "print(2)"), "not misjudged, no buffered I/O")
                    self.assertFalse(grade.passes({**functional, "questionId": "abc396_e"}, buffered), "starter code")
                    regrade.assert_not_called()
                with patch.object(grade, "regrade", return_value=(False, "wrong_answer")):
                    self.assertFalse(grade.passes(stdin, buffered))
            self.assertTrue((root / "stdin/tests/test.sh").read_text().endswith("PYTHONPATH=/grader python3 -B /tests/grade.py\n"))


if __name__ == "__main__":
    unittest.main()
