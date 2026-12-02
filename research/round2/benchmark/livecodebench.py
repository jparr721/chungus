"""LiveCodeBench for the Harbor runner: read the pinned dataset shards.

A shard is pinned by its repository, revision and file name, and by `{"sha256": ..., "bytes": ...}` as in
`reference/manifest.json`. A downloaded or cached shard is used only when it matches its pin exactly. The hidden
tests are decoded as data and never unpickled.
"""
import base64
import hashlib
import json
import os
import pickletools
from pathlib import Path
import urllib.request
from uuid import uuid4
import zlib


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
