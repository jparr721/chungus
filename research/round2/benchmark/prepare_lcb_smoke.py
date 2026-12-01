#!/usr/bin/env python3
"""Prepare a fixed, benign LiveCodeBench v6 smoke test for native Chungus.

This intentionally scores a small, predetermined slice of the official tests.
It is NOT a full LiveCodeBench score or a replication of GVS5H. This program
does not make model API calls. Candidate code runs only in Chungus's existing
isolated OCI runner; expected outputs stay in the independent grader process.
"""
import argparse
import base64
import hashlib
import json
import os
import pickletools
from pathlib import Path
import re
import signal
import subprocess
import time
import urllib.request
from uuid import uuid4
import zlib

REVISION = "0fe84c3912ea0c4d4a78037083943e8f0c4dd505"
SHARD_SHA256 = "bb4c364f71921c4495a6ad15abe1a927350b720009f4933e2e71f8af0f6fd1f5"
SHARD_URL = f"https://huggingface.co/datasets/livecodebench/code_generation_lite/resolve/{REVISION}/test6.jsonl"
DATASET = "livecodebench/code_generation_lite:v6-smoke-sliced"
DATASET_REVISION = f"{REVISION}:test6.jsonl:{SHARD_SHA256}"
IDS = ("abc393_b", "abc394_b", "abc394_c", "abc396_c", "abc399_c")
MAX_UNPACKED = 128 * 1024 * 1024
SIZE_LIMIT = 128 * 1024
SHARD_MAX_BYTES = 200 * 1024 * 1024


class PreparationCancelled(Exception):
    pass


_active_child = None
_spawning = False
_cancelled_at = None


def check_cancelled():
    if _cancelled_at is not None:
        raise PreparationCancelled("Preparation cancelled")


def terminate_child(child):
    # Node preflight handles TERM and awaits OCI cleanup. Do not hard-kill it
    # (or its detached OCI client) unless the bounded cleanup grace expires.
    if child is not None and child.poll() is None:
        child.terminate()


def cancel(signum, _frame):
    global _cancelled_at
    if _cancelled_at is None:
        _cancelled_at = time.monotonic()
    if _active_child is not None:
        terminate_child(_active_child)
    elif not _spawning:
        check_cancelled()

# Independently authored positive controls; never copied into the public task manifest.
REFERENCES = {
    "abc393_b": "s=input().strip()\nprint(sum(s[i]=='A' and s[j]=='B' and s[2*j-i]=='C' for i in range(len(s)) for j in range(i+1,len(s)) if 2*j-i<len(s)))\n",
    "abc394_b": "n=int(input())\nprint(''.join(sorted((input().strip() for _ in range(n)),key=len)))\n",
    "abc394_c": "out=[]\nfor c in input().strip():\n if c=='A':\n  n=0\n  while out and out[-1]=='W':\n   out.pop(); n+=1\n  out.extend('A'+'C'*n)\n else:\n  out.append(c)\nprint(''.join(out))\n",
    "abc396_c": "n,m=map(int,input().split())\nb=sorted(map(int,input().split()),reverse=True)\nw=sorted(map(int,input().split()),reverse=True)\ns=sum(max(x,0) for x in b); ans=s\nfor x,y in zip(b,w):\n s+=min(x,0)+y; ans=max(ans,s)\nprint(ans)\n",
    "abc399_c": "import sys\nn,m=map(int,sys.stdin.readline().split()); p=list(range(n)); sz=[1]*n\ndef root(x):\n while p[x]!=x:\n  p[x]=p[p[x]]; x=p[x]\n return x\nans=0\nfor _ in range(m):\n a,b=map(int,sys.stdin.readline().split()); a=root(a-1); b=root(b-1)\n if a==b: ans+=1\n else:\n  if sz[a]<sz[b]: a,b=b,a\n  p[b]=a; sz[a]+=sz[b]\nprint(ans)\n",
}


def sha(data):
    return hashlib.sha256(data).hexdigest()


def json_bytes(value):
    return (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode()


def write_new(path, bytes_):
    with path.open("xb") as output:
        output.write(bytes_)


def download_shard(path):
    digest = hashlib.sha256()
    count = 0
    print("Downloading the pinned official v6 shard (approximately 134 MB)...", flush=True)
    with urllib.request.urlopen(SHARD_URL, timeout=120) as response, path.open("xb") as output:
        while chunk := response.read(1024 * 1024):
            check_cancelled()
            count += len(chunk)
            if count > SHARD_MAX_BYTES:
                raise ValueError("Dataset download exceeds expected bound")
            digest.update(chunk)
            output.write(chunk)
    if digest.hexdigest() != SHARD_SHA256:
        raise ValueError("Official shard SHA256 mismatch; stop before reading dataset")


def checked_cached_shard(cache_dir):
    cache_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = cache_dir / f"test6-{SHARD_SHA256}.jsonl"
    if path.is_symlink():
        raise ValueError("Refusing a symlink at the pinned dataset cache path")
    if path.exists():
        digest = hashlib.sha256()
        count = 0
        with path.open("rb") as source:
            while chunk := source.read(1024 * 1024):
                check_cancelled()
                count += len(chunk)
                if count > SHARD_MAX_BYTES:
                    raise ValueError("Cached dataset exceeds expected bound")
                digest.update(chunk)
        if digest.hexdigest() != SHARD_SHA256:
            raise ValueError("Cached official shard SHA256 mismatch; stop before reading dataset")
        print("Using validated pinned LiveCodeBench dataset cache.", flush=True)
        return path
    temporary = cache_dir / f"{path.name}.{uuid4().hex}.partial"
    try:
        download_shard(temporary)
        check_cancelled()
        # Only a fully downloaded, digest-verified file is published. All
        # concurrent writers publish the same authenticated bytes.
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
    data = decoder.decompress(compressed, MAX_UNPACKED + 1)
    if len(data) > MAX_UNPACKED or not decoder.eof or decoder.unconsumed_tail or decoder.unused_data:
        raise ValueError("Invalid or oversized compressed data")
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


def validate_cases(cases):
    if not isinstance(cases, list) or not cases:
        raise ValueError("Expected nonempty test array")
    result = []
    for case in cases:
        if (not isinstance(case, dict) or case.get("testtype") != "stdin" or
                not isinstance(case.get("input"), str) or not isinstance(case.get("output"), str)):
            raise ValueError("Smoke cohort requires ordinary standard-input tests")
        result.append({"input": case["input"], "output": case["output"], "testtype": "stdin"})
    return result


def select_cases(public, private):
    # Single-answer tasks only. Pick three distinct bounded hidden inputs from
    # small, median and large sizes before seeing any model output.
    seen = {c["input"].rstrip("\n") for c in public}
    eligible = []
    for case in private:
        key = case["input"].rstrip("\n")
        if key in seen or not case["output"].strip() or max(len(key.encode()), len(case["output"].encode())) > SIZE_LIMIT:
            continue
        seen.add(key)
        eligible.append(case)
    eligible.sort(key=lambda c: (len(c["input"].encode()), sha(c["input"].encode())))
    if len(eligible) < 3 or any(max(len(c["input"].encode()), len(c["output"].encode())) > SIZE_LIMIT for c in public):
        raise ValueError("Insufficient bounded tests for the fixed smoke cohort; do not substitute tasks")
    hidden = [eligible[0], eligible[len(eligible) // 2], eligible[-1]]
    return public + hidden


def load_shard(path, expected_sha=None):
    selected = {}
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for line in source:
            check_cancelled()
            digest.update(line)
            row = json.loads(line)
            id_ = row.get("question_id")
            if id_ not in IDS:
                continue
            if id_ in selected:
                raise ValueError(f"Duplicate official task {id_}")
            if row.get("platform") != "atcoder" or row.get("starter_code") not in ("", None):
                raise ValueError(f"Unexpected format for {id_}")
            public_raw = row["public_test_cases"]
            public = validate_cases(json.loads(public_raw) if isinstance(public_raw, str) else public_raw)
            private = validate_cases(decode_private(row["private_test_cases"]))
            samples = select_cases(public, private)
            exported = {"question_id": id_, "question_content": row["question_content"],
                        "starter_code": "", "public_test_cases": public}
            selected[id_] = (exported, samples, {"question_id": id_, "public": len(public),
                                                "official_hidden": len(private), "smoke_hidden": 3})
    if expected_sha is not None and digest.hexdigest() != expected_sha:
        raise ValueError("Official shard SHA256 changed during preparation")
    if set(selected) != set(IDS):
        raise ValueError(f"Fixed cohort IDs missing from pinned shard: {set(IDS) - set(selected)}")
    return [selected[id_] for id_ in IDS]


def run(args, **kwargs):
    global _active_child, _spawning
    check_cancelled()
    # Preparation is independent of authenticated model execution. Restrict
    # the child environment to local runtime and generic network settings.
    allowed = ("PATH", "HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL",
               "DOCKER_CONFIG", "DOCKER_CONTEXT", "DOCKER_HOST", "DOCKER_CERT_PATH",
               "DOCKER_TLS", "DOCKER_TLS_VERIFY", "SSL_CERT_FILE", "SSL_CERT_DIR",
               "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy")
    environment = {name: os.environ[name] for name in allowed if name in os.environ}
    _spawning = True
    try:
        child = subprocess.Popen(args, start_new_session=True, env=environment, **kwargs)
        _active_child = child
    finally:
        _spawning = False
    try:
        if _cancelled_at is not None:
            terminate_child(child)
        while True:
            try:
                stdout, stderr = child.communicate(timeout=0.2)
                break
            except subprocess.TimeoutExpired:
                if _cancelled_at is not None and time.monotonic() - _cancelled_at > 25:
                    child.kill()
        check_cancelled()
        if child.returncode:
            raise subprocess.CalledProcessError(child.returncode, args, output=stdout, stderr=stderr)
        return subprocess.CompletedProcess(args, child.returncode, stdout, stderr)
    except BaseException:
        if child.poll() is None:
            terminate_child(child)
            try:
                child.communicate(timeout=25)
            except subprocess.TimeoutExpired:
                child.kill()
                child.communicate()
        raise
    finally:
        _active_child = None


def prepare_image():
    print("Checking Docker and the isolated Python runtime...", flush=True)
    run(["docker", "info", "--format", "{{.ServerVersion}}"])
    cmd = ["docker", "image", "inspect", "--format", "{{json .RepoDigests}}", "python:3.11-slim"]
    try:
        raw = run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True).stdout
    except subprocess.CalledProcessError:
        raw = None
    if not raw or not json.loads(raw):
        run(["docker", "pull", "python:3.11-slim"])
        raw = run(cmd, stdout=subprocess.PIPE, text=True).stdout
    digests = json.loads(raw)
    image = next((d for d in digests or [] if re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:/-]*@sha256:[a-f0-9]{64}", d)), None)
    if not image:
        raise ValueError("Docker did not return an immutable image reference")
    return image


GRADER = r'''
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { runOci } from REPO_IMPORT;
export const graderId = GRADER_ID;
const revision = DATASET_ID;
const image = IMAGE_ID;
const privateBytes = await readFile(new URL("./private-tests.json", import.meta.url));
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
if (hash(privateBytes) !== PRIVATE_HASH) throw new Error("Private test dataset changed");
const cases = JSON.parse(privateBytes.toString("utf8"));
export async function grade(request, signal) {
  if (request.kind !== "lcb" || request.datasetRevision !== revision || !Object.hasOwn(cases, request.vendorId))
    throw new Error("Grader identity mismatch");
  const bytes = await readFile(request.candidate.path);
  if (hash(bytes) !== request.candidate.sha256) throw new Error("Candidate changed");
  if (bytes.length > 65536) return "fail";
  const code = bytes.toString("utf8");
  for (const sample of cases[request.vendorId]) {
    // Only the test input is exposed; the expected output remains outside the container.
    const stdin = sample.input.endsWith("\n") ? sample.input : sample.input + "\n";
    const result = await runOci({ image }, { entrypoint: "python3", args: ["-I", "-B", "-c", code], stdin,
      timeoutMs: 10000, cpuSeconds: 5 }, signal);
    if (result.status !== "exit" || result.exitCode !== 0 || result.stdout.toString("utf8").trim() !== sample.output.trim()) return "fail";
  }
  return "pass";
}
'''

SELFTEST = r'''
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { grade } from "./grader.mjs";
const meta = JSON.parse(await readFile(new URL("./private-control-index.json", import.meta.url), "utf8"));
const controller = new AbortController();
const cancel = () => controller.abort(new DOMException("Preparation cancelled", "AbortError"));
process.on("SIGINT", cancel);
process.on("SIGTERM", cancel);
try {
  for (const row of meta) {
    for (const [file, expected] of [[row.reference, "pass"], ["wrong.py", "fail"]]) {
      controller.signal.throwIfAborted();
      const path = new URL(file, import.meta.url);
      const bytes = await readFile(path);
      const actual = await grade({ kind: "lcb", datasetRevision: DATASET_ID, vendorId: row.id,
        candidate: { path, sha256: createHash("sha256").update(bytes).digest("hex") } }, controller.signal);
      if (actual !== expected) throw new Error(`${row.id}: expected ${expected} control, got ${actual}`);
      console.log(`${row.id}: ${expected} control verified`);
    }
  }
} finally {
  process.off("SIGINT", cancel);
  process.off("SIGTERM", cancel);
}
'''


def select_modules(repo, preparer=None, oci_module=None):
    pairs = [
        (repo / "dist/research/round2/benchmark/prepare.js", repo / "dist/src/verification/oci.js"),
        (repo / "research/round2/benchmark/prepare.ts", repo / "src/verification/oci.ts"),
    ]
    allowed = [(a.resolve(), b.resolve()) for a, b in pairs]
    if any(not a.is_relative_to(repo) or not b.is_relative_to(repo) for a, b in allowed):
        raise ValueError("Benchmark modules must remain inside the installed Chungus package")
    for a, b in allowed:
        if (preparer is None or a == preparer.resolve()) and (oci_module is None or b == oci_module.resolve()):
            if a.is_file() and b.is_file():
                return a, b
    raise ValueError("Install and build Chungus; select its matching source or compiled benchmark modules")


def node_args(module):
    return ["node", "--experimental-strip-types"] if module.suffix == ".ts" else ["node"]


def prepare(repo, out, max_cost, preparer=None, oci_module=None, cache_dir=None):
    repo, out = repo.resolve(), out.resolve()
    if not 0 < max_cost <= 5:
        raise ValueError("Invalid per-attempt cost ceiling for the fixed smoke cohort")
    if out == repo or out.is_relative_to(repo):
        raise ValueError("Keep evaluator-private data outside the Chungus repository")
    if out.exists():
        raise ValueError("Preparation output must be a new directory")
    if cache_dir is not None:
        cache_dir = cache_dir.expanduser().resolve()
        if cache_dir.is_relative_to(repo) or cache_dir.is_relative_to(out):
            raise ValueError("Dataset cache must be outside the package and the new output directory")
    preparer, oci_module = select_modules(repo, preparer, oci_module)
    image = prepare_image()
    out.mkdir(mode=0o700, parents=True, exist_ok=False)
    if cache_dir is not None:
        shard = checked_cached_shard(cache_dir)
    else:
        shard = out / "test6.jsonl"
        download_shard(shard)
    rows = load_shard(shard, SHARD_SHA256)
    records = [row[0] for row in rows]
    tests = {row[0]["question_id"]: row[1] for row in rows}
    private = json_bytes(tests)
    private_hash = sha(private)
    grader_id = f"lcb-v6-stdin-smoke-v1:{private_hash}"
    write_new(out / "private-tests.json", private)
    write_new(out / "reviewed-records.json", json_bytes(records))
    write_new(out / "smoke-coverage.json", json_bytes([row[2] for row in rows]))
    config = {"sandbox": {"image": image}, "maxRounds": 4, "maxCalls": 20,
              "maxTokens": 100000, "maxCostUsd": max_cost, "timeoutMs": 600000}
    write_new(out / "config.json", json_bytes(config))
    spec = {"kind": "lcb", "dataset": DATASET, "datasetRevision": DATASET_REVISION,
            "graderId": grader_id, "recordsFile": "reviewed-records.json", "selectedIds": list(IDS),
            "configFile": "config.json", "repetitions": 1}
    write_new(out / "spec.json", json_bytes(spec))
    grader = GRADER.strip() + "\n"
    for key, value in {"REPO_IMPORT": oci_module.as_uri(), "GRADER_ID": grader_id,
                       "DATASET_ID": DATASET_REVISION, "IMAGE_ID": image, "PRIVATE_HASH": private_hash}.items():
        grader = grader.replace(key, json.dumps(value))
    write_new(out / "grader.mjs", grader.encode())
    control_index = []
    for id_, code in REFERENCES.items():
        file = f"reference-{id_}.py"
        write_new(out / file, code.encode())
        control_index.append({"id": id_, "reference": file})
    write_new(out / "wrong.py", b'print("__chungus_smoke_wrong__")\n')
    write_new(out / "private-control-index.json", json_bytes(control_index))
    write_new(out / "preflight.mjs", SELFTEST.replace("DATASET_ID", json.dumps(DATASET_REVISION)).encode())
    run([*node_args(preparer), str(preparer), str(out / "spec.json"), str(out / "prepared")], cwd=repo)
    manifest = json.loads((out / "prepared/manifest.json").read_bytes())
    expected_tasks = [{"id": "case-" + sha(f"lcb:{id_}".encode())[:20],
                       "taskFile": f"tasks/case-{sha(f'lcb:{id_}'.encode())[:20]}.json"} for id_ in IDS]
    expected_modes = ["single", "single-budgeted", "gvs5h-v2", "task-driven-raw"]
    expected_conditions = [{"id": mode, "mode": mode, "configFile": "conditions.json"} for mode in expected_modes]
    if (manifest.get("schemaVersion") != 1 or manifest.get("graderId") != grader_id or
            manifest.get("repetitions") != 1 or manifest.get("tasks") != expected_tasks or
            manifest.get("conditions") != expected_conditions):
        raise ValueError("Native preparer did not produce the exact fixed smoke manifest")
    print("Prepared 5 genuine tasks, 4 conditions, 1 repetition, 20 attempts. No model calls.", flush=True)
    print("Validating each task with independent positive and negative controls inside Docker...", flush=True)
    run([*node_args(oci_module), str(out / "preflight.mjs")], cwd=repo)
    check_cancelled()
    task_hashes = {}
    for task in manifest["tasks"]:
        path = f"prepared/{task['taskFile']}"
        if not re.fullmatch(r"prepared/tasks/case-[a-f0-9]{20}\.json", path):
            raise ValueError("Unexpected public task path")
        task_hashes[path] = sha((out / path).read_bytes())
    ready = {"schemaVersion": 1, "kind": "lcb-smoke", "dataset": DATASET,
             "datasetRevision": DATASET_REVISION, "graderId": grader_id, "image": image,
             "tasks": 5, "conditions": 4, "repetitions": 1, "attempts": 20, "controlChecks": 10,
             "maxCostUsd": max_cost, "nominalMaxCostUsd": 20 * max_cost,
             "manifestSha256": sha((out / "prepared/manifest.json").read_bytes()),
             "graderIndexSha256": sha((out / "prepared/grader-index.json").read_bytes()),
             "conditionsSha256": sha((out / "prepared/conditions.json").read_bytes()),
             "graderSha256": sha((out / "grader.mjs").read_bytes()), "privateTestsSha256": private_hash,
             "taskSha256s": task_hashes}
    write_new(out / "ready.json", json_bytes(ready))
    print(f"READY: {out}\nNominal settled cap: ${20 * max_cost:.2f}; not a hard spending limit.", flush=True)
    print("This is a smoke-only sample of the official hidden tests, not a full LiveCodeBench score.", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=Path.cwd())
    parser.add_argument("--preparer", type=Path, help="Optional matching source or built benchmark preparer")
    parser.add_argument("--oci-module", type=Path, help="Optional matching source or built OCI module")
    parser.add_argument("--out", type=Path, required=True, help="New output directory outside the checkout")
    parser.add_argument("--cache-dir", type=Path, help="Optional private cache for the hash-verified public dataset")
    parser.add_argument("--max-cost-usd", type=float, default=0.5, help="Nominal settled per-attempt cap")
    args = parser.parse_args()
    if not 0 < args.max_cost_usd <= 5:
        parser.error("--max-cost-usd must be positive and at most $5 for the smoke test")
    os.umask(0o077)
    signal.signal(signal.SIGINT, cancel)
    signal.signal(signal.SIGTERM, cancel)
    try:
        prepare(args.repo.resolve(), args.out.expanduser().resolve(), args.max_cost_usd,
                args.preparer, args.oci_module, args.cache_dir)
    except PreparationCancelled:
        print("Preparation cancelled. This attempt must not be launched.", flush=True)
        raise SystemExit(130)


if __name__ == "__main__":
    main()
