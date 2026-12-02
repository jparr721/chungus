"""LiveCodeBench dataset reader checks only; no network, container or provider calls."""
import base64
import hashlib
import io
import json
import pickle
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
import zlib

import livecodebench

REPOSITORY = "https://huggingface.co/datasets/livecodebench/code_generation_lite"
REVISION = "0fe84c3912ea0c4d4a78037083943e8f0c4dd505"
SHARD = "test6.jsonl"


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


if __name__ == "__main__":
    unittest.main()
