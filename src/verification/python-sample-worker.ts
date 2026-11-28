// This source runs as PID 1 in the Python 3.12 image. Candidate stdout and stderr are pipes owned by this process.
export const pythonSampleWorker = String.raw`
import ctypes
import json
import os
import selectors
import signal
import struct
import subprocess
import sys
import time

MAX_FRAME = 4 * 1024 * 1024
MAX_OUTPUT = 64 * 1024
SAMPLE_TIMEOUT = 10


def read_request():
    header = sys.stdin.buffer.read(4)
    (length,) = struct.unpack(">I", header)
    if not 0 < length <= MAX_FRAME:
        raise ValueError("Invalid sample request length")
    body = sys.stdin.buffer.read(length)
    if len(body) != length:
        raise ValueError("Incomplete sample request")
    return json.loads(body)


def kill_group(process):
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass


def capture(process, data, stdout, stderr):
    deadline = time.monotonic() + SAMPLE_TIMEOUT
    offset = 0
    with selectors.DefaultSelector() as selector:
        for pipe, output in ((process.stdout, stdout), (process.stderr, stderr)):
            os.set_blocking(pipe.fileno(), False)
            selector.register(pipe, selectors.EVENT_READ, output)
        if data:
            os.set_blocking(process.stdin.fileno(), False)
            selector.register(process.stdin, selectors.EVENT_WRITE)
        else:
            process.stdin.close()

        while selector.get_map():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return "timeout"
            for key, _ in selector.select(remaining):
                try:
                    if key.fileobj is process.stdin:
                        try:
                            offset += os.write(key.fd, data[offset:offset + 4096])
                        except BrokenPipeError:
                            offset = len(data)
                        if offset == len(data):
                            selector.unregister(key.fd)
                            process.stdin.close()
                    else:
                        space = MAX_OUTPUT - len(stdout) - len(stderr)
                        chunk = os.read(key.fd, min(8192, space + 1))
                        key.data.extend(chunk[:space])
                        if len(chunk) > space:
                            return "output_limit"
                        if not chunk:
                            selector.unregister(key.fd)
                except BlockingIOError:
                    continue
    try:
        process.wait(timeout=max(0, deadline - time.monotonic()))
    except subprocess.TimeoutExpired:
        return "timeout"
    return "exit"


def decode(data, errors="strict"):
    return data.decode("utf-8", errors=errors).replace("\r\n", "\n").replace("\r", "\n")


def execute(request):
    solution = "/tmp/solution.py"
    with open(solution, "x", encoding="utf-8") as file:
        file.write(request["code"])
    os.chmod(solution, 0o444)
    environment = {
        "PATH": "/usr/local/bin:/usr/bin:/bin",
        "HOME": "/tmp",
        "LANG": "C.UTF-8",
        "LC_ALL": "C.UTF-8",
        "PYTHONIOENCODING": "utf-8",
        "PYTHONDONTWRITEBYTECODE": "1",
    }
    data = request["input"].encode("utf-8")
    stdout, stderr = bytearray(), bytearray()
    with subprocess.Popen(
        [sys.executable, solution], env=environment, stdin=subprocess.PIPE,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True,
    ) as process:
        try:
            status = capture(process, data, stdout, stderr)
        finally:
            kill_group(process)
            exit_code = process.wait()

    out, err = decode(stdout, errors="replace"), decode(stderr, errors="replace")
    if status == "timeout":
        got = "<timed out (>10s)>"
    elif status == "output_limit":
        got = "<output limit exceeded>"
    else:
        try:
            got = decode(stdout).strip()
            strict_stderr = decode(stderr)
            if exit_code != 0 and not got:
                got = f"<runtime error: {strict_stderr[:200]}>"
        except UnicodeDecodeError as error:
            status = "decode_error"
            got = f"<error: {error}>"
    return {"status": status, "exitCode": exit_code, "stdout": out, "stderr": err, "got": got}


if sys.version_info[:2] != (3, 12):
    raise RuntimeError("Python 3.12 is required for public verification")
# Avoid exposing the wrapper's file descriptors or memory to its same-UID candidate.
libc = ctypes.CDLL(None, use_errno=True)
if libc.prctl(4, 0, 0, 0, 0) != 0:  # PR_SET_DUMPABLE
    raise OSError(ctypes.get_errno(), "Could not protect the sample worker")
print(json.dumps(execute(read_request()), ensure_ascii=True))
`;
