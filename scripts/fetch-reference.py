#!/usr/bin/env python3
"""Materialize the audited files from the pinned GVS5H commit."""

import argparse
from hashlib import sha256
import json
from pathlib import Path
import subprocess
import tempfile
from urllib.request import urlopen


ROOT = Path(__file__).resolve().parents[1]
MANIFEST = ROOT / "reference" / "manifest.json"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--destination", type=Path, help="directory for pinned source files")
    parser.add_argument("--from-checkout", type=Path, help="read the pinned Git objects from a local checkout")
    args = parser.parse_args()

    source = json.loads(MANIFEST.read_text(encoding="utf-8"))["gvs5h"]
    commit = source["commit"]
    destination = args.destination or ROOT / "runs" / "reference" / commit

    for name, expected in source["sha256"].items():
        path = destination / name
        if path.is_file() and sha256(path.read_bytes()).hexdigest() == expected:
            continue
        if args.from_checkout:
            try:
                data = subprocess.check_output(
                    ["git", "-C", str(args.from_checkout), "cat-file", "blob", f"{commit}:{name}"]
                )
            except subprocess.CalledProcessError as error:
                parser.exit(1, f"Unable to read {name} from pinned commit {commit}: {error}\n")
        else:
            url = f"{source['rawBase']}/{commit}/{name}"
            try:
                with urlopen(url, timeout=30) as response:
                    data = response.read()
            except OSError as error:
                parser.exit(1, f"Unable to fetch {url}: {error}\n")
        if sha256(data).hexdigest() != expected:
            parser.exit(1, f"SHA-256 mismatch for {name} at commit {commit}\n")
        path.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as temporary:
            temporary.write(data)
        Path(temporary.name).replace(path)

    print(f"Verified {len(source['sha256'])} files at {commit} in {destination.resolve()}")


if __name__ == "__main__":
    main()
