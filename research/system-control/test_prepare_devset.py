"""Development export tests use small local Harbor packages."""
import json
from pathlib import Path
import stat
import tempfile
import unittest

from prepare_devset import export_devset


class DevsetTest(unittest.TestCase):
    def test_only_non_cohort_tasks_are_exported_with_normalized_instruction_and_gold_paths(self):
        patch = """diff --git a/src/x.py b/src/x.py
--- a/src/x.py
+++ b/src/x.py
@@ -1 +1 @@
-old
+new
diff --git a/tests/test x.py b/tests/test x.py
new file mode 100644
--- /dev/null
+++ b/tests/test x.py
@@ -0,0 +1 @@
+test
diff --git a/src/old.py b/src/new.py
similarity index 100%
rename from src/old.py
rename to src/new.py
"""
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            release = root / "release"
            for name in ("o__r-1", "o__r-2"):
                task = release / name
                (task / "tests").mkdir(parents=True)
                (task / "environment").mkdir()
                (task / "environment/Dockerfile").write_text("FROM python:3\n")
                (task / "tests/test.sh").write_text("exit 0\n")
                (task / "task.toml").write_text("version = \"1.0\"\n")
                (task / "instruction.md").write_bytes(b"<!-- benchmark canary -->\r\n\r\nLine one\r\nLine two\r\n")
                (task / "tests/config.json").write_text(json.dumps({
                    "repo": "o/r", "base_commit": "a" * 40, "patch": patch, "instance_id": name,
                }))
            output = root / "private" / "devset.json"
            inventory = {"o__r-1": {"baseCommit": "a" * 40, "repository": "o/r"},
                         "o__r-2": {"baseCommit": "a" * 40, "repository": "o/r"}}
            scope = {"dataset": "fixture", "revision": "fixture", "sourceTreeSha256": "b" * 64,
                     "tasks": [{"id": "o__r-1"}]}
            export_devset(release, output, scope, inventory)
            result = json.loads(output.read_text())
            self.assertEqual(stat.S_IMODE(output.stat().st_mode), 0o600)
            self.assertEqual(result["tasks"], [{
                "id": "o__r-2", "repository": "o/r", "baseCommit": "a" * 40,
                "statement": "Line one\nLine two\n",
                "goldFiles": ["src/new.py", "src/old.py", "src/x.py", "tests/test x.py"],
            }])
            self.assertEqual(result["sourceTreeSha256"], "b" * 64)


if __name__ == "__main__":
    unittest.main()
