import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { OciInfrastructureError, runOci } from "../src/verification/oci.ts";
import { createPublicSampleVerifier } from "../src/verification/public-samples.ts";
import { createRepositoryChecker } from "../src/verification/repository.ts";

const imageId = `sha256:${"2".repeat(64)}`;
const image = `docker.io/library/python@sha256:${"1".repeat(64)}`;
const containerId = "3".repeat(64);

async function fakeRuntime(t: TestContext, volumes?: Record<string, unknown>) {
  const directory = await mkdtemp(join(tmpdir(), "chungus-oci-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const runtime = join(directory, "fake-docker");
  const log = join(directory, "calls.jsonl");
  await writeFile(runtime, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const log = ${JSON.stringify(log)};
fs.appendFileSync(log, JSON.stringify({args}) + "\\n");
const [unit, command] = args;
if (unit === "image" && command === "inspect") {
  console.log(${JSON.stringify(JSON.stringify({ Id: imageId, Os: "linux", Config: { Volumes: volumes } }))});
} else if (unit === "container" && command === "create") {
  console.log(${JSON.stringify(containerId)});
} else if (unit === "container" && command === "start") {
  const bytes = fs.readFileSync(0);
  if (bytes.toString() === "wait") {
    setInterval(() => {}, 100);
  } else if (bytes.toString() === "flood") {
    process.stdout.write(Buffer.alloc(2 * 1024 * 1024, 65));
  } else if (bytes.toString().startsWith("repo-")) {
    fs.appendFileSync(log, JSON.stringify({frame: bytes.toString()}) + "\\n");
    const failed = bytes.toString() === "repo-fail";
    const started = bytes.toString() !== "repo-infrastructure";
    if (started) process.stdout.write("CHUNGUS_REPOSITORY_CHECK_STARTED\\ncheck output");
    process.exitCode = started ? (failed ? 7 : 0) : 1;
    fs.writeFileSync(log + ".exitcode", String(process.exitCode));
  } else {
    if (bytes.readUInt32BE(0) !== bytes.length - 4) process.exit(18);
    const frame = JSON.parse(bytes.subarray(4));
    fs.appendFileSync(log, JSON.stringify({frame}) + "\\n");
    if (frame.input === "invalid helper protocol") {
      console.log("invalid");
    } else {
      const values = {
        "matched output": { status: "exit", exitCode: 6, stdout: "ok\\n", stderr: "diagnostic", got: "ok" },
        "timeout": { status: "timeout", exitCode: -9, stdout: "", stderr: "", got: "<timed out (>10s)>" },
        "runtime error": { status: "exit", exitCode: 1, stdout: "", stderr: "error", got: "<runtime error: error>" },
        "output limit": { status: "output_limit", exitCode: -9, stdout: "a", stderr: "", got: "<output limit exceeded>" },
      };
      const result = values[frame.input] ?? { status: "exit", exitCode: 0, stdout: "🙂".repeat(500), stderr: "", got: "🙂".repeat(500) };
      console.log(JSON.stringify(result));
    }
  }
} else if (unit === "container" && command === "inspect") {
  const exitCode = fs.existsSync(log + ".exitcode") ? Number(fs.readFileSync(log + ".exitcode", "utf8")) : 0;
  console.log(JSON.stringify({Status: "exited", Error: "", ExitCode: exitCode}));
} else if (unit !== "container" || command !== "rm") {
  process.exit(6);
}
`, { mode: 0o700 });
  async function readLog(): Promise<({ args: string[] } | { frame: unknown })[]> {
    return (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  }
  return { runtime, readLog };
}

test("verifies only public stdin cases in order and retains first bounded mismatch", async (t) => {
  const { runtime, readLog } = await fakeRuntime(t);
  const verify = createPublicSampleVerifier({ image, runtime });
  const input = "🐙".repeat(700);
  const expected = "💡".repeat(500);
  const code = "print(input())\n";
  const samples = [
    { testtype: "functional", input: "call case", output: "call expected" },
    { testtype: "TestType.STDIN", input: "matched output", output: "\u001cok\u0085" },
    { testtype: "stdin", input, output: expected },
    { testtype: "stdin", input: "timeout", output: "timeout expected" },
    { testtype: "stdin", input: "runtime error", output: "runtime expected" },
    { testtype: "stdin", input: "output limit", output: "<output limit exceeded>" },
  ];
  const result = await verify(code, samples, t.signal);
  assert(result.ran);
  assert.equal(result.passed, 1);
  assert.equal(result.total, 5);
  assert.deepEqual(result.fail, { input: "🐙".repeat(600), expected: "💡".repeat(400), got: "🙂".repeat(400) });
  assert.deepEqual(result.cases.map(({ status, exitCode, passed }) => [status, exitCode, passed]), [
    ["exit", 6, true], ["exit", 0, false], ["timeout", -9, false], ["exit", 1, false], ["output_limit", -9, false],
  ]);
  const log = await readLog();
  assert.deepEqual(log.flatMap((entry) => "frame" in entry ? [entry.frame] : []), [
    { code, input: "matched output" }, { code, input }, { code, input: "timeout" }, { code, input: "runtime error" },
    { code, input: "output limit" },
  ]);
  const creations = log.flatMap((entry) => "args" in entry && entry.args[1] === "create" ? [entry.args] : []);
  assert.equal(new Set(creations.map((args) => args[args.indexOf("--name") + 1])).size, 5);
  const flags = creations[0] ?? [];
  for (const required of [
    "--pull=never", "--network=none", "--read-only", "--user=65532:65532", "--cap-drop=ALL",
    "--security-opt=no-new-privileges=true", "--pids-limit=32", "--memory=256m", "--memory-swap=256m", "--cpus=1",
    "--ulimit=cpu=11:11", "--ulimit=fsize=16777216:16777216", "--log-driver=none", imageId,
  ]) {
    assert(flags.includes(required), `missing ${required}`);
  }
  assert(!flags.some((arg) => arg.startsWith("--mount") || arg.startsWith("--volume") || arg === "-v"));
  assert.equal(log.filter((entry) => "args" in entry && entry.args[1] === "rm").length, 5);
});

test("skips unsupported samples and blank code without touching the runtime", async (t) => {
  const verify = createPublicSampleVerifier({ image, runtime: "/nonexistent/chungus-docker" });
  const tests = [{ testtype: "functional", input: "", output: "" }];
  assert.deepEqual(await verify("print(1)", tests, t.signal), { ran: false });
  assert.deepEqual(await verify("\u001c\n", [{ ...tests[0], testtype: "stdin", input: "", output: "" }], t.signal), { ran: false });
});

test("reports invalid image, missing runtime, image volumes, and malformed verifier output as infrastructure failures", async (t) => {
  const missingRuntime = "/nonexistent/chungus-docker";
  const tests = [{ testtype: "stdin", input: "invalid helper protocol", output: "" }];
  const code = "print(1)";
  const floating = createPublicSampleVerifier({ image: "python:3.12", runtime: missingRuntime });
  await assert.rejects(floating(code, tests, t.signal), /sha256 digest is required/);
  const missing = createPublicSampleVerifier({ image, runtime: missingRuntime });
  await assert.rejects(missing(code, tests, t.signal), OciInfrastructureError);
  const withVolume = await fakeRuntime(t, { "/data": {} });
  await assert.rejects(createPublicSampleVerifier({ image, runtime: withVolume.runtime })(code, tests, t.signal), /declare no volumes/);
  assert.equal((await withVolume.readLog()).length, 1);
  const invalid = await fakeRuntime(t);
  await assert.rejects(createPublicSampleVerifier({ image, runtime: invalid.runtime })(code, tests, t.signal), /malformed JSON/);
  assert.deepEqual((await invalid.readLog()).at(-1), { args: ["container", "rm", "--force", "--volumes", containerId] });
});

test("bounds attached stdout and runtime while cleaning up the container", async (t) => {
  const { runtime, readLog } = await fakeRuntime(t);
  const request = { entrypoint: "python3", args: [], stdin: "flood", timeoutMs: 5_000 };
  const flood = await runOci({ image, runtime }, request, t.signal);
  assert.equal(flood.status, "output_limit");
  assert.equal(flood.stdout.length, 1_048_576);
  const timed = await runOci({ image, runtime }, { ...request, stdin: "wait", timeoutMs: 100 }, t.signal);
  assert.equal(timed.status, "timeout");
  assert.equal((await readLog()).filter((entry) => "args" in entry && entry.args[1] === "rm").length, 2);
});

test("aborting an attached job removes its container before settling", async (t) => {
  const { runtime, readLog } = await fakeRuntime(t);
  const controller = new AbortController();
  const reason = new Error("operator cancelled");
  const run = runOci({ image, runtime }, { entrypoint: "python3", args: [], stdin: "wait", timeoutMs: 10_000 }, controller.signal);
  const rejected = assert.rejects(run, (error: unknown) => error === reason);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const calls = await readLog().catch(() => []);
    if (calls.some((entry) => "args" in entry && entry.args[1] === "start")) break;
    await delay(10);
  }
  assert((await readLog()).some((entry) => "args" in entry && entry.args[1] === "start"));
  controller.abort(reason);
  await rejected;
  assert.deepEqual((await readLog()).at(-1), { args: ["container", "rm", "--force", "--volumes", containerId] });
});

test("classifies the configured repository argv result independently from sandbox setup", async (t) => {
  const { runtime, readLog } = await fakeRuntime(t);
  const run = createRepositoryChecker({ image, runtime });
  const check = { id: "check", argv: ["python", "check.py", "literal;argument"], timeoutMs: 6_000 };
  const passed = await run(Buffer.from("repo-pass"), check, t.signal);
  assert.deepEqual({ ...passed, elapsedMs: 0 }, { id: check.id, status: "pass", exitCode: 0, elapsedMs: 0, output: "check output" });
  const failed = await run(Buffer.from("repo-fail"), check, t.signal);
  assert.deepEqual({ ...failed, elapsedMs: 0 }, { id: check.id, status: "fail", exitCode: 7, elapsedMs: 0, output: "check output" });
  const infrastructure = await run(Buffer.from("repo-infrastructure"), check, t.signal);
  assert.equal(infrastructure.status, "infrastructure_error");
  assert.equal(infrastructure.exitCode, null);
  const log = await readLog();
  const creation = log.flatMap((call) => "args" in call && call.args[1] === "create" ? [call.args] : [])[0];
  assert(creation);
  assert.equal(creation.at(-1), JSON.stringify(check.argv));
  assert(creation.includes("--ulimit=cpu=7:7"));
  assert.deepEqual(log.flatMap((entry) => "frame" in entry ? [entry.frame] : []), [
    "repo-pass", "repo-fail", "repo-infrastructure",
  ]);
});

const realImage = process.env.CHUNGUS_TEST_PYTHON_IMAGE;
test("enforces isolation and preserves Python comparator behavior through real Docker", {
  skip: realImage ? false : "set CHUNGUS_TEST_PYTHON_IMAGE to a preloaded Python 3.12 image digest",
  timeout: 45_000,
}, async (t) => {
  assert(realImage);
  const directory = await mkdtemp(join(tmpdir(), "chungus-isolation-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sentinel = join(directory, "host-only");
  await writeFile(sentinel, "host-only");
  const previous = process.env.CHUNGUS_TEST_HOST_SECRET;
  process.env.CHUNGUS_TEST_HOST_SECRET = "synthetic-host-only-value";
  t.after(() => {
    if (previous === undefined) delete process.env.CHUNGUS_TEST_HOST_SECRET;
    else process.env.CHUNGUS_TEST_HOST_SECRET = previous;
  });
  const verify = createPublicSampleVerifier({ image: realImage, runtime: process.env.CHUNGUS_TEST_OCI_RUNTIME });
  const code = `import os, pathlib, socket, sys, time
data = sys.stdin.buffer.read()
if data == b'probe':
    assert os.getuid() == 65532
    assert not pathlib.Path(${JSON.stringify(sentinel)}).exists()
    assert not pathlib.Path('/mnt/mac' + ${JSON.stringify(sentinel)}).exists()
    assert not pathlib.Path('/var/run/docker.sock').exists()
    assert 'OPENROUTER_API_KEY' not in os.environ
    assert 'CHUNGUS_TEST_HOST_SECRET' not in os.environ
    assert {interface for _, interface in socket.if_nameindex()} == {'lo'}
    try:
        pathlib.Path('/root-write-probe').touch()
    except OSError:
        pass
    else:
        raise RuntimeError('root was writable')
    status = pathlib.Path('/proc/self/status').read_text()
    assert 'NoNewPrivs:\\t1' in status
    assert 'CapEff:\\t0000000000000000' in status
    assert pathlib.Path('/sys/fs/cgroup/memory.max').read_text().strip() == '268435456'
    assert pathlib.Path('/sys/fs/cgroup/pids.max').read_text().strip() == '32'
    assert pathlib.Path('/sys/fs/cgroup/cpu.max').read_text().strip() == '100000 100000'
    print('probe ok')
elif data == b'error':
    raise RuntimeError('sandbox candidate error')
elif data == b'flood':
    sys.stdout.buffer.write(b'a' * 100000)
elif data == b'timeout':
    time.sleep(60)
else:
    sys.stdout.buffer.write(data)
    sys.exit(7)
`;
  const samples = [
    { testtype: "stdin", input: "probe", output: "probe ok" },
    { testtype: "stdin", input: "first\r\n🦀\n", output: "first\n🦀" },
    { testtype: "stdin", input: "error", output: "expected" },
    { testtype: "stdin", input: "flood", output: "expected" },
    { testtype: "stdin", input: "timeout", output: "expected" },
  ];
  const result = await verify(code, samples, t.signal);
  assert(result.ran);
  assert.equal(result.passed, 2, JSON.stringify(result.fail));
  assert.equal(result.total, 5);
  assert.match(result.fail?.got ?? "", /^<runtime error: .*sandbox candidate error/s);
  assert.equal(result.cases[1]?.exitCode, 7);
  assert.equal(result.cases[3]?.status, "output_limit");
  assert.equal(result.cases[4]?.status, "timeout");
});

test("extracts a regular repository archive and refuses archive links inside real Docker", {
  skip: realImage ? false : "set CHUNGUS_TEST_PYTHON_IMAGE to a preloaded Python 3.12 image digest",
  timeout: 15_000,
}, async (t) => {
  assert(realImage);
  const directory = await mkdtemp(join(tmpdir(), "chungus-repository-check-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const tool = promisify(execFile);
  const check = { id: "check", argv: ["python3", "check.py", "literal;argument"], timeoutMs: 5_000 };
  const run = createRepositoryChecker({ image: realImage, runtime: process.env.CHUNGUS_TEST_OCI_RUNTIME });
  await writeFile(join(directory, "check.py"), "import sys; assert sys.argv[1] == 'literal;argument'; print('using snapshot')\n");
  await symlink("/etc/passwd", join(directory, "escape"));
  const files = await tool("tar", ["-cf", "-", "-C", directory, "check.py"], { encoding: "buffer" });
  const checked = await run(files.stdout, check, t.signal);
  assert.equal(checked.status, "pass", checked.output);
  assert.equal(checked.output, "using snapshot\n");
  const links = await tool("tar", ["-cf", "-", "-C", directory, "escape"], { encoding: "buffer" });
  const rejected = await run(links.stdout, check, t.signal);
  assert.equal(rejected.status, "infrastructure_error");
});
