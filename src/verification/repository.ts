import type { CheckSpec } from "../config.ts";
import type { RepositoryArchive } from "../pi/workspace.ts";
import { OciInfrastructureError, runOci, type OciOptions } from "./oci.ts";

const READY = "CHUNGUS_REPOSITORY_CHECK_STARTED\n";
const runner = String.raw`
import ctypes
import json
import os
import pathlib
import subprocess
import sys
import tarfile


def regular_data(member, destination):
    if not (member.isdir() or member.isreg() or member.issym()):
        raise ValueError("The repository snapshot may only contain directories, regular files and symbolic links")
    path = pathlib.PurePosixPath(member.name)
    if path.is_absolute() or ".." in path.parts:
        raise ValueError("The repository snapshot path leaves the checkout")
    if member.issym():
        try:
            return tarfile.data_filter(member, destination)
        except tarfile.FilterError:
            return None  # A tracked link that leaves the checkout is not materialized.
    return tarfile.data_filter(member, destination)


checkout = "/tmp/checkout"
os.mkdir(checkout)
with tarfile.open(fileobj=sys.stdin.buffer, mode="r|") as snapshot:
    snapshot.extractall(checkout, filter=regular_data)

libc = ctypes.CDLL(None, use_errno=True)
if libc.prctl(4, 0, 0, 0, 0) != 0:  # PR_SET_DUMPABLE
    raise OSError(ctypes.get_errno(), "Could not protect the repository check runner")

environment = {
    "PATH": "/usr/local/bin:/usr/bin:/bin",
    "HOME": "/tmp",
    "TMPDIR": "/tmp",
    "LANG": "C.UTF-8",
    "LC_ALL": "C.UTF-8",
    "CI": "true",
}
with subprocess.Popen(
    json.loads(sys.argv[1]), cwd=checkout, env=environment, stdin=subprocess.DEVNULL,
    stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True,
) as process:
    print(${JSON.stringify(READY)}, end="", flush=True)
    while chunk := os.read(process.stdout.fileno(), 16384):
        sys.stdout.buffer.write(chunk)
        sys.stdout.buffer.flush()
    status = process.wait()
sys.exit(status if status >= 0 else 128 - status)
`;

type CheckOutcome =
  | { status: "pass" | "fail"; exitCode: number }
  | { status: "timeout" | "output_limit" | "infrastructure_error"; exitCode: null };

export type RepoCheckResult = CheckOutcome & { id: string; elapsedMs: number; output: string };

export function createRepositoryChecker(options: OciOptions) {
  return async function checkRepository(archive: RepositoryArchive, check: CheckSpec, signal: AbortSignal): Promise<RepoCheckResult> {
    const start = performance.now();
    const record = (outcome: CheckOutcome, output: string): RepoCheckResult => ({
      ...outcome, id: check.id, elapsedMs: Math.round(performance.now() - start), output,
    });

    try {
      signal.throwIfAborted();
      if (check.argv.length === 0) {
        throw new OciInfrastructureError("A repository check requires an executable");
      }
      const result = await runOci(options, {
        entrypoint: "python3",
        args: ["-I", "-B", "-c", runner, JSON.stringify(check.argv)],
        stdin: archive,
        timeoutMs: check.timeoutMs,
      }, signal);
      signal.throwIfAborted();
      const stdout = result.stdout.toString("utf8");
      if (!stdout.startsWith(READY)) {
        throw new OciInfrastructureError("The repository check could not start in the sandbox");
      }
      const output = stdout.slice(READY.length) + result.stderr.toString("utf8");
      if (result.status === "exit") {
        return record({ status: result.exitCode === 0 ? "pass" : "fail", exitCode: result.exitCode }, output);
      }
      return record({ status: result.status, exitCode: null }, output);
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof OciInfrastructureError)) throw error;
      return record({ status: "infrastructure_error", exitCode: null }, error.message);
    }
  };
}
