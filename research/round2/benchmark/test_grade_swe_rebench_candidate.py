"""Offline checks for frozen candidate artifacts; no Docker or model calls."""
import hashlib
from pathlib import Path
import tempfile
import unittest

from grade_swe_rebench_candidate import validate_candidate
from inspect_swe_rebench import candidate_digest, tree_digest


class CandidateStorageTest(unittest.TestCase):
    def test_patch_larger_than_metadata_limit(self):
        with tempfile.TemporaryDirectory() as directory:
            package = Path(directory)
            solution = package / "solution"
            solution.mkdir()
            patch = solution / "candidate.patch"
            line = b"+" + b"a" * 1023 + b"\n"
            body = (b"diff --git a/notes.txt b/notes.txt\nnew file mode 100644\n"
                    b"--- /dev/null\n+++ b/notes.txt\n@@ -0,0 +1,5000 @@\n" + line * 5000)
            patch.write_bytes(body)
            digest = hashlib.sha256(body).hexdigest()
            self.assertGreater(len(body), 4 * 1024 * 1024)
            self.assertEqual(validate_candidate(patch, digest), patch)
            self.assertEqual(candidate_digest(patch), (len(body), digest))
            self.assertTrue(tree_digest(package, candidate_package=True))
            with self.assertRaises(ValueError):
                tree_digest(package)
            with self.assertRaises(ValueError):
                validate_candidate(patch, "0" * 64)

    def test_nonregular_candidate_changes_still_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            patch = Path(directory) / "candidate.patch"
            body = b"diff --git a/link b/link\nnew file mode 120000\n"
            patch.write_bytes(body)
            with self.assertRaises(ValueError):
                validate_candidate(patch, hashlib.sha256(body).hexdigest())


if __name__ == "__main__":
    unittest.main()
