"""Read and hash the files of a downloaded benchmark release: regular files only, never through a symlink."""
import hashlib
import json

# read_regular reads small metadata files whole; tree_digest hashes any file in chunks.
MAX_FILE_BYTES = 4 * 1024 * 1024
CHUNK_BYTES = 1024 * 1024


def sha(data):
    return hashlib.sha256(data).hexdigest()


def read_regular(path):
    if path.is_symlink() or not path.is_file() or path.stat().st_size > MAX_FILE_BYTES:
        raise ValueError("Invalid benchmark package file")
    return path.read_bytes()


def tree_digest(root):
    # Stable path+size+content hash; unlike the Harbor checksum this pins every
    # file in the downloaded tree, including the official verifier artifacts.
    # Each file is hashed in chunks, with no size limit on a file or the tree.
    if root.is_symlink() or not root.is_dir():
        raise ValueError("Invalid benchmark package directory")
    entries = []
    for path in sorted(root.rglob("*"), key=lambda p: p.relative_to(root).as_posix()):
        if path.is_symlink():
            raise ValueError("Benchmark packages must not contain symlinks")
        if path.is_dir():
            continue
        if not path.is_file():
            raise ValueError("Invalid benchmark package file")
        digest, size = hashlib.sha256(), 0
        with path.open("rb") as handle:
            while chunk := handle.read(CHUNK_BYTES):
                digest.update(chunk)
                size += len(chunk)
        entries.append([path.relative_to(root).as_posix(), size, digest.hexdigest()])
    return sha(json.dumps(entries, ensure_ascii=True, separators=(",", ":")).encode("utf-8"))
