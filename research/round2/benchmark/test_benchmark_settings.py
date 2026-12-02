"""Benchmark settings and setups come from data files; no trial, container or provider calls."""
import json
from pathlib import Path
import re
import tempfile
import unittest
from unittest import mock

from benchmark_settings import DEFAULTS, load_settings, resolve_setups
from harbor_benchmark import BENCHMARK, describe_setups

RESEARCH = {"research": {"decision": {"mode": "native-classifier", "model": {"provider": "acme", "id": "ranker"}}}}


def write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value))
    return path


class DefaultsTest(unittest.TestCase):
    def test_defaults_are_the_shipped_data_file(self):
        settings = load_settings()
        self.assertEqual(settings["file"], str(DEFAULTS["swe-rebench"]))
        self.assertEqual((settings["attempts"], settings["parallel"], settings["taskTimeLimits"]), (3, 12, False))
        self.assertIsNone(settings["tasks"])
        self.assertEqual(settings["prices"], {})
        here = DEFAULTS["swe-rebench"].parent
        self.assertEqual(settings["cohort"], str(here / "swe-rebench-control-cohort.json"))
        self.assertEqual(settings["releaseInventory"], str(here / "swe-rebench-2026-07-r4-provenance.json"))
        self.assertEqual(settings["release"], str(Path.home() / ".cache/chungus/benchmarks/swe-rebench-07-2026"))
        self.assertEqual(settings["runs"], str(Path.home() / ".cache/chungus/benchmarks/swe-rebench-runs"))
        self.assertEqual(settings["cutoffs"], {})
        self.assertNotIn("review", settings, "the readiness review has no folder setting")
        self.assertEqual(settings["setups"], [
            {"id": "pi", "agent": "pi"}, {"mode": "pi-standard"}, {"mode": "chungus-gorilla"}, {"mode": "pi-task-driven"},
            {"mode": "pi-single-budgeted"}, {"settingsFolder": str(here / "settings"), "modes": ["pi-task-driven"]}])

    def test_the_kind_picks_its_defaults_and_its_own_keys(self):
        settings = load_settings()
        self.assertEqual(settings["benchmark"], "swe-rebench")
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "s.json"
            for kind in ("no-such-benchmark", ["swe-rebench"]):
                write(path, {"benchmark": kind})
                with self.subTest(kind=kind), self.assertRaisesRegex(ValueError, "benchmark must be one of swe-rebench"):
                    load_settings(path)
            write(path, {"benchmark": "swe-rebench", "attempts": 1})
            self.assertEqual((load_settings(path)["benchmark"], load_settings(path)["defaults"]),
                             ("swe-rebench", str(DEFAULTS["swe-rebench"])))

    def test_the_shipped_livecodebench_settings_run_standalone_pi_and_the_paper_s_two_arms_on_lcb100(self):
        described = describe_setups(BENCHMARK / "livecodebench.json")
        self.assertEqual(described["benchmark"], "livecodebench")
        self.assertEqual([(s["id"], s["agent"], s["mode"], s["settings"] and Path(s["settings"]).name) for s in described["setups"]],
                         [("pi", "pi", None, None),
                          ("pi-standard_lcb-single", "chungus", "pi-standard", "lcb-single.json"),
                          ("chungus-gorilla_lcb-chungus-gorilla", "chungus", "chungus-gorilla", "lcb-chungus-gorilla.json")])
        self.assertEqual(described["tasks"], len(json.loads((BENCHMARK / "lcb100_hardest_v6.json").read_text())))
        self.assertEqual(set(load_settings(BENCHMARK / "livecodebench.json")["images"]), {"task", "verifier"})

    def test_the_smoke_settings_are_five_problems_each_with_a_reference(self):
        settings = load_settings(BENCHMARK / "livecodebench-smoke.json")
        ids = json.loads(Path(settings["cohort"]).read_text())
        self.assertEqual(len(ids), 5)
        self.assertEqual(sorted(json.loads(Path(settings["references"]).read_text())), sorted(ids))
        # Every other value comes from the kind's defaults file, livecodebench.json.
        full = load_settings(BENCHMARK / "livecodebench.json")
        self.assertEqual(settings["defaults"], str(DEFAULTS["livecodebench"]))
        own = ("cohort", "references", "file", "sha256")
        self.assertEqual({k: v for k, v in settings.items() if k not in own}, {k: v for k, v in full.items() if k not in own})

    def test_a_kind_s_defaults_file_must_exist_and_name_every_value(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            shipped = json.loads(DEFAULTS["livecodebench"].read_text())
            defaults = root / "livecodebench.json"
            for own in ({"benchmark": "livecodebench"}, shipped):
                settings = write(root / "bench.json", own)
                with self.subTest(settings=sorted(own)), mock.patch.dict(DEFAULTS, {"livecodebench": defaults}), \
                        self.assertRaisesRegex(FileNotFoundError, re.escape(str(defaults))):
                    load_settings(settings)
            # A settings file overrides the defaults; it does not complete them.
            write(defaults, {key: value for key, value in shipped.items() if key != "sampleCheckTimeoutMs"})
            with mock.patch.dict(DEFAULTS, {"livecodebench": defaults}), \
                    self.assertRaisesRegex(ValueError, "default benchmark settings omit sampleCheckTimeoutMs"):
                load_settings(write(root / "bench.json", shipped))

    def test_a_settings_file_overrides_only_what_it_names_and_its_paths_resolve_beside_it(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            own = write(root / "mine/benchmark.json", {"attempts": 1, "parallel": 2, "tasks": ["a"],
                                                       "cohort": "cohort.json", "taskTimeLimits": True, "runs": "runs",
                                                       "cutoffs": {"acme/coder": "2026-05-18"}})
            settings = load_settings(own)
        defaults = load_settings()
        self.assertEqual((settings["attempts"], settings["parallel"], settings["tasks"], settings["taskTimeLimits"]),
                         (1, 2, ["a"], True))
        self.assertEqual(settings["cohort"], str(root / "mine/cohort.json"))
        self.assertEqual(settings["runs"], str(root / "mine/runs"))
        self.assertEqual(settings["cutoffs"], {"acme/coder": "2026-05-18"})
        self.assertEqual(settings["setups"], defaults["setups"])
        self.assertEqual(settings["file"], str(own))
        self.assertRegex(settings["sha256"], r"^[0-9a-f]{64}$")

    def test_invalid_settings_are_refused(self):
        cases = [({"unknown": 1}, "Unknown benchmark setting"), ({"attempts": 0}, "attempts"),
                 ({"parallel": True}, "parallel"), ({"tasks": "all"}, "tasks"), ({"taskTimeLimits": "no"}, "taskTimeLimits"),
                 ({"setupHosts": ["not a host"]}, "setupHosts"),
                 ({"prices": {"acme/ranker": {"input": 1, "output": 2}}}, "cacheRead"),
                 ({"prices": {"ranker": {"input": 1, "output": 1, "cacheRead": 1, "cacheWrite": 1}}}, "provider/id"),
                 ({"prices": {"acme/ranker": {"input": -1, "output": 1, "cacheRead": 1, "cacheWrite": 1}}}, "price"),
                 ({"runs": ""}, "runs"), ({"review": "reviewed"}, "Unknown benchmark setting review"), ({"cutoffs": []}, "cutoffs"),
                 ({"cutoffs": {"coder": "2026-05-18"}}, "provider/id"), ({"cutoffs": {"acme/coder": "May 2026"}}, "cutoff"),
                 ({"cutoffs": {"acme/coder": "2026-02-30"}}, "cutoff")]
        with tempfile.TemporaryDirectory() as directory:
            for value, message in cases:
                with self.subTest(value=value), self.assertRaisesRegex(ValueError, message):
                    load_settings(write(Path(directory) / "benchmark.json", value))


class SetupsTest(unittest.TestCase):
    def settings(self, root, setups):
        return load_settings(write(root / "benchmark.json", {"setups": setups}))

    def test_standalone_pi_and_modes_without_settings(self):
        with tempfile.TemporaryDirectory() as directory:
            setups = resolve_setups(self.settings(Path(directory), [{"id": "pi", "agent": "pi"}, {"mode": "chungus-gorilla"}]))
        self.assertEqual(setups, [
            {"id": "pi", "agent": "pi", "mode": None, "settings": None, "settingsSha256": None, "decisionModel": None,
             "decisionMode": None},
            {"id": "chungus-gorilla", "agent": "chungus", "mode": "chungus-gorilla", "settings": None, "settingsSha256": None,
             "decisionModel": None, "decisionMode": None}])

    def test_each_settings_file_in_a_folder_runs_in_every_mode_the_setup_lists(self):
        # The files are ordinary Chungus settings, exactly what a user writes; the benchmark's own setup says
        # which modes they run in.
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            write(root / "variants/entry.json", RESEARCH)
            write(root / "variants/full.json", {"research": {}})
            (root / "variants/README.md").write_text("not a settings file")
            setups = resolve_setups(self.settings(root, [
                {"settingsFolder": "variants", "modes": ["pi-task-driven", "pi-single-budgeted"]}]))
            self.assertEqual([(s["id"], s["mode"], Path(s["settings"]).name, s["decisionModel"], s["decisionMode"])
                              for s in setups], [
                ("pi-task-driven_entry", "pi-task-driven", "entry.json", "acme/ranker", "native-classifier"),
                ("pi-single-budgeted_entry", "pi-single-budgeted", "entry.json", "acme/ranker", "native-classifier"),
                ("pi-task-driven_full", "pi-task-driven", "full.json", None, None),
                ("pi-single-budgeted_full", "pi-single-budgeted", "full.json", None, None)])
            self.assertTrue(all(s["agent"] == "chungus" and len(s["settingsSha256"]) == 64 for s in setups))

    def test_a_settings_folder_setup_must_list_its_modes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            write(root / "variants/selected.json", {"research": {}})
            for entry in ({"settingsFolder": "variants"}, {"settingsFolder": "variants", "modes": []},
                          {"settingsFolder": "variants", "modes": ["pi-task-driven", "pi-task-driven"]},
                          {"settingsFolder": "variants", "modes": ["pi-task-driven"], "id": "x"}):
                with self.subTest(entry=entry), self.assertRaisesRegex(ValueError, "settingsFolder"):
                    resolve_setups(self.settings(root, [entry]))
            # An explicit setup names its own mode.
            setups = resolve_setups(self.settings(root, [{"mode": "pi-task-driven", "settings": "variants/selected.json"}]))
            self.assertEqual(setups[0]["id"], "pi-task-driven_selected")

    def test_setups_are_refused_when_ambiguous_or_outside_the_selected_model(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            write(root / "roles.json", {"models": {"roles": {}}})
            write(root / "other.json", {"research": {
                "decision": {"mode": "chat-json", "model": {"provider": "other", "id": "judge"}}}})
            write(root / "entry.json", RESEARCH)
            for setups, message in (
                    ([{"mode": "pi-standard"}, {"mode": "pi-standard"}], "Duplicate setup"),
                    ([{"agent": "pi"}, {"agent": "pi"}], "Duplicate setup"),
                    ([{"agent": "claude"}], "agent"),
                    ([{"mode": "pi-standard", "agent": "pi"}], "Standalone Pi"),
                    ([{"id": "Bad Id", "mode": "pi-standard"}], "setup ID"),
                    ([{"mode": "pi-task-driven", "settings": "roles.json"}], "models"),
                    ([{"mode": "pi-task-driven", "settings": "missing.json"}], "missing.json"),
                    ([{"mode": "pi-task-driven", "settings": "entry.json"},
                      {"mode": "pi-task-driven", "settings": "other.json"}], "one decision-model provider"),
                    ([{"settingsFolder": "nowhere", "modes": ["pi-task-driven"]}], "nowhere")):
                with self.subTest(setups=setups), self.assertRaisesRegex(ValueError, message):
                    resolve_setups(self.settings(root, setups))


if __name__ == "__main__":
    unittest.main()
