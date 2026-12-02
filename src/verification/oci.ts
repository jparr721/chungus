import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

// Output is never a reason to stop a program. Each stream keeps its first and last bytes
// (the check runner marker is at the start, failure summaries at the end) to bound memory.
const HEAD_OUTPUT_BYTES = 1_048_576;
const TAIL_OUTPUT_BYTES = 15 * 1_048_576;

class RetainedOutput {
  private readonly head: Buffer[] = [];
  private readonly tail: Buffer[] = [];
  private headBytes = 0;
  private tailBytes = 0;
  private omitted = 0;
  push(chunk: Buffer) {
    if (this.headBytes < HEAD_OUTPUT_BYTES) {
      const take = Math.min(HEAD_OUTPUT_BYTES - this.headBytes, chunk.length);
      this.head.push(chunk.subarray(0, take));
      this.headBytes += take;
      chunk = chunk.subarray(take);
    }
    if (!chunk.length) return;
    this.tail.push(chunk);
    this.tailBytes += chunk.length;
    while (this.tailBytes > TAIL_OUTPUT_BYTES) {
      const first = this.tail[0]!, excess = this.tailBytes - TAIL_OUTPUT_BYTES;
      const dropped = Math.min(first.length, excess);
      if (dropped === first.length) this.tail.shift(); else this.tail[0] = first.subarray(dropped);
      this.tailBytes -= dropped;
      this.omitted += dropped;
    }
  }
  bytes(): Buffer {
    return Buffer.concat([...this.head, ...(this.omitted ? [Buffer.from(`\n[... ${this.omitted} bytes of output omitted ...]\n`)] : []), ...this.tail]);
  }
}
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const IMAGE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*@sha256:[0-9a-f]{64}$/;
const CONTAINER_ID = /^[0-9a-f]{64}$/;

/** A streamed input of known length, such as a repository tar. */
export interface RepositoryArchive {
  readonly byteLength: number;
  chunks(): AsyncIterable<Buffer>;
}

export interface OciOptions {
  image: string;
  runtime?: string;
}

export interface OciRequest {
  entrypoint: string;
  args: readonly string[];
  stdin: string | Buffer | RepositoryArchive;
  /** Optional wall-clock deadline; without one the program runs until it exits. */
  timeoutMs?: number;
  /** Optional CPU-time limit, e.g. for contest-style time limits. */
  cpuSeconds?: number;
}

interface Capture {
  stdout: Buffer;
  stderr: Buffer;
}

export type OciResult = Capture & (
  | { status: "exit"; exitCode: number }
  | { status: "timeout" }
);

type CommandResult = OciResult | { status: "launch_error"; error: Error } | { status: "aborted" };

export class OciInfrastructureError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "OciInfrastructureError";
  }
}

function runtimeEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const key of [
    "PATH", "HOME", "USERPROFILE", "DOCKER_CONFIG", "DOCKER_CONTEXT", "DOCKER_HOST",
    "DOCKER_CERT_PATH", "DOCKER_TLS", "DOCKER_TLS_VERIFY",
  ]) {
    const value = process.env[key];
    if (value !== undefined) environment[key] = value;
  }
  return environment;
}

function runCommand(
  runtime: string,
  args: readonly string[],
  stdin: string | Buffer | AsyncIterable<Buffer>,
  timeoutMs: number | undefined,
  signal?: AbortSignal,
): Promise<CommandResult> {
  if (signal?.aborted) return Promise.resolve({ status: "aborted" });
  return new Promise((resolve) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(runtime, args, {
        env: runtimeEnvironment(),
        stdio: ["pipe", "pipe", "pipe"],
        detached: true,
      });
    } catch (error) {
      resolve({ status: "launch_error", error: error instanceof Error ? error : new Error(String(error)) });
      return;
    }
    const stdout = new RetainedOutput();
    const stderr = new RetainedOutput();
    let stopped: "timeout" | "aborted" | undefined;
    let launchError: Error | undefined;
    let inputSettlement = Promise.resolve();

    function stop(reason: NonNullable<typeof stopped>) {
      if (stopped) return;
      stopped = reason;
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) child.kill("SIGKILL");
        }
      }
    }


    const abort = () => stop("aborted");
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => stop("timeout"), timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (error) => { launchError = error; });
    child.stdin.on("error", () => {
      // The runtime may close stdin before consuming the entire pipe. Its exit status owns the result.
    });
    child.on("close", async (code, exitSignal) => {
      await inputSettlement;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      const output = { stdout: stdout.bytes(), stderr: stderr.bytes() };
      if (signal?.aborted || stopped === "aborted") resolve({ status: "aborted" });
      else if (stopped) resolve({ status: stopped, ...output });
      else if (launchError) resolve({ status: "launch_error", error: launchError });
      else if (code !== null) resolve({ status: "exit", exitCode: code, ...output });
      else resolve({ status: "launch_error", error: new Error(`Runtime exited on ${exitSignal}`) });
    });
    if (signal?.aborted) abort();
    if (typeof stdin === "string" || Buffer.isBuffer(stdin)) child.stdin.end(stdin);
    else inputSettlement = pipeline(Readable.from(stdin), child.stdin).catch(error => {
      if (!stopped) {
        launchError = error instanceof Error ? error : new Error("Repository data transfer failed");
        child.kill("SIGKILL");
      }
    });
  });
}

function runtimeResult(result: CommandResult, operation: string, signal?: AbortSignal): OciResult {
  if (result.status === "aborted") {
    signal?.throwIfAborted();
    throw new OciInfrastructureError("The OCI runtime aborted unexpectedly");
  }
  if (result.status === "launch_error") {
    throw new OciInfrastructureError(`Could not launch the OCI runtime to ${operation}`, { cause: result.error });
  }
  return result;
}

function controlOutput(result: CommandResult, operation: string, signal?: AbortSignal): string {
  const received = runtimeResult(result, operation, signal);
  if (received.status !== "exit" || received.exitCode !== 0) {
    throw new OciInfrastructureError(`OCI runtime could not ${operation}`);
  }
  return received.stdout.toString("utf8").trim();
}

function parseControlJson(output: string, operation: string): unknown {
  try {
    return JSON.parse(output);
  } catch (error) {
    throw new OciInfrastructureError(`Invalid OCI runtime response while trying to ${operation}`, { cause: error });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function inspectImage(runtime: string, image: string, signal: AbortSignal): Promise<string> {
  const operation = "inspect the pinned local image";
  const args = ["image", "inspect", "--format", "{{json .}}", image];
  const result = await runCommand(runtime, args, "", undefined, signal);
  const data = parseControlJson(controlOutput(result, operation, signal), operation);
  if (
    !isRecord(data) || typeof data.Id !== "string" || !DIGEST.test(data.Id) || data.Os !== "linux"
    || !isRecord(data.Config)
  ) {
    throw new OciInfrastructureError("The OCI image must be Linux and declare no volumes");
  }
  const volumes = data.Config.Volumes;
  if (volumes !== undefined && volumes !== null && (!isRecord(volumes) || Object.keys(volumes).length > 0)) {
    throw new OciInfrastructureError("The OCI image must be Linux and declare no volumes");
  }
  return data.Id;
}

/** Isolation (no network, read-only image, unprivileged user, no capabilities) without
 * resource ceilings: real builds and test suites need processes, files, memory and CPUs. */
function creationArgs(name: string, image: string, request: OciRequest): string[] {
  const proxies = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "FTP_PROXY", "ALL_PROXY"];
  const cpuSeconds = request.cpuSeconds;
  return [
    "container", "create", "--name", name,
    "--pull=never", "--network=none", "--ipc=none", "--cgroupns=private",
    "--read-only", "--tmpfs=/tmp:rw,exec,nosuid,nodev,mode=1777",
    "--user=65532:65532", "--cap-drop=ALL", "--security-opt=no-new-privileges=true",
    ...(cpuSeconds === undefined ? [] : [`--ulimit=cpu=${cpuSeconds}:${cpuSeconds}`]), "--ulimit=core=0:0",
    "--log-driver=none", "--no-healthcheck", "--init=false", "--restart=no", "--hostname=chungus-sandbox",
    "--workdir=/tmp", "--interactive",
    "--env=HOME=/tmp", "--env=PATH=/usr/local/bin:/usr/bin:/bin", "--env=LANG=C.UTF-8", "--env=LC_ALL=C.UTF-8",
    ...proxies.flatMap((key) => [`--env=${key}=`, `--env=${key.toLowerCase()}=`]),
    `--entrypoint=${request.entrypoint}`, image, ...request.args,
  ];
}

async function inspectExit(runtime: string, id: string, signal: AbortSignal): Promise<number> {
  const operation = "read the isolated program exit status";
  const args = ["container", "inspect", "--format", "{{json .State}}", id];
  const result = await runCommand(runtime, args, "", undefined, signal);
  const state = parseControlJson(controlOutput(result, operation, signal), operation);
  if (
    !isRecord(state) || state.Status !== "exited" || state.Error !== ""
    || typeof state.ExitCode !== "number" || !Number.isSafeInteger(state.ExitCode) || state.ExitCode < 0
  ) {
    throw new OciInfrastructureError("The OCI runtime did not report a completed program");
  }
  return state.ExitCode;
}

async function removeContainer(runtime: string, container: string, allowMissing: boolean): Promise<void> {
  const operation = "remove the isolated container";
  const args = ["container", "rm", "--force", "--volumes", container];
  const result = runtimeResult(await runCommand(runtime, args, "", undefined), operation);
  if (result.status === "exit" && result.exitCode === 0) return;
  if (allowMissing && result.status === "exit" && /no such container/i.test(result.stderr.toString("utf8"))) return;
  throw new OciInfrastructureError(`OCI runtime could not confirm removal of ${container}`);
}

export async function runOci(options: OciOptions, request: OciRequest, signal: AbortSignal): Promise<OciResult> {
  signal.throwIfAborted();
  if (!IMAGE.test(options.image)) {
    throw new OciInfrastructureError("An OCI image reference with a sha256 digest is required");
  }
  if (request.timeoutMs !== undefined && (request.timeoutMs <= 0 || request.timeoutMs > 2_147_483_647 || !Number.isSafeInteger(request.timeoutMs))) {
    throw new OciInfrastructureError("The OCI request requires a valid timeout in milliseconds");
  }
  if (request.cpuSeconds !== undefined && (request.cpuSeconds <= 0 || !Number.isSafeInteger(request.cpuSeconds))) {
    throw new OciInfrastructureError("The OCI request requires a valid CPU limit in seconds");
  }
  let input: string | Buffer | AsyncIterable<Buffer>;
  if (typeof request.stdin === "string" || Buffer.isBuffer(request.stdin)) {
    input = request.stdin;
  } else {
    const archive = request.stdin;
    if (!Number.isSafeInteger(archive.byteLength) || archive.byteLength < 0)
      throw new OciInfrastructureError("Repository archive has an invalid declared length");
    async function* verifiedChunks() {
      let bytes = 0;
      for await (const chunk of archive.chunks()) {
        signal.throwIfAborted();
        bytes += chunk.length;
        if (bytes > archive.byteLength) throw new Error("Repository archive exceeded its declared length");
        yield chunk;
      }
      if (bytes !== archive.byteLength) throw new Error("Repository archive transfer was incomplete");
    }
    input = verifiedChunks();
  }

  const runtime = options.runtime ?? "docker";
  const image = await inspectImage(runtime, options.image, signal);
  const name = `chungus-${randomUUID()}`;
  let id: string | undefined;
  signal.throwIfAborted();
  try {
    const result = await runCommand(runtime, creationArgs(name, image, request), "", undefined, signal);
    const created = controlOutput(result, "create the restricted container", signal);
    if (!CONTAINER_ID.test(created)) {
      throw new OciInfrastructureError("The OCI runtime did not return a container ID");
    }
    id = created;
    if (result.status === "exit" && result.stderr.length > 0) {
      throw new OciInfrastructureError("The OCI runtime issued a warning while applying sandbox limits");
    }

    const args = ["container", "start", "--attach", "--interactive", id];
    const attached = runtimeResult(
      await runCommand(runtime, args, input, request.timeoutMs, signal),
      "execute the isolated program",
      signal,
    );
    if (attached.status !== "exit") return attached;
    const exitCode = await inspectExit(runtime, id, signal);
    if (exitCode !== attached.exitCode) {
      throw new OciInfrastructureError("The OCI client and container disagreed on the program exit status");
    }
    return attached;
  } finally {
    await removeContainer(runtime, id ?? name, id === undefined);
    signal.throwIfAborted();
  }
}
