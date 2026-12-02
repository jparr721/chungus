// Repository checks run in the project folder, the way Pi's shell runs commands. These tests start real processes
// (this Node binary with -e scripts), so they need neither Python nor Docker.
import assert from "node:assert/strict";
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
import { outputCheckPasses, runCheck } from "../src/verification/repository.ts";

const node = (script: string) => [process.execPath, "-e", script];

async function folder(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "chungus-checks-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function check(t: TestContext, spec: Omit<CheckSpec, "id">, signal = AbortSignal.timeout(30_000)) {
  return runCheck(await folder(t), { id: "c1", ...spec }, signal);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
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
  const exit = (exitCode: number, got = "3") => ({ status: "exit" as const, exitCode, got });
  assert.equal(outputCheckPasses(exit(0), "3", false), true);
  assert.equal(outputCheckPasses(exit(1), "3", false), false);
  assert.equal(outputCheckPasses(exit(1), "3", true), true, "the paper's rule: output only");
  assert.equal(outputCheckPasses({ status: "output_limit", exitCode: 0, got: "3" }, "3", true), false);
  assert.equal(outputCheckPasses({ status: "timeout", exitCode: -9, got: "<timed out (>10s)>" }, "3", true), false);
  assert.equal(outputCheckPasses(exit(0, "4"), "3", true), false);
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

test("an output check past its deadline fails with the paper's marker, and its process group is gone", async (t) => {
  const result = await check(t, { argv: node("console.log(process.pid); setInterval(() => {}, 1000)"), stdout: "3", timeoutMs: 300 });
  assert.equal(result.status, "fail");
  assert.equal(result.sample?.got, "<timed out (>0.3s)>");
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
  const fail = await check(t, { argv: node("process.stdout.write('first\\n'); setTimeout(() => { process.stderr.write('second\\n'); process.exitCode = 3; }, 100)") });
  assert.deepEqual({ status: fail.status, exitCode: fail.exitCode, output: fail.output }, { status: "fail", exitCode: 3, output: "first\nsecond\n" });
});

test("a plain check past its deadline times out, and one that cannot start is an infrastructure error", async (t) => {
  const slow = await check(t, { argv: node("console.log('started'); setInterval(() => {}, 1000)"), timeoutMs: 300 });
  assert.deepEqual({ status: slow.status, exitCode: slow.exitCode, output: slow.output }, { status: "timeout", exitCode: null, output: "started\n" });
  const missing = await check(t, { argv: ["chungus-no-such-program", "--version"] });
  assert.equal(missing.status, "infrastructure_error");
  assert.equal(missing.exitCode, null);
  assert.match(missing.output, /chungus-no-such-program/);
  assert.match(missing.output, /ENOENT/);
});

test("a deadline beyond the platform's timer limit is capped rather than firing at once", async (t) => {
  const result = await check(t, { argv: node("setTimeout(() => {}, 200)"), timeoutMs: 2 ** 32 });
  assert.equal(result.status, "pass");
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

test("aborting a check kills its whole process group, grandchildren included", async (t) => {
  const directory = await folder(t);
  const script = "const c = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });" +
    "require('node:fs').writeFileSync('pids', process.pid + ' ' + c.pid + '\\n'); setInterval(() => {}, 1000)";
  const controller = new AbortController();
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
