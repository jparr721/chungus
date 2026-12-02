import base64
import hashlib
import json
import os
import pickle
import select
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
import zlib

import prepare_lcb_smoke as smoke


def case(i):
    return {"input": f"input-{i}", "output": f"output-{i}", "testtype": "stdin"}


COHORT = smoke.load_cohort()


def cohort_ids(cohort=COHORT):
    return [task["id"] for task in cohort["tasks"]]


def fixture_bytes(cohort=COHORT):
    rows = [{"question_id": task, "question_content": "A benign programming question.", "starter_code": "",
             "platform": "atcoder", "public_test_cases": json.dumps([case(0)]),
             "private_test_cases": json.dumps([case(i) for i in range(1, 5)])} for task in cohort_ids(cohort)]
    return ("\n".join(json.dumps(row) for row in rows) + "\n").encode()


def fixture_cohort(**changes):
    """The default cohort, re-pinned to the synthetic shard so no download is attempted."""
    cohort = json.loads(json.dumps(COHORT))
    cohort.update(changes)
    cohort["source"] = {**cohort["source"], "sha256": smoke.sha(fixture_bytes(cohort))}
    return cohort


def write_cohort(directory, cohort):
    path = Path(directory) / "cohort.json"
    path.write_text(json.dumps(cohort))
    return path


def make_module_paths(root, suffix):
    if suffix == ".js":
        prep = root / "dist/research/round2/benchmark/prepare.js"
        oci = root / "dist/src/verification/oci.js"
    else:
        prep = root / "research/round2/benchmark/prepare.ts"
        oci = root / "src/verification/oci.ts"
    for module in (prep, oci):
        module.parent.mkdir(parents=True, exist_ok=True)
        module.write_text("")
    return prep, oci


class PreparationTests(unittest.TestCase):
    def test_private_data_only_encoding(self):
        cases = [case(1), case(2)]
        payload = base64.b64encode(zlib.compress(pickle.dumps(json.dumps(cases)))).decode()
        limit = COHORT["limits"]["maxUnpackedPrivateBytes"]
        self.assertEqual(smoke.decode_private(payload, limit), cases)
        self.assertEqual(smoke.decode_private(json.dumps(cases), limit), cases)
        ordinary_list_pickle = base64.b64encode(zlib.compress(pickle.dumps([1, 2]))).decode()
        with self.assertRaises(ValueError):
            smoke.decode_private(ordinary_list_pickle, limit)

    def test_fixed_sample_and_projection(self):
        with tempfile.TemporaryDirectory() as tmp:
            shard = Path(tmp) / "test.jsonl"
            shard.write_bytes(fixture_bytes())
            result = smoke.load_shard(shard, COHORT, smoke.sha(fixture_bytes()))
            self.assertEqual(len(result), len(COHORT["tasks"]))
            self.assertEqual([r[0]["question_id"] for r in result], cohort_ids())
            for exported, samples, coverage in result:
                self.assertNotIn("private_test_cases", exported)
                self.assertEqual(len(samples), 4)
                self.assertEqual(len({c["input"] for c in samples}), 4)
                self.assertEqual(coverage["official_hidden"], 4)
            with self.assertRaisesRegex(ValueError, "changed during preparation"):
                smoke.load_shard(shard, COHORT, "a" * 64)

    def test_selects_matching_compiled_modules_and_rejects_arbitrary_paths(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp).resolve()
            src = make_module_paths(repo, ".ts")
            self.assertEqual(smoke.select_modules(repo), src)
            compiled = make_module_paths(repo, ".js")
            self.assertEqual(smoke.select_modules(repo), compiled)
            self.assertEqual(smoke.select_modules(repo, *compiled), compiled)
            with self.assertRaises(ValueError):
                smoke.select_modules(repo, src[0], compiled[1])
            with self.assertRaises(ValueError):
                smoke.select_modules(repo, repo / "other.js", compiled[1])

    def test_pinned_cache_validates_digest_before_reusing(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache = Path(tmp).resolve() / "cache"
            payload = fixture_bytes()
            digest = hashlib.sha256(payload).hexdigest()
            def download_fixture(path):
                path.write_bytes(payload)
            cohort = fixture_cohort()
            self.assertEqual(cohort["source"]["sha256"], digest)
            with patch.object(smoke, "download_shard", side_effect=lambda path, _cohort: download_fixture(path)) as download:
                path = smoke.checked_cached_shard(cache, cohort)
                self.assertEqual(path.read_bytes(), payload)
                self.assertEqual(smoke.checked_cached_shard(cache, cohort), path)
                self.assertEqual(download.call_count, 1)
                path.write_bytes(b"modified")
                with self.assertRaisesRegex(ValueError, "SHA256 mismatch"):
                    smoke.checked_cached_shard(cache, cohort)
                self.assertEqual(download.call_count, 1)

    def test_prepares_native_manifest_and_ready_marker_without_model_calls(self):
        repo = Path(__file__).resolve().parents[3]
        if not (repo / "research/round2/benchmark/prepare.ts").is_file():
            self.skipTest("Staged Chungus checkout absent")
        def download_fixture(path, _cohort):
            path.write_bytes(fixture_bytes())
        calls = []
        actual_run = smoke.run
        def run_without_docker(args, **kwargs):
            calls.append(args)
            if str(args[-1]).endswith("preflight.mjs"):
                return
            actual_run(args, **kwargs)
        with tempfile.TemporaryDirectory() as tmp:
            out = (Path(tmp) / "prepared-smoke").resolve()
            cost = COHORT["maxCostUsd"]["default"]
            with patch.object(smoke, "prepare_image", return_value="python@sha256:" + "a" * 64), \
                    patch.object(smoke, "download_shard", side_effect=download_fixture), \
                    patch.object(smoke, "run", side_effect=run_without_docker):
                smoke.prepare(repo, out, cost, repo / "research/round2/benchmark/prepare.ts", repo / "src/verification/oci.ts",
                              cohort_file=write_cohort(tmp, fixture_cohort()))
            manifest = json.loads((out / "prepared/manifest.json").read_text())
            tasks, modes = len(COHORT["tasks"]), 4
            self.assertEqual(len(manifest["tasks"]), tasks)
            self.assertEqual(len(manifest["conditions"]), modes)
            self.assertEqual(manifest["repetitions"], COHORT["repetitions"])
            self.assertEqual(len(calls), 2)
            self.assertIn("preflight.mjs", calls[-1][-1])
            ready = json.loads((out / "ready.json").read_text())
            attempts = tasks * modes * COHORT["repetitions"]
            self.assertEqual(ready["attempts"], attempts)
            self.assertEqual(ready["controlChecks"], 2 * tasks)
            self.assertEqual(ready["nominalMaxCostUsd"], attempts * cost)
            self.assertEqual(ready["manifestSha256"], smoke.sha((out / "prepared/manifest.json").read_bytes()))
            self.assertEqual(ready["privateTestsSha256"], smoke.sha((out / "private-tests.json").read_bytes()))
            self.assertEqual(ready["graderSha256"], smoke.sha((out / "grader.mjs").read_bytes()))
            self.assertIn((repo / "src/verification/oci.ts").as_uri(), (out / "grader.mjs").read_text())
            self.assertIn('process.on("SIGTERM", cancel)', (out / "preflight.mjs").read_text())
            for task in manifest["tasks"]:
                path = f"prepared/{task['taskFile']}"
                public = (out / path).read_bytes()
                self.assertNotIn(b"output-1", public)
                self.assertEqual(ready["taskSha256s"][path], smoke.sha(public))

    def test_ids_pins_and_caps_come_from_the_cohort_data(self):
        repo = Path(__file__).resolve().parents[3]
        if not (repo / "research/round2/benchmark/prepare.ts").is_file():
            self.skipTest("Staged Chungus checkout absent")
        chosen = COHORT["tasks"][:2]
        cohort = fixture_cohort(
            tasks=chosen, repetitions=2, sandboxImage="example/runtime:pinned", graderIdPrefix="lcb-fixture-grader",
            maxCostUsd={"default": 0.25, "limit": 1}, grader={"timeoutMs": 1234, "cpuSeconds": 3, "maxCandidateBytes": 777},
            conditions={"maxRounds": 10, "maxTokens": 5000})
        actual_run = smoke.run
        images = []
        def prepare_image(image):
            images.append(image)
            return "python@sha256:" + "b" * 64
        def run_without_docker(args, **kwargs):
            if not str(args[-1]).endswith("preflight.mjs"):
                actual_run(args, **kwargs)
        with tempfile.TemporaryDirectory() as tmp:
            out = (Path(tmp) / "prepared-cohort").resolve()
            path = write_cohort(tmp, cohort)
            with self.assertRaisesRegex(ValueError, "cost ceiling"):
                smoke.prepare(repo, out, 2, cohort_file=path)
            with patch.object(smoke, "prepare_image", side_effect=prepare_image), \
                    patch.object(smoke, "download_shard", side_effect=lambda target, _cohort: target.write_bytes(fixture_bytes(cohort))), \
                    patch.object(smoke, "run", side_effect=run_without_docker):
                smoke.prepare(repo, out, 0.25, repo / "research/round2/benchmark/prepare.ts", repo / "src/verification/oci.ts",
                              cohort_file=path)
            self.assertEqual(images, ["example/runtime:pinned"])
            config = json.loads((out / "config.json").read_text())
            self.assertEqual(config, {"sandbox": {"image": "python@sha256:" + "b" * 64}, "maxRounds": 10, "maxTokens": 5000,
                                      "maxCostUsd": 0.25})
            spec = json.loads((out / "spec.json").read_text())
            self.assertEqual(spec["selectedIds"], [task["id"] for task in chosen])
            self.assertEqual(spec["repetitions"], 2)
            source = cohort["source"]
            self.assertEqual(spec["datasetRevision"], f"{source['revision']}:{source['shard']}:{source['sha256']}")
            ready = json.loads((out / "ready.json").read_text())
            self.assertEqual((ready["tasks"], ready["repetitions"], ready["attempts"]), (2, 2, 16))
            self.assertEqual(ready["nominalMaxCostUsd"], 16 * 0.25)
            self.assertTrue(ready["graderId"].startswith("lcb-fixture-grader:"))
            grader = (out / "grader.mjs").read_text()
            self.assertIn("timeoutMs: 1234, cpuSeconds: 3", grader)
            self.assertIn("bytes.length > 777", grader)
            for task in chosen:
                self.assertEqual((out / f"reference-{task['id']}.py").read_text(), task["positiveControl"])

    def test_failed_controls_never_create_ready_marker(self):
        repo = Path(__file__).resolve().parents[3]
        if not (repo / "research/round2/benchmark/prepare.ts").is_file():
            self.skipTest("Staged Chungus checkout absent")
        actual_run = smoke.run
        def fail_controls(args, **kwargs):
            if str(args[-1]).endswith("preflight.mjs"):
                raise smoke.PreparationCancelled("Fixture control cancelled")
            actual_run(args, **kwargs)
        with tempfile.TemporaryDirectory() as tmp:
            out = (Path(tmp) / "incomplete").resolve()
            with patch.object(smoke, "prepare_image", return_value="python@sha256:" + "a" * 64), \
                    patch.object(smoke, "download_shard", side_effect=lambda path, _cohort: path.write_bytes(fixture_bytes())), \
                    patch.object(smoke, "run", side_effect=fail_controls):
                with self.assertRaises(smoke.PreparationCancelled):
                    smoke.prepare(repo, out, COHORT["maxCostUsd"]["default"], repo / "research/round2/benchmark/prepare.ts",
                                  repo / "src/verification/oci.ts", cohort_file=write_cohort(tmp, fixture_cohort()))
            self.assertFalse((out / "ready.json").exists())

    def test_cancellation_waits_for_synthetic_child_cleanup(self):
        child = """
import signal, time
def cleanup(signum, frame):
    print('child-cleaned-up', flush=True)
    raise SystemExit(0)
signal.signal(signal.SIGTERM, cleanup)
print('child-ready', flush=True)
while True:
    time.sleep(0.05)
"""
        helper = f"""
import signal, sys
import prepare_lcb_smoke as smoke
signal.signal(signal.SIGTERM, smoke.cancel)
try:
    smoke.run([sys.executable, '-c', {child!r}])
except smoke.PreparationCancelled:
    print('preparation-cancelled', flush=True)
    raise SystemExit(130)
"""
        with subprocess.Popen([sys.executable, "-c", helper], cwd=Path(__file__).parent,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
            try:
                self.assertTrue(select.select([proc.stdout], [], [], 5)[0], "synthetic child did not start")
                self.assertEqual(proc.stdout.readline().strip(), b"child-ready")
                proc.terminate()
                stdout, stderr = proc.communicate(timeout=5)
                self.assertEqual(proc.returncode, 130, stderr)
                self.assertIn(b"child-cleaned-up", stdout)
                self.assertIn(b"preparation-cancelled", stdout)
            finally:
                if proc.poll() is None:
                    proc.terminate()
                    try:
                        proc.wait(timeout=30)
                    except subprocess.TimeoutExpired:
                        proc.kill()

    def test_preparation_children_do_not_inherit_model_auth_variables(self):
        with patch.dict(os.environ, {"UNRELATED_PROVIDER_API_KEY": "synthetic-not-a-credential"}):
            result = smoke.run([sys.executable, "-c", "import os; print('UNRELATED_PROVIDER_API_KEY' in os.environ)"],
                               stdout=subprocess.PIPE, text=True)
            self.assertEqual(result.stdout.strip(), "False")


if __name__ == "__main__":
    unittest.main()
