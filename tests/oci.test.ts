import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { runOci } from "../src/verification/oci.ts";

const image = `local/sandbox@sha256:${"a".repeat(64)}`;
const signal = new AbortController().signal;

/** A stand-in OCI runtime that answers like Docker and records what it was asked to do. */
async function fakeRuntime(t: TestContext, behaviour: { createDelayMs?: number; outputBytes?: number } = {}) {
  const root = await mkdtemp(join(tmpdir(), "chungus-fake-oci-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const log = join(root, "log.jsonl");
  const runtime = join(root, "runtime.mjs");
  await writeFile(runtime, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
const record = (entry) => appendFileSync(${JSON.stringify(log)}, JSON.stringify(entry) + "\\n");
const [scope, action] = args;
if (scope === "image") process.stdout.write(JSON.stringify({ Id: "sha256:" + "c".repeat(64), Os: "linux", Config: {} }));
else if (action === "create") setTimeout(() => { record({ create: args }); process.stdout.write("b".repeat(64)); }, ${behaviour.createDelayMs ?? 0});
else if (action === "start") {
  let bytes = 0;
  process.stdin.on("data", (chunk) => { bytes += chunk.length; });
  process.stdin.on("end", () => { record({ stdinBytes: bytes }); process.stdout.write(${behaviour.outputBytes ?? 0} ? Buffer.alloc(${behaviour.outputBytes ?? 0}, 97) : "ok"); });
} else if (action === "inspect") process.stdout.write(JSON.stringify({ Status: "exited", Error: "", ExitCode: 0 }));
else if (action !== "rm") process.exit(2);
`);
  await chmod(runtime, 0o755);
  const entries = async () => (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  const created = async () => (await entries()).flatMap((entry) => entry.create ? [entry.create as string[]] : []);
  return { runtime, entries, created };
}

test("sandbox keeps isolation but applies no process, file, memory, storage, CPU or CPU-time ceilings", async (t) => {
  const { runtime, created } = await fakeRuntime(t);
  const result = await runOci({ image, runtime }, { entrypoint: "sh", args: ["-c", "true"], stdin: "", timeoutMs: 60_000 }, signal);
  assert.equal(result.status, "exit");
  const [args] = await created();
  assert.ok(args);
  for (const flag of ["--pids-limit", "--memory", "--memory-swap", "--cpus", "--ulimit=nofile", "--ulimit=cpu", "--ulimit=fsize"]) {
    assert.ok(!args.some((arg) => arg.startsWith(flag)), `${flag} must not be imposed`);
  }
  const tmpfs = args.find((arg) => arg.startsWith("--tmpfs=/tmp:"));
  assert.ok(tmpfs && !tmpfs.includes("size="), "the scratch directory is not size-capped");
  for (const flag of ["--network=none", "--read-only", "--cap-drop=ALL", "--user=65532:65532", "--security-opt=no-new-privileges=true"]) {
    assert.ok(args.includes(flag), `${flag} isolation is retained`);
  }
});

test("an explicitly requested CPU-time limit is still applied", async (t) => {
  const { runtime, created } = await fakeRuntime(t);
  await runOci({ image, runtime }, { entrypoint: "sh", args: [], stdin: "", timeoutMs: 10_000, cpuSeconds: 5 }, signal);
  const [args] = await created();
  assert.ok(args?.includes("--ulimit=cpu=5:5"));
});

test("sandbox accepts large and streamed inputs and can run without a timeout", async (t) => {
  const { runtime, entries } = await fakeRuntime(t);
  const large = Buffer.alloc(40 * 1024 * 1024, 1);
  assert.equal((await runOci({ image, runtime }, { entrypoint: "sh", args: [], stdin: large }, signal)).status, "exit");
  const parts = [Buffer.alloc(3 * 1024 * 1024, 2), Buffer.alloc(1024, 3)];
  const byteLength = parts.reduce((total, part) => total + part.length, 0);
  const streamed = { byteLength, async *chunks() { yield* parts; } };
  assert.equal((await runOci({ image, runtime }, { entrypoint: "sh", args: [], stdin: streamed }, signal)).status, "exit");
  const received = (await entries()).flatMap((entry) => typeof entry.stdinBytes === "number" ? [entry.stdinBytes] : []);
  assert.deepEqual(received, [large.length, byteLength]);
});

test("slow container-runtime control commands are waited for, not timed out", async (t) => {
  const { runtime } = await fakeRuntime(t, { createDelayMs: 5_500 });
  assert.equal((await runOci({ image, runtime }, { entrypoint: "sh", args: [], stdin: "" }, signal)).status, "exit");
});

test("a program's large output is kept and never ends the program", async (t) => {
  const { runtime } = await fakeRuntime(t, { outputBytes: 3 * 1024 * 1024 });
  const result = await runOci({ image, runtime }, { entrypoint: "sh", args: [], stdin: "" }, signal);
  assert.equal(result.status, "exit");
  assert.equal(result.stdout.length, 3 * 1024 * 1024);
});
