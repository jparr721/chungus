import { spawn } from "node:child_process";
import { constants } from "node:os";
import { join } from "node:path";
import type { CheckSpec } from "../config.ts";
import { trimPython } from "../reference/parse.ts";

// A plain check keeps the first and last bytes of its output (failure summaries come at the end), as the
// container runner did, so output never stops a program and memory stays bounded.
const HEAD_OUTPUT_BYTES = 1_048_576;
const TAIL_OUTPUT_BYTES = 15 * 1_048_576;
// An output check is stopped past this much stdout and stderr together, as the GVS5H paper's sample runner does.
const CAPTURE_OUTPUT_BYTES = 64 * 1024;
// After a check's process exits and its group is killed, output still in the pipes is read until they close. Only a
// process outside the group can hold them open longer, so the check stops waiting this long after the exit. Pi's shell
// waits the same 100 ms but starts it again on each new chunk; Chungus keeps it fixed.
const EXIT_OUTPUT_GRACE_MS = 100;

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

type CheckOutcome =
  | { status: "pass" | "fail"; exitCode: number }
  | { status: "timeout" | "infrastructure_error"; exitCode: null };

export type RepoCheckResult = CheckOutcome & { id: string; elapsedMs: number; output: string;
  /** Output checks only: the input, the trimmed expected output and what the program printed (trimmed, or the paper's marker). */
  sample?: { readonly input: string; readonly expected: string; readonly got: string } };

/** The output-check rule. ignoreExitCode is the GVS5H paper's sample rule; without it the program must also exit 0. */
export function outputCheckPasses(captured: { status: "exit" | "timeout" | "output_limit" | "decode_error"; exitCode: number | null; got: string },
  expected: string, ignoreExitCode: boolean): boolean {
  return captured.got === expected && captured.status !== "output_limit" &&
    (ignoreExitCode || (captured.status === "exit" && captured.exitCode === 0));
}

/** Kills a check's process and everything it started, as Pi's killProcessTree does. Windows has no process groups, so
 * taskkill ends the process tree, from System32 so that PATH cannot change which program runs. */
function killTree(pid: number): void {
  if (process.platform === "win32") {
    try {
      const taskkill = spawn(join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"), ["/F", "/T", "/PID", String(pid)],
        { stdio: "ignore", detached: true, windowsHide: true });
      taskkill.once("error", () => {
        // taskkill could not start; nothing else can end the tree.
      });
    } catch {
      // As above.
    }
    return;
  }
  if (process.platform === "darwin") {
    // macOS signals group members one by one, so a killed child can let a waiting shell start its next command.
    // Stopping the group first narrows that window, as Pi does; SIGKILL also ends stopped processes.
    try {
      process.kill(-pid, "SIGSTOP");
    } catch {
      // The kill below still runs.
    }
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return; // The group has already exited.
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // The process has already exited.
    }
  }
}

type Ran =
  | { readonly started: false; readonly reason: string }
  | { readonly started: true; readonly stopped?: "timeout" | "output_limit"; readonly exitCode: number };

/** Runs the check's argv in the folder like Pi's shell runs a command: no shell, the user's environment and, outside
 * Windows, a new process group. stdin carries the input, or is closed without one. Everything the check started is
 * killed when its own process exits, as a container's teardown would, and earlier when the deadline passes, when
 * `receive` refuses more output, or when the signal aborts (which rejects with its reason). */
function run(directory: string, check: CheckSpec, input: Buffer | undefined, signal: AbortSignal,
  receive: (chunk: Buffer, stream: "stdout" | "stderr") => boolean): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const [command, ...args] = check.argv;
    if (command === undefined) {
      resolve({ started: false, reason: "A repository check requires an executable" });
      return;
    }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, { cwd: directory, env: process.env, detached: process.platform !== "win32", windowsHide: true,
        stdio: [input ? "pipe" : "ignore", "pipe", "pipe"] });
    } catch (error) {
      resolve({ started: false, reason: `Could not start ${command}: ${error instanceof Error ? error.message : String(error)}` });
      return;
    }
    let stopped: "timeout" | "output_limit" | "aborted" | undefined;
    let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let settled = false;
    let grace: NodeJS.Timeout | undefined;
    const settle = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      signal.removeEventListener("abort", abort);
      child.stdout?.destroy();
      child.stderr?.destroy();
      outcome();
    };
    const finish = () => settle(() => {
      if (stopped === "aborted") return reject(signal.reason);
      const code = exit?.code ?? 128 + (exit?.signal ? constants.signals[exit.signal] : 0);
      resolve({ started: true, ...(stopped ? { stopped } : {}), exitCode: code });
    });
    const kill = () => {
      if (child.pid !== undefined) killTree(child.pid);
    };
    const stop = (reason: NonNullable<typeof stopped>) => {
      if (stopped) return;
      stopped = reason;
      kill();
      // Past its output limit or cancelled, a check ends with the output it has, whatever still holds the pipes.
      if (exit) finish();
    };
    const timer = check.timeoutMs === undefined ? undefined : setTimeout(() => stop("timeout"), check.timeoutMs);
    const abort = () => stop("aborted");
    signal.addEventListener("abort", abort, { once: true });
    child.on("error", (error) => settle(() => resolve({ started: false, reason: `Could not start ${command}: ${error.message}` })));
    child.on("exit", (code, exitSignal) => {
      exit = { code, signal: exitSignal };
      if (stopped && stopped !== "timeout") return finish();
      clearTimeout(timer);
      if (!stopped) kill();
      // Output already in the pipes is still read, after a timeout too. One more turn of the event loop reads anything
      // that arrived before the grace ends.
      grace = setTimeout(() => setImmediate(finish), EXIT_OUTPUT_GRACE_MS);
    });
    child.on("close", finish);
    for (const name of ["stdout", "stderr"] as const) {
      child[name]?.on("data", (chunk: Buffer) => {
        if ((!stopped || stopped === "timeout") && !receive(chunk, name)) stop("output_limit");
      });
    }
    if (input && child.stdin) {
      child.stdin.on("error", () => {
        // The program may exit without reading its input. Its exit status and output own the result.
      });
      child.stdin.end(input);
    }
  });
}

/** Python's format(value, "g"), as the paper's runner writes its timeout: six significant digits rounded half to even,
 * trailing zeros dropped, and the exponent form below 1e-4 and from 1e6. */
export function pythonG(value: number): string {
  // Twenty-one digits show whether the value lies exactly halfway, which JavaScript's own rounding would round up.
  const [mantissa = "", exponent = "0"] = value.toExponential(20).split("e");
  const digits = mantissa.replace(".", ""), rest = digits.slice(6), half = "5".padEnd(rest.length, "0");
  let kept = Number(digits.slice(0, 6)), power = Number(exponent);
  if (rest > half || (rest === half && kept % 2 === 1)) kept += 1;
  if (kept === 1_000_000) [kept, power] = [100_000, power + 1];
  const significant = String(kept);
  const trim = (text: string) => text.replace(/\.?0*$/, "");
  if (power < -4 || power >= 6) return `${trim(significant[0] + "." + significant.slice(1))}e${power < 0 ? "-" : "+"}${String(Math.abs(power)).padStart(2, "0")}`;
  if (power < 0) return trim("0." + "0".repeat(-power - 1) + significant);
  return trim(significant.slice(0, power + 1) + "." + significant.slice(power + 1));
}

/** The first invalid UTF-8 sequence, in the words of Python's strict utf-8 decoder, which the paper's runner uses. */
export function utf8Error(bytes: Buffer): string | undefined {
  const report = (start: number, end: number, reason: string) => end - start === 1
    ? `'utf-8' codec can't decode byte 0x${bytes[start]!.toString(16).padStart(2, "0")} in position ${start}: ${reason}`
    : `'utf-8' codec can't decode bytes in position ${start}-${end - 1}: ${reason}`;
  for (let start = 0; start < bytes.length;) {
    const lead = bytes[start]!;
    if (lead < 0x80) {
      start += 1;
      continue;
    }
    const length = lead >= 0xc2 && lead <= 0xdf ? 2 : lead >= 0xe0 && lead <= 0xef ? 3 : lead >= 0xf0 && lead <= 0xf4 ? 4 : 0;
    if (!length) return report(start, start + 1, "invalid start byte");
    for (let index = 1; index < length; index++) {
      if (start + index >= bytes.length) return report(start, bytes.length, "unexpected end of data");
      const byte = bytes[start + index]!;
      // The second byte also rules out overlong forms, surrogates and code points above U+10FFFF.
      const [low, high] = index > 1 ? [0x80, 0xbf] : lead === 0xe0 ? [0xa0, 0xbf] : lead === 0xed ? [0x80, 0x9f]
        : lead === 0xf0 ? [0x90, 0xbf] : lead === 0xf4 ? [0x80, 0x8f] : [0x80, 0xbf];
      if (byte < low || byte > high) return report(start, start + index, "invalid continuation byte");
    }
    start += length;
  }
  return undefined;
}

const universalNewlines = (text: string) => text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

/** Runs one check in the project folder. A plain check passes on exit 0. An output check sends `stdin` and passes when
 * the trimmed stdout matches, judging it as the GVS5H paper's sample runner does, markers included. */
export async function runCheck(directory: string, check: CheckSpec, signal: AbortSignal): Promise<RepoCheckResult> {
  const start = performance.now();
  const record = (outcome: CheckOutcome, output: string): RepoCheckResult => ({
    ...outcome, id: check.id, elapsedMs: Math.round(performance.now() - start), output,
  });
  signal.throwIfAborted();

  if (check.stdout === undefined) {
    const output = new RetainedOutput();
    const ran = await run(directory, check, undefined, signal, (chunk) => {
      output.push(chunk);
      return true;
    });
    if (!ran.started) return record({ status: "infrastructure_error", exitCode: null }, ran.reason);
    const text = output.bytes().toString("utf8");
    if (ran.stopped) return record({ status: "timeout", exitCode: null }, text);
    return record({ status: ran.exitCode === 0 ? "pass" : "fail", exitCode: ran.exitCode }, text);
  }

  const stdout: Buffer[] = [], stderr: Buffer[] = [];
  let captured = 0;
  const input = check.stdin ?? "";
  const ran = await run(directory, check, Buffer.from(input, "utf8"), signal, (chunk, stream) => {
    const kept = chunk.subarray(0, CAPTURE_OUTPUT_BYTES - captured);
    (stream === "stdout" ? stdout : stderr).push(kept);
    captured += kept.length;
    return kept.length === chunk.length;
  });
  if (!ran.started) return record({ status: "infrastructure_error", exitCode: null }, ran.reason);
  const out = Buffer.concat(stdout), err = Buffer.concat(stderr);
  const printed = universalNewlines(out.toString("utf8")), errors = universalNewlines(err.toString("utf8"));
  let status: "exit" | "timeout" | "output_limit" | "decode_error" = ran.stopped ?? "exit";
  let got: string;
  if (ran.stopped === "timeout") got = `<timed out (>${pythonG(check.timeoutMs! / 1000)}s)>`;
  else if (ran.stopped === "output_limit") got = "<output limit exceeded>";
  else {
    const error = utf8Error(out) ?? utf8Error(err);
    if (error) {
      status = "decode_error";
      got = `<error: ${error}>`;
    } else {
      got = trimPython(printed);
      if (ran.exitCode !== 0 && !got) got = `<runtime error: ${[...errors].slice(0, 200).join("")}>`;
    }
  }
  const expected = trimPython(check.stdout);
  const passed = outputCheckPasses({ status, exitCode: ran.exitCode, got }, expected, check.ignoreExitCode === true);
  // The recorded output starts stderr on its own line; the model sees `got`, not this.
  const output = printed && errors && !printed.endsWith("\n") ? `${printed}\n${errors}` : printed + errors;
  return { ...record({ status: passed ? "pass" : "fail", exitCode: ran.exitCode }, output), sample: { input, expected, got } };
}
