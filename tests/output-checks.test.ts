// Repository checks run in the project folder, the way Pi's shell runs commands. These tests start real processes
// (this Node binary with -e scripts), so they need neither Python nor Docker.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { parseConfig } from "../src/config.ts";
import type { CheckSpec } from "../src/config.ts";
import { startRepository } from "../src/pi/repository.ts";
import type { PiSession } from "../src/pi/session.ts";
import { outputCheckPasses, pythonG, runCheck, utf8Error } from "../src/verification/repository.ts";

const node = (script: string) => [process.execPath, "-e", script];

async function folder(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "chungus-checks-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function check(t: TestContext, spec: Omit<CheckSpec, "id">, signal = AbortSignal.timeout(30_000)) {
  return runCheck(await folder(t), { id: "c1", ...spec }, signal);
}

/** Whether a process, or for a negative ID any process in that group, is still running. A zombie has exited and only
 * waits for its parent to reap it, which may never happen in a container without an init, so it counts as gone. */
function alive(id: number): boolean {
  return execFileSync("ps", ["-A", "-o", "pid=,pgid=,stat="], { encoding: "utf8" }).trim().split("\n").some((row) => {
    const [pid, pgid, state = ""] = row.trim().split(/\s+/);
    return Number(id < 0 ? pgid : pid) === Math.abs(id) && !state.startsWith("Z");
  });
}

/** Waits until no process is left with this ID (a negative ID names a process group). */
async function gone(pid: number): Promise<boolean> {
  for (let tries = 0; tries < 100; tries++) {
    if (!alive(pid)) return true;
    await delay(50);
  }
  return false;
}

async function waitForFile(path: string): Promise<string> {
  for (let tries = 0; tries < 200; tries++) {
    if (existsSync(path)) {
      const text = await readFile(path, "utf8");
      if (text.endsWith("\n")) return text;
    }
    await delay(25);
  }
  throw new Error(`${path} never appeared`);
}

test("an output check passes on matching trimmed output; exit 0 is required unless ignoreExitCode", () => {
  // Without ignoreExitCode: the strict sample rule (tests/public-samples.test.ts), matching output and a clean exit.
  assert.equal(outputCheckPasses({ status: "exit", exitCode: 0, got: "answer" }, "answer", false), true);
  assert.equal(outputCheckPasses({ status: "exit", exitCode: 1, got: "answer" }, "answer", false), false);
  assert.equal(outputCheckPasses({ status: "timeout", exitCode: -9, got: "answer" }, "answer", false), false);
  assert.equal(outputCheckPasses({ status: "decode_error", exitCode: 0, got: "answer" }, "answer", false), false);
  assert.equal(outputCheckPasses({ status: "output_limit", exitCode: 0, got: "answer" }, "answer", false), false);
  assert.equal(outputCheckPasses({ status: "exit", exitCode: 0, got: "wrong" }, "answer", false), false);
  // With ignoreExitCode: the paper's rule, matching output unless the output limit was hit.
  assert.equal(outputCheckPasses({ status: "exit", exitCode: 1, got: "answer" }, "answer", true), true);
  assert.equal(outputCheckPasses({ status: "output_limit", exitCode: 0, got: "answer" }, "answer", true), false);
  assert.equal(outputCheckPasses({ status: "timeout", exitCode: -9, got: "<timed out (>10s)>" }, "answer", true), false);
  assert.equal(outputCheckPasses({ status: "exit", exitCode: 0, got: "wrong" }, "answer", true), false);
});

test("timeouts are written as Python's format(seconds, 'g') and decoding errors as Python's utf-8 decoder reports them", () => {
  for (const [seconds, text] of [[0.3, "0.3"], [1.5, "1.5"], [10, "10"], [1234.567, "1234.57"], [123456.5, "123456"],
    [1234565, "1.23456e+06"]] as const) assert.equal(pythonG(seconds), text, String(seconds));
  for (const [hex, text] of [
    ["31", undefined],
    ["ff", "'utf-8' codec can't decode byte 0xff in position 0: invalid start byte"],
    ["e282", "'utf-8' codec can't decode bytes in position 0-1: unexpected end of data"],
    ["e241", "'utf-8' codec can't decode byte 0xe2 in position 0: invalid continuation byte"],
    ["eda080", "'utf-8' codec can't decode byte 0xed in position 0: invalid continuation byte"],
  ] as const) assert.equal(utf8Error(Buffer.from(hex, "hex")), text, hex);
});

test("an output check sends its stdin and compares the trimmed output", async (t) => {
  const result = await check(t, { argv: node("process.stdin.pipe(process.stdout)"), stdin: "1 2\n", stdout: " 1 2\n" });
  assert.equal(result.status, "pass");
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.sample, { input: "1 2\n", expected: "1 2", got: "1 2" });
  assert.equal(result.output, "1 2\n");

  const wrong = await check(t, { argv: node("process.stdout.write('4\\r\\n')"), stdout: "3" });
  assert.equal(wrong.status, "fail");
  assert.deepEqual(wrong.sample, { input: "", expected: "3", got: "4" });

  const ignored = await check(t, { argv: node("process.stdout.write('hi')"), stdin: "x".repeat(1_000_000), stdout: "hi" });
  assert.equal(ignored.status, "pass", "a program that never reads its stdin still gets a verdict");
});

test("an output check with the right output and exit 1 passes only with ignoreExitCode", async (t) => {
  const argv = node("process.stdout.write('3\\n'); process.exitCode = 1");
  const paper = await check(t, { argv, stdout: "3", ignoreExitCode: true });
  assert.equal(paper.status, "pass");
  assert.equal(paper.exitCode, 1);
  const strict = await check(t, { argv, stdout: "3" });
  assert.equal(strict.status, "fail");
  assert.equal(strict.exitCode, 1);
  assert.deepEqual(strict.sample, { input: "", expected: "3", got: "3" });
});

test("an output check's recorded output puts stderr on its own line after stdout", async (t) => {
  const result = await check(t, { argv: node("process.stdout.write('3'); process.stderr.write('warning')"), stdout: "3" });
  assert.equal(result.status, "pass");
  assert.equal(result.output, "3\nwarning");
  assert.equal(result.sample?.got, "3");
});

test("an output check past its deadline fails with the paper's marker, and its process group is gone", async (t) => {
  const result = await check(t, { argv: node("console.log(process.pid); setInterval(() => {}, 1000)"), stdout: "3", timeoutMs: 1500 });
  assert.equal(result.status, "fail");
  assert.equal(result.sample?.got, "<timed out (>1.5s)>");
  const pid = Number(result.output.trim());
  assert.ok(pid > 0, result.output);
  assert.ok(await gone(-pid), "the check's process group is killed");
});

test("an output check over 64 KiB of output fails and is stopped", async (t) => {
  const result = await check(t, { argv: node("process.stdout.write('a'.repeat(70_000)); setInterval(() => {}, 1000)"), stdout: "a" });
  assert.equal(result.status, "fail");
  assert.equal(result.sample?.got, "<output limit exceeded>");
  assert.equal(result.output.length, 64 * 1024);
});

test("an output check that fails with no output reports its error output, as the paper's runner does", async (t) => {
  const short = await check(t, { argv: node("process.stderr.write('bad input\\n'); process.exitCode = 2"), stdout: "3" });
  assert.equal(short.status, "fail");
  assert.equal(short.exitCode, 2);
  assert.equal(short.sample?.got, "<runtime error: bad input\n>");
  const long = await check(t, { argv: node("process.stderr.write('é'.repeat(300)); process.exitCode = 1"), stdout: "3" });
  assert.equal(long.sample?.got, `<runtime error: ${"é".repeat(200)}>`, "the first 200 characters");
});

test("an output check whose output is not UTF-8 reports the decoder's error, as the paper's runner does", async (t) => {
  const result = await check(t, { argv: node("process.stdout.write(Buffer.from([0x31, 0xff]))"), stdout: "1" });
  assert.equal(result.status, "fail");
  assert.equal(result.sample?.got, "<error: 'utf-8' codec can't decode byte 0xff in position 1: invalid start byte>");
});

test("a plain check passes on exit 0 and fails on any other exit, keeping its output in order", async (t) => {
  const pass = await check(t, { argv: node("console.log('ok')") });
  assert.deepEqual({ status: pass.status, exitCode: pass.exitCode, output: pass.output }, { status: "pass", exitCode: 0, output: "ok\n" });
  assert.equal("sample" in pass, false);
  const fail = await check(t, { argv: node("process.stdout.write('first\\n'); setTimeout(() => { process.stderr.write('second\\n'); process.exitCode = 3; }, 500)") });
  assert.deepEqual({ status: fail.status, exitCode: fail.exitCode, output: fail.output }, { status: "fail", exitCode: 3, output: "first\nsecond\n" });
});

test("a plain check past its deadline times out, and one that cannot start is an infrastructure error", async (t) => {
  const slow = await check(t, { argv: node("console.log('started'); setInterval(() => {}, 1000)"), timeoutMs: 1500 });
  assert.deepEqual({ status: slow.status, exitCode: slow.exitCode, output: slow.output }, { status: "timeout", exitCode: null, output: "started\n" });
  const missing = await check(t, { argv: ["chungus-no-such-program", "--version"] });
  assert.equal(missing.status, "infrastructure_error");
  assert.equal(missing.exitCode, null);
  assert.match(missing.output, /chungus-no-such-program/);
  assert.match(missing.output, /ENOENT/);
});

test("a check past its deadline keeps the output it wrote before it was killed", async (t) => {
  for (const spec of [{}, { stdout: "3" }]) {
    const directory = await folder(t);
    const started = performance.now();
    const running = runCheck(directory, { id: "c1", timeoutMs: 300, ...spec,
      argv: node("process.stdout.write('late\\n', () => require('node:fs').writeFileSync('written', '')); setInterval(() => {}, 1000)") },
    AbortSignal.timeout(30_000));
    // Hold this event loop until the program has written and its deadline has passed, so the output is still unread
    // in the pipe when the check is killed.
    const pause = new Int32Array(new SharedArrayBuffer(4));
    while ((!existsSync(join(directory, "written")) || performance.now() - started < 600) && performance.now() - started < 20_000) {
      Atomics.wait(pause, 0, 0, 10);
    }
    const result = await running;
    assert.equal(result.status, spec.stdout === undefined ? "timeout" : "fail");
    assert.equal(result.output, "late\n");
  }
});

test("a plain check keeps its first and last output when it prints more than 16 MiB", async (t) => {
  const result = await check(t, { argv: node("process.stdout.write(Buffer.alloc(2 * 1048576, 97)); process.stdout.write(Buffer.alloc(16 * 1048576, 98))") });
  assert.equal(result.status, "pass");
  const marker = "\n[... 2097152 bytes of output omitted ...]\n";
  assert.equal(result.output, "a".repeat(1048576) + marker + "b".repeat(15 * 1048576));
});

test("a check runs in the project folder", async (t) => {
  const directory = await folder(t);
  const result = await runCheck(directory, { id: "c1", argv: node("require('node:fs').writeFileSync('seen', 'yes')") }, AbortSignal.timeout(30_000));
  assert.equal(result.status, "pass");
  assert.equal(await readFile(join(directory, "seen"), "utf8"), "yes");
});

// A background process the check leaves behind still holds the output pipes; it is part of the check, as in a container.
const leavesBackground = (detached: boolean) => "const c = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']," +
  ` { stdio: 'inherit', detached: ${detached} });` +
  "require('node:fs').writeFileSync('pids', process.pid + ' ' + c.pid + '\\n'); c.unref(); console.log('main done')";

test("when a check's own process exits, its process group is killed and the check ends with the output so far", async (t) => {
  for (const spec of [{}, { stdout: "main done" }]) {
    const directory = await folder(t);
    const result = await runCheck(directory, { id: "c1", argv: node(leavesBackground(false)), timeoutMs: 20_000, ...spec }, AbortSignal.timeout(30_000));
    assert.equal(result.status, "pass", JSON.stringify(result));
    assert.equal(result.output, "main done\n");
    assert.ok(result.elapsedMs < 5_000, `the check ended after ${result.elapsedMs} ms`);
    const [child, grandchild] = (await readFile(join(directory, "pids"), "utf8")).trim().split(" ").map(Number);
    assert.ok(await gone(grandchild!), "the background grandchild is killed");
    assert.ok(await gone(-child!), "the check's process group is killed");
  }
});

test("a process outside the check's group that still holds its output does not keep the check running", async (t) => {
  const directory = await folder(t);
  const result = await runCheck(directory, { id: "c1", argv: node(leavesBackground(true)), timeoutMs: 20_000 }, AbortSignal.timeout(30_000));
  const [, escaped] = (await readFile(join(directory, "pids"), "utf8")).trim().split(" ").map(Number);
  t.after(() => { try { process.kill(escaped!, "SIGKILL"); } catch { /* already gone */ } });
  assert.equal(result.status, "pass", JSON.stringify(result));
  assert.equal(result.output, "main done\n");
  assert.ok(result.elapsedMs < 5_000, `the check ended after ${result.elapsedMs} ms`);
});

test("aborting a check kills its whole process group, grandchildren included", async (t) => {
  const directory = await folder(t);
  const script = "const c = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });" +
    "require('node:fs').writeFileSync('pids', process.pid + ' ' + c.pid + '\\n'); setInterval(() => {}, 1000)";
  const controller = new AbortController();
  t.after(() => controller.abort());
  const running = runCheck(directory, { id: "c1", argv: node(script) }, controller.signal);
  const [child, grandchild] = (await waitForFile(join(directory, "pids"))).trim().split(" ").map(Number);
  assert.ok(alive(grandchild!));
  const reason = new Error("stop the check");
  controller.abort(reason);
  await assert.rejects(running, (error) => error === reason);
  assert.ok(await gone(grandchild!), "the grandchild is killed");
  assert.ok(await gone(-child!), "the check's process group is killed");
});

test("a pi-* repository run with sandbox set is refused before any model call, naming the setting and the mode", async (t) => {
  const directory = await folder(t);
  const untouched = new Proxy({}, { get() { throw new Error("The refused run used the Pi session"); } }) as PiSession;
  const config = parseConfig({ sandbox: { image: `local/checks@sha256:${"a".repeat(64)}` } });
  for (const mode of ["pi-standard", "pi-gvs5h", "pi-task-driven", "pi-single-budgeted"] as const) {
    await assert.rejects(startRepository(mode, config, { repo: directory, task: "Fix the value", pi: untouched }),
      new RegExp(`^Error: Setting sandbox is not used by mode ${mode}: repository checks run in the project folder$`));
  }
});
