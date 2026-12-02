"""Release facts come from the release's own inventory file and the cohort file, not constants. No Docker."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock

import swe_rebench
from release_files import tree_digest
from swe_rebench import inspect, load_scope, validate_source

TASK_TOML = """schema_version = "1.3"

[task]
name = "fixture/{id}"

[verifier]
timeout_sec = 3000.0

[agent]
timeout_sec = 3000.0

[environment]
network_mode = "public"
build_timeout_sec = 1800.0
"""


def release_fixture(root, tasks=(("acme/widget", 7, "python", 1779000000000), ("acme/gadget", 9, "go", "2026-05-20T10:00:00"))):
    release = root / "release"
    rows = []
    for repo, pull, language, created in tasks:
        identifier = f"{repo.replace('/', '__')}-{pull}"
        directory = release / identifier
        files = {"instruction.md": "Fix it.\n", "task.toml": TASK_TOML.format(id=identifier),
                 "environment/Dockerfile": "FROM registry.example/" + identifier.lower() + "@sha256:" + "a" * 64 + "\n",
                 "tests/test.sh": "#!/bin/bash\n", "solution/solve.sh": "#!/bin/bash\n",
                 "tests/config.json": json.dumps({"repo": repo, "issue_number": pull - 1, "pull_number": pull,
                                                  "instance_id": identifier, "base_commit": "b" * 40,
                                                  "language": language, "created_at": created})}
        for relative, text in files.items():
            (directory / relative).parent.mkdir(parents=True, exist_ok=True)
            (directory / relative).write_text(text)
        rows.append({"id": identifier, "issueUrl": f"https://github.com/{repo}/issues/{pull - 1}",
                     "solutionUrl": f"https://github.com/{repo}/pull/{pull}", "solutionPublished": None})
    (release / "README.md").write_text("fixture release\n")
    rows[0]["solutionPublished"], rows[1]["solutionPublished"] = "2026-05-17", "2026-05-20"
    inventory = {"schemaVersion": 1, "dataset": "fixture/dataset", "revision": "r1", "sourceTreeSha256": tree_digest(release),
                 "harborVersion": "9.9.9", "languages": {"go": 1, "python": 1}, "networkRequired": [rows[1]["id"]],
                 "tasks": sorted(rows, key=lambda row: row["id"])}
    path = root / "inventory.json"
    path.write_text(json.dumps(inventory))
    return release, path, inventory


class InventoryTest(unittest.TestCase):
    def inspect(self, release, inventory, harbor="9.9.9"):
        with mock.patch.object(swe_rebench, "version", return_value=harbor):
            return inspect(release, inventory)

    def test_the_inventory_supplies_dataset_identity_and_network_requirements(self):
        with tempfile.TemporaryDirectory() as directory:
            release, path, inventory = release_fixture(Path(directory))
            snapshot = self.inspect(release, path)
        self.assertEqual((snapshot["dataset"], snapshot["revision"], snapshot["harborVersion"]), ("fixture/dataset", "r1", "9.9.9"))
        self.assertEqual(snapshot["languages"], {"go": 1, "python": 1})
        offline = {task["id"]: task["offlineDeclared"] for task in snapshot["tasks"]}
        self.assertEqual(offline, {"acme__gadget-9": False, "acme__widget-7": True})
        self.assertEqual({t["id"]: t["solutionPublished"] for t in snapshot["tasks"]},
                         {"acme__gadget-9": "2026-05-20", "acme__widget-7": "2026-05-17"})

    def test_the_release_must_match_every_fact_its_inventory_records(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            release, path, inventory = release_fixture(root)
            with self.assertRaisesRegex(ValueError, "Harbor 9.9.9"):
                self.inspect(release, path, harbor="1.0.0")
            for change, message in (({"sourceTreeSha256": "0" * 64}, "does not match its inventory"),
                                    ({"languages": {"go": 2}}, "languages"),
                                    ({"networkRequired": ["acme__other-1"]}, "network"),
                                    ({"tasks": inventory["tasks"][:1]}, "task list"),
                                    ({"tasks": [{**inventory["tasks"][0], "solutionPublished": "2026-01-01"},
                                                inventory["tasks"][1]]}, "publication date")):
                with self.subTest(change=change):
                    path.write_text(json.dumps({**inventory, **change}))
                    with self.assertRaisesRegex(ValueError, message):
                        self.inspect(release, path)


class CohortTest(unittest.TestCase):
    def test_a_cohort_is_data_with_no_pinned_hash_or_task_count(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "cohort.json"
            row = {"id": "acme__widget-7"}
            path.write_text(json.dumps({"schemaVersion": 1, "dataset": "d", "revision": "r", "sourceTreeSha256": "0" * 64,
                                        "networkMode": "no-network", "tasks": [row]}))
            self.assertEqual(load_scope(path)["tasks"], [row])
            path.write_text(json.dumps({"schemaVersion": 1, "dataset": "d", "revision": "r", "sourceTreeSha256": "0" * 64,
                                        "networkMode": "public", "tasks": [row]}))
            with self.assertRaisesRegex(ValueError, "no-network"):
                load_scope(path)

    def test_cohort_tasks_must_be_offline_in_the_inventory_and_match_the_release(self):
        row = {"id": "fixture-1", "taskSha256": "a" * 64, "statementSha256": "b" * 64, "instructionSha256": "c" * 64,
               "verifierSha256": "d" * 64, "harborTaskChecksum": "e" * 64, "harborTaskName": "fixture/fixture-1",
               "image": "fixture@sha256:" + "f" * 64}
        scope = {"dataset": "d", "revision": "r", "sourceTreeSha256": "0" * 64, "tasks": [row]}
        snapshot = {"dataset": "d", "revision": "r", "sourceTreeSha256": "0" * 64, "tasks": [{**row, "offlineDeclared": True}]}
        with mock.patch("swe_rebench.inspect", return_value=snapshot) as inspected:
            self.assertIn("fixture-1", validate_source(Path("release"), scope, Path("inventory.json")))
            self.assertEqual(inspected.call_args.args, (Path("release"), Path("inventory.json")))
            with self.assertRaisesRegex(ValueError, "^Control task differs from reviewed package$"):
                validate_source(Path("release"), {**scope, "tasks": [{**row, "instructionSha256": "1" * 64}]}, Path("i"))
            with self.assertRaisesRegex(ValueError, "release"):
                validate_source(Path("release"), {**scope, "revision": "other"}, Path("i"))
        with mock.patch("swe_rebench.inspect", return_value={**snapshot, "tasks": [{**row, "offlineDeclared": False}]}):
            with self.assertRaisesRegex(ValueError, "offline"):
                validate_source(Path("release"), scope, Path("i"))


class SourceTest(unittest.TestCase):
    def test_the_runner_reads_the_release_through_cohort_ids_load_and_published(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            release, path, inventory = release_fixture(root)
            widget = next(row for row in inventory["tasks"] if row["id"] == "acme__widget-7")
            widget["issuePublished"] = "2026-05-16"
            path.write_text(json.dumps(inventory))
            with mock.patch.object(swe_rebench, "version", return_value="9.9.9"):
                snapshot = inspect(release, path)
                found = next(task for task in snapshot["tasks"] if task["id"] == "acme__widget-7")
                keys = ("id", "taskSha256", "statementSha256", "instructionSha256", "verifierSha256", "harborTaskChecksum",
                        "harborTaskName", "image")
                cohort = root / "cohort.json"
                cohort.write_text(json.dumps({"schemaVersion": 1, "dataset": "fixture/dataset", "revision": "r1",
                                              "sourceTreeSha256": snapshot["sourceTreeSha256"], "networkMode": "no-network",
                                              "tasks": [{key: found[key] for key in keys}]}))
                settings = {"release": str(release), "releaseInventory": str(path), "cohort": str(cohort), "tasks": None}
                self.assertEqual(swe_rebench.cohort_ids(settings), ["acme__widget-7"])
                with self.assertRaisesRegex(ValueError, "^Tasks not in the cohort: acme__gadget-9$"):
                    swe_rebench.cohort_ids({**settings, "tasks": ["acme__gadget-9"]})
                source = swe_rebench.load(settings, fetch=False)
        self.assertEqual((source["dataset"], source["revision"], [row["id"] for row in source["rows"]]),
                         ("fixture/dataset", "r1", ["acme__widget-7"]))
        self.assertEqual(swe_rebench.published(source), {"acme__widget-7": ["2026-05-16", "2026-05-17"]})
        # An unknown issue date stays unknown, so the review cannot count the task as published after a cutoff.
        source["inventory"]["acme__widget-7"].pop("issuePublished")
        self.assertEqual(swe_rebench.published(source), {"acme__widget-7": [None, "2026-05-17"]})

    def test_the_release_is_always_checked_against_a_named_inventory(self):
        for function in (inspect, validate_source):
            with self.subTest(function=function.__name__), self.assertRaises(TypeError):
                function(Path("release"), *(({},) if function is validate_source else ()))


if __name__ == "__main__":
    unittest.main()
