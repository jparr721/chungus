# One Plugin Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task.

**Goal:** Turn the plugin into one codebase with four modes: `pi-standard`, `pi-gvs5h`, `pi-task-driven` and `pi-single-budgeted`. All four use one role runner, one check mechanism and one run shape. `pi-gvs5h` follows the GVS5H paper (arXiv 2608.26480v2; upstream pinned in `reference/manifest.json`). The paper's LiveCodeBench setup is reachable through general settings.

**Architecture:**
- Phase A builds the shared base inside the repository runner (`src/pi/repository.ts`):
  - per-role tools, temperature and system prompt;
  - a reply file for roles without tools;
  - an output check kind (stdin in, trimmed stdout compared).
- Phase A then moves the paper's loop (today `src/reference/index.ts`) behind ports, so the paper's code is the loop `pi-gvs5h` runs.
- Phase B deletes the five old modes and their code. It adds the per-mode settings refusal and updates the docs.
- Every commit leaves `npm test`, `npm run typecheck` and `npm run build` green.

**Tech Stack:**
- TypeScript on Node, run with `--experimental-strip-types`, tested with `node:test`.
- Pi 1.7.0: the `@earendil-works/pi-agent-core` `Agent`, `@earendil-works/pi-ai` streams, and the faux provider for offline tests.
- Checks run as local processes in the project folder (owner decision, Task 4). The OCI sandbox stays only for the old modes until Task 10.

**Baseline:** `9d52f70` on `TJ/one-chungus-core`. Every line reference below is at that commit, after the System Control map removal and the pilot-script deletion. Tasks 6, 7 and 9 edit `src/pi/repository.ts`, `src/pi/task-driven.ts` and `src/config.ts` at lines the map removal already rewrote. No map code is left to keep. A branch that still has map code must rebase before starting those tasks.

**Commands:**
- Everything: `npm test`, `npm run typecheck`, `npm run build`.
- One file: `node --experimental-strip-types --test tests/X.test.ts`.
- Nothing in this plan runs a real model or Docker. Tests use the faux provider and real local check processes.

---

## Verified facts this plan relies on

1. **Per-role temperature can pass through the existing `streamFn`.**
   - pi-ai declares `StreamOptions.temperature?: number` (`node_modules/@earendil-works/pi-ai/dist/types.d.ts:122`), and `SimpleStreamOptions extends StreamOptions`.
   - `PiSession.stream` is `ModelRegistry["streamSimple"]` (`src/pi/session.ts:22`), so the call at `src/pi/session.ts:240-242` accepts `temperature`.
   - The Agent's `streamFn` options come from its loop config and never carry a temperature. Chungus must add it, and nothing overrides it.
   - The faux provider's `FauxResponseFactory(context, options, state, model)` receives those options (`.../providers/faux.d.ts:36`), so offline tests can assert the temperature.
2. **The current Chungus port of the paper already throws on a provider failure.** `src/run-reference.ts:103` throws "Pi returned no settled reference response". The oracle's `infraExhausted` replies exist only in the parity replay.
3. **The Agent loop never sends `maxTokens`**, and neither did the old direct path (`src/run-reference.ts:79-81`). Nothing changes there.
4. **The workspace needs a Git worktree with a HEAD commit** (`src/pi/workspace.ts:225-233`). A LiveCodeBench folder must therefore be a Git repository with one commit.
5. **`RepositoryArchive` is `{ byteLength, chunks() }`** (`src/pi/workspace.ts:16-19`), and `runOci` streams it (`src/verification/oci.ts:263-280`). A framed archive (header, then input, then tar) needs no change to `oci.ts`.

## Decisions this plan makes (the owner can veto any of them)

- **pi-single-budgeted round meaning.**
  - `maxRounds` counts every session of the single role, the first included. This is Pi's meaning today (`src/pi/repository.ts:312-313`: `rounds = 1` after the first session, loop `while rounds < max`). The raw meaning (`src/run-raw.ts:203-209`: `rounds = 0` after the first call) allowed `max + 1` calls and is deleted with `run-raw.ts`.
  - The default is the paper file's `maxRounds` (10). `DESIGN_ROUNDS` is removed, so the paper's 10 exists once.
  - Task 6 pins this with a test: `maxRounds: 3` gives exactly three sessions and `summary.rounds === 3`.
- **pi-gvs5h's paper roles.**
  - Plan, ideation, manage and the cutoff summary never get tools. Workers and the finalizer get the repository's file tools. On repositories the paper adds nothing else.
  - `roles.<writer>.tools: false` turns the file tools off. That writer then writes the code from its reply to `replyFile`.
- **The solution pi-gvs5h shows its roles** (CURRENT SOLUTION / CURRENT WORK) is the `replyFile` content when `replyFile` is set, and the candidate patch otherwise.
- **The paper's verifier step** runs when a worker wrote and the run has checks. The verdict comes from the repository checks through the paper's feedback format. The format for a failing *plain* check (no stdout comparison) is our addition, kept as data next to the paper's.
- **The raw controls' repair wording is not kept.** On the four modes, `pi-single-budgeted` uses its own repair prompt (`src/pi/repository.ts:316-320`). Output checks now add `sample: {input, expected, got}` to the check list that prompt already includes.
- **pi-task-driven's planner says "Use one to twelve tasks"** (`src/pi/task-driven.ts:101`). This is not the paper's limit, and nothing enforces it. It stays as written, so pi-task-driven's default prompt does not change (see Open question 8).

## Target layout (after Phase B)

```text
src/
  config.ts             four modes; roles, replyFile, output-check fields; no bestOfN/publicSamplePolicy/DESIGN_ROUNDS
  modes.ts              (new, Task 11) settings each mode reads, roles each mode runs, refusal
  application.ts        one dispatch: startRepository
  gvs5h/                (renamed from src/reference/ in Task 10)
    protocol.json       every paper prompt, temperature, limit, task string, feedback template, strict-format rule
    protocol.ts         typed view of protocol.json
    prompts.ts          renders protocol.json templates into requests
    parse.ts            paper parsers (sections, bullets, CODE rule, feedback)
    loop.ts             (new, Task 5) runGvs5h(input, ports): the paper loop, pure
    types.ts
  pi/
    session.ts          the one role runner: tools optional, temperature optional, returns text + stop reason
    repository.ts       the four modes on one run shape; pi-gvs5h = runGvs5h with repository ports
    task-driven.ts      scheduler; tool-less reply protocol moved here from run-raw.ts (Task 9)
  verification/
    repository.ts       one check runner: plain checks and output checks
deleted: src/run-reference.ts, src/run-raw.ts, src/run-best-of-n.ts,
         src/verification/public-samples.ts, src/verification/python-sample-worker.ts
```

## Order and parallelism

| Wave | Tasks | Can run in parallel? | Shared files |
|---|---|---|---|
| A1 | 1, 2, 3 | Yes, all three | none |
| A2 | 4 (after 1), 5 (after 3), 6 (after 1, 2) | Yes, all three | none |
| A3 | 7 (after 4, 5, 6) | No | `src/pi/repository.ts` |
| A4 | 8 (after 7), 9 (after 7) | Yes, both | none (8 is tests and configs only) |
| B1 | 10 (gated; see Step 0) | No | many |
| B2 | 11 (after 10, gated) | No | `src/config.ts`, `src/application.ts` |
| B3 | 12 (after 11) | No | docs |

Phase B is gated on the benchmark follow-up plan (Open question 3). Phase A changes no default behaviour of `pi-standard`, `pi-task-driven` or `pi-single-budgeted`, and the five old modes keep working through it.

---

## Phase A — the shared base

### Task 1: Settings for roles, replyFile and output checks

**Parallel group:** A1 (with Tasks 2 and 3). **Depends on:** nothing.

**Files:**
- Modify: `src/config.ts:9-14` (`CheckSpec`), `:88-108` (`Config`), `:171-180` (role-key regex), `:263-288` (`parseRepository`), `:290-310` (`parseConfig`)
- Test: `tests/config.test.ts`

**Step 1: Write the failing tests** (append to `tests/config.test.ts`)

```ts
test("roles, replyFile and output checks parse", () => {
  const config = parseConfig({
    replyFile: "solution.py",
    roles: { standard: { tools: false, temperature: 0.2, systemPrompt: "Solve." }, "worker:1": { temperature: null } },
    repo: { checks: [
      { id: "sample-1", argv: ["python3", "solution.py"], stdin: "1 2\n", stdout: "3\n", ignoreExitCode: true, timeoutMs: 10_000 },
      { id: "empty", argv: ["python3", "solution.py"], stdout: "" },
    ] },
  });
  assert.equal(config.replyFile, "solution.py");
  assert.deepEqual(config.roles, { standard: { tools: false, temperature: 0.2, systemPrompt: "Solve." }, "worker:1": { temperature: null } });
  assert.deepEqual(config.repo?.checks, [
    { id: "sample-1", argv: ["python3", "solution.py"], timeoutMs: 10_000, stdout: "3\n", stdin: "1 2\n", ignoreExitCode: true },
    { id: "empty", argv: ["python3", "solution.py"], stdout: "" },
  ]);
  assert.deepEqual(settingsForRole(config.roles, "worker:1"), { temperature: null });
  assert.deepEqual(settingsForRole(config.roles, "standard:repair-2"), { tools: false, temperature: 0.2, systemPrompt: "Solve." });
  assert.equal(settingsForRole(config.roles, "planner"), undefined);
});

test("output-check fields need stdout", () => {
  assert.throws(() => parseConfig({ repo: { checks: [{ id: "a", argv: ["x"], stdin: "1" }] } }), /check.stdin requires check.stdout/);
  assert.throws(() => parseConfig({ repo: { checks: [{ id: "a", argv: ["x"], ignoreExitCode: true }] } }), /check.ignoreExitCode requires check.stdout/);
  assert.throws(() => parseConfig({ repo: { checks: [{ id: "a", argv: ["x"], stdout: 3 }] } }), /check.stdout must be a string/);
});

test("roles refuse unknown fields, bad temperatures and bad names; replyFile is one checkout path", () => {
  assert.throws(() => parseConfig({ roles: { standard: { model: "x" } } }), /Unknown roles.standard field model/);
  assert.throws(() => parseConfig({ roles: { standard: { temperature: 3 } } }), /roles.standard.temperature must be a finite number from 0 through 2/);
  assert.throws(() => parseConfig({ roles: { "Bad Role": {} } }), /Invalid role Bad Role/);
  assert.throws(() => parseConfig({ replyFile: "../x.py" }), /replyFile must contain checkout-relative paths/);
  assert.throws(() => parseConfig({ replyFile: "" }), /replyFile must be a nonempty string/);
});
```

Add `settingsForRole` to the import from `../src/config.ts`.

**Step 2: Run them and confirm they fail**

Run: `node --experimental-strip-types --test tests/config.test.ts`
Expected: FAIL. `Unknown config field replyFile`, and `settingsForRole` is not exported.

**Step 3: Implement** in `src/config.ts`

Add to `CheckSpec` (after line 13):

```ts
  /** Output check: passes when the program's stdout, trimmed like Python's str.strip(), equals this, trimmed. */
  readonly stdout?: string;
  /** Output check: sent to the program's stdin. Default empty. */
  readonly stdin?: string;
  /** Output check: pass on matching output whatever the exit code (the GVS5H paper's sample rule). Default false. */
  readonly ignoreExitCode?: boolean;
```

Add after `ModelPolicy` (line 40):

```ts
export interface RoleSettings {
  /** false: the role runs without file tools. A role that writes then writes the code in its reply to replyFile. */
  readonly tools?: boolean;
  /** Sampling temperature sent to the provider. null sends none, overriding a mode default such as the paper's. */
  readonly temperature?: number | null;
  /** Replaces the mode's system prompt for this role. */
  readonly systemPrompt?: string;
}

/** A role key: a role (`worker`) or one role instance (`worker:2`). Shared by models.roles and roles. */
const ROLE_KEY = /^[a-z][a-z0-9_-]*(?::[a-z0-9_-]+)?$/;

/** Per-role settings, looked up like models.roles: the exact role, then its prefix. */
export function settingsForRole(roles: Config["roles"], role: string): RoleSettings | undefined {
  return roles?.[role] ?? roles?.[role.split(":", 1)[0]!];
}
```

Add to `Config` (after `models`, line 99):

```ts
  readonly roles?: Readonly<Record<string, RoleSettings>>;
  /** Checkout-relative file that a role without tools writes the code in its reply to.
   * pi-gvs5h also shows it to its roles as the current solution. */
  readonly replyFile?: string;
```

Replace the regex at line 175 with `ROLE_KEY.test(role)`. Add the parser:

```ts
function parseRoles(input: unknown): Readonly<Record<string, RoleSettings>> {
  return Object.fromEntries(Object.entries(record(input, "roles")).map(([role, value]) => {
    if (!ROLE_KEY.test(role)) throw new Error(`Invalid role ${role}`);
    const row = keys(value, `roles.${role}`, ["tools", "temperature", "systemPrompt"]);
    return [role, {
      ...(row.tools === undefined ? {} : { tools: boolean(row.tools, `roles.${role}.tools`) }),
      ...(row.temperature === undefined ? {} : { temperature: row.temperature === null ? null : number(row.temperature, `roles.${role}.temperature`, 0, 2) }),
      ...(row.systemPrompt === undefined ? {} : { systemPrompt: requiredText(row.systemPrompt, `roles.${role}.systemPrompt`) }),
    } satisfies RoleSettings];
  }));
}

function anyText(value: unknown, label: string): string {
  if (typeof value !== "string") throw new Error(`${label} must be a string`);
  return value;
}
```

In `parseRepository`, replace lines 269-273:

```ts
    const check = keys(value, "check", ["id", "argv", "timeoutMs", "stdin", "stdout", "ignoreExitCode"]);
    const argv = strings(check.argv, "check.argv");
    if (!argv.length || argv.some((part) => part.includes("\0"))) throw new Error("check.argv must contain a command and usable arguments");
    const timeoutMs = optionalDeadline(check.timeoutMs, "check.timeoutMs");
    const stdout = check.stdout === undefined ? undefined : anyText(check.stdout, "check.stdout");
    if (stdout === undefined && check.stdin !== undefined) throw new Error("check.stdin requires check.stdout");
    if (stdout === undefined && check.ignoreExitCode !== undefined) throw new Error("check.ignoreExitCode requires check.stdout");
    return { id: requiredText(check.id, "check.id"), argv, ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(stdout === undefined ? {} : { stdout,
        ...(check.stdin === undefined ? {} : { stdin: anyText(check.stdin, "check.stdin") }),
        ...(check.ignoreExitCode === undefined ? {} : { ignoreExitCode: boolean(check.ignoreExitCode, "check.ignoreExitCode") }) }) };
```

In `parseConfig`:
- Add `"roles"` and `"replyFile"` to the key list at line 291.
- Add:

```ts
    ...(row.roles === undefined ? {} : { roles: parseRoles(row.roles) }),
    ...(row.replyFile === undefined ? {} : { replyFile: repositoryPaths([requiredText(row.replyFile, "replyFile")], "replyFile")[0]! }),
```

**Step 4: Run them and confirm they pass**

Run: `node --experimental-strip-types --test tests/config.test.ts` → PASS.
Then `npm test && npm run typecheck` → PASS. No other code reads the new fields yet.

**Step 5: Commit**

```bash
git add src/config.ts tests/config.test.ts
git commit -m "config: per-role tools, temperature and system prompt, replyFile, output checks"
```

---

### Task 2: One role runner — temperature, optional tools, reply with stop reason

**Parallel group:** A1. **Depends on:** nothing.

**Files:**
- Modify: `src/pi/session.ts:49-61` (input and `RunRole`), `:189-193` (system prompt), `:240-242` (stream options), `:250-253` (receipt), `:265-266` (recorder), `:290-296` (return)
- Modify: `src/pi/repository.ts:242-245` (call site keeps returning the trimmed string)
- Modify: the tests that read `createPiRoleRunner(...)`'s return value (`grep -n "createPiRoleRunner" tests/*.ts`; at least `tests/tool-call-recording.test.ts:130-231`, `tests/pi.integration.test.ts`)
- Create: `tests/role-runner.test.ts`

**Step 1: Write the failing test** (`tests/role-runner.test.ts`)

```ts
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import type { Context, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { parseConfig } from "../src/config.ts";
import { startRun } from "../src/run.ts";
import { createPiRoleRunner, createPiSession } from "../src/pi/session.ts";
import type { RoleSessionInput } from "../src/pi/session.ts";

async function setup(t: TestContext) {
  const provider = "role-runner-fixture";
  const faux = fauxProvider({ provider, models: [{ id: "model" }] });
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null,
    allowModelNetwork: false, refreshOnCreate: false });
  runtime.registerNativeProvider(faux.provider);
  const registry = new ModelRegistry(runtime);
  const output = await mkdtemp(join(tmpdir(), "chungus-role-runner-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  return { faux, pi: createPiSession(registry, registry.find(provider, "model")!, "off"), output };
}

function systemText(context: Context): string {
  return context.messages.flatMap((message) => message.role === "system" ? [String(message.content)] : []).join("\n");
}

test("a role without tools sees exactly its system prompt; temperature reaches the provider; the stop reason comes back", async (t) => {
  const { faux, pi, output } = await setup(t);
  const seen: { context: Context; options: SimpleStreamOptions | undefined }[] = [];
  faux.setResponses([(context, options) => { seen.push({ context, options }); return fauxAssistantMessage("  partial\n", { stopReason: "length" }); }]);
  const input = (signal: AbortSignal): RoleSessionInput =>
    ({ role: "worker:1", cwd: output, prompt: "Solve", systemPrompt: "Paper system.", instructions: [], tools: [], signal, temperature: 0.3 });
  const run = await startRun("pi-standard", parseConfig({ output }), {}, async (context) => createPiRoleRunner(pi, context)(input(context.signal)));
  const outcome = await run.result;
  assert.equal(outcome.state, "completed");
  assert.deepEqual(outcome.summary, { text: "  partial\n", stopReason: "length" });
  assert.equal(seen[0]!.options?.temperature, 0.3);
  assert.equal(systemText(seen[0]!.context), "Paper system.");
});

test("without a temperature none is sent; a role with tools keeps the repository instructions", async (t) => {
  const { faux, pi, output } = await setup(t);
  const seen: { context: Context; options: SimpleStreamOptions | undefined }[] = [];
  faux.setResponses([(context, options) => { seen.push({ context, options }); return fauxAssistantMessage("done"); }]);
  // Any one tool will do: copy the tool shape tests/tool-call-recording.test.ts builds for its sessions.
  const tools = [noopTool];
  const run = await startRun("pi-standard", parseConfig({ output }), {}, async (context) =>
    createPiRoleRunner(pi, context)({ role: "standard", cwd: output, prompt: "Go", instructions: [], tools, signal: context.signal }));
  await run.result;
  assert.equal(seen[0]!.options && "temperature" in seen[0]!.options, false);
  assert.match(systemText(seen[0]!.context), /Use the supplied repository tools and checkout-relative paths/);
});
```

Before relying on `systemText`, check how Pi places the system prompt in `TranscriptContext`. `tests/features-harness.ts:66-73` shows Pi puts it on `system` messages. If the text is in `context.systemPrompt` instead, read that.

**Step 2: Run it and confirm it fails**

Run: `node --experimental-strip-types --test tests/role-runner.test.ts`
Expected: FAIL. `temperature` is not in `RoleSessionInput`, the summary is the string `"partial"`, and the system text includes the repository instructions.

**Step 3: Implement** in `src/pi/session.ts`

```ts
export interface RoleSessionInput {
  // ...existing fields (lines 50-58)...
  /** Sampling temperature sent to the provider. Unset sends none: the provider default. */
  readonly temperature?: number;
}

export interface RoleReply {
  /** The final assistant message's text parts, untrimmed. */
  readonly text: string;
  readonly stopReason: "stop" | "length" | "toolUse";
}

export type RunRole = (input: RoleSessionInput) => Promise<RoleReply>;
```

- System prompt (lines 189-193): append `repositoryInstructions` only when the role has tools.

```ts
    const systemPrompt = [
      input.systemPrompt ?? "You are a repository coding assistant. Complete the task and verify the changes when possible.",
      ...(input.tools.length ? [repositoryInstructions] : []),
      ...input.instructions,
    ].map(portable).join("\n\n");
```

- Stream options (line 240):

```ts
              const stream = selected.stream(model, projected, { ...options, signal,
                ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
                ...(disableRetries || input.projectContext ? { maxRetries: 0 } : {}),
                ...(changed ? { disableContinuation: true } : {}) });
```

- Receipt (line 250): add `...(input.temperature === undefined ? {} : { temperature: input.temperature }),` before `transportFailure`.
- Recorder (lines 117-118 and 265-266): add `temperature: number | null` to the offered fields, and pass `temperature: input.temperature ?? null`.
- Return (line 296):

```ts
      return { text: reply.content.flatMap((content) => content.type === "text" ? [content.text] : []).join(""),
        stopReason: reply.stopReason };
```

TypeScript narrows `reply.stopReason` after the `error`/`aborted` check at line 291. If it does not, add an explicit guard that throws on any other value.

In `src/pi/repository.ts`, the `call()` behaviour does not change yet. Replace lines 242-245:

```ts
      const reply = await runRole({ role, cwd: workspace.directory, prompt, instructions, tools, signal, systemPrompt, projectContext, thinkingLevel });
      signal.throwIfAborted();
      const text = reply.text.trim();
      lastModelReply = { role, replySha256: sha256(text) };
      return text;
```

Update the tests that used the returned string to read `.text.trim()`.

**Step 4: Run and confirm it passes**

Run: `node --experimental-strip-types --test tests/role-runner.test.ts` → PASS.
Then `npm test && npm run typecheck` → PASS. Every existing role has tools, so no default prompt changes.

**Step 5: Commit**

```bash
git add src/pi/session.ts src/pi/repository.ts tests/role-runner.test.ts tests/tool-call-recording.test.ts tests/pi.integration.test.ts
git commit -m "session: one role runner with optional tools and temperature, returning text and stop reason"
```

---

### Task 3: The paper protocol as data

**Parallel group:** A1. **Depends on:** nothing.

All paper text, temperatures, limits, task strings and feedback templates move into the protocol file. The `.ts` files keep only assembly logic. Bytes do not change, and `tests/reference-parity.test.ts` proves it.

**Files:**
- Modify: `src/reference/gvs5h-v2.json` (grows; renamed in Task 10)
- Modify: `src/reference/prompts.ts:8-170`, `src/reference/index.ts:48-49` and `:213-224, 242`, `src/reference/parse.ts:132-144`
- Create: `tests/protocol-data.test.ts`

**Step 1: Write the failing test** (`tests/protocol-data.test.ts`)

```ts
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { protocol } from "../src/reference/protocol.ts";

const code = async () => (await Promise.all(["prompts.ts", "index.ts", "parse.ts"].map((name) =>
  readFile(new URL(`../src/reference/${name}`, import.meta.url), "utf8")))).join("\n");

test("every paper prompt, task string and feedback text lives in the protocol file", async () => {
  const source = await code();
  for (const text of [protocol.prompts.solver, protocol.prompts.plan, protocol.prompts.ideation, protocol.prompts.manage,
    protocol.prompts.worker, protocol.prompts.cutoff, protocol.tasks.implement, protocol.tasks.repair, protocol.tasks.finalize,
    protocol.summaries.worker, protocol.summaries.cutoff, protocol.feedback.passed, protocol.feedback.failed]) {
    assert.ok(!source.includes(text.slice(0, 40)), `still in code: ${text.slice(0, 40)}`);
  }
  assert.doesNotMatch(source, /,\s*0\.[234]\)|temperature:\s*0\./, "a temperature literal is still in code");
});

test("the paper's per-role temperatures and limits", () => {
  assert.deepEqual(Object.fromEntries(Object.entries(protocol.roles).map(([role, { temperature }]) => [role, temperature])),
    { single: 0.2, primary_plan: 0.3, ideation: 0.4, primary_manage: 0.2, worker: 0.2, finalize: 0.2, cutoff_summary: 0.2 });
  assert.deepEqual(Object.entries(protocol.roles).flatMap(([role, { writes }]) => writes ? [role] : []), ["single", "worker", "finalize"]);
  assert.deepEqual(protocol.feedback.crop, { input: 600, expected: 400, got: 400 });
});
```

**Step 2: Run it and confirm it fails**

Run: `node --experimental-strip-types --test tests/protocol-data.test.ts`
Expected: FAIL, because `protocol.prompts` is undefined.

**Step 3: Implement**

Extend `src/reference/gvs5h-v2.json`. Keep its existing keys and add the following. Copy each string byte for byte; the cited lines are the source.

```jsonc
{
  "roles": {
    "single":         { "temperature": 0.2, "writes": true },
    "primary_plan":   { "temperature": 0.3, "strictSections": ["PLAN", "TASKS"] },
    "ideation":       { "temperature": 0.4, "strictSections": ["NOTES", "NEXT"] },
    "primary_manage": { "temperature": 0.2, "strictSections": ["STATUS", "NEXT", "TASKS"] },
    "worker":         { "temperature": 0.2, "writes": true },
    "finalize":       { "temperature": 0.2, "writes": true },
    "cutoff_summary": { "temperature": 0.2 }
  },
  "prompts": {
    "solver":   "<prompts.ts:9-12 SOLVER_SYSTEM>",
    "plan":     "<prompts.ts:24-29>",
    "ideation": "<prompts.ts:32-38>",
    "manage":   "<prompts.ts:41-60>",
    "worker":   "You are a WORKER subagent, {solver} <rest of prompts.ts:64-75>",
    "cutoff":   "<prompts.ts:78-81>",
    "formatRule": "\n\nTHE FORMAT IS MANDATORY AND YOUR REPLY IS PARSED BY A PROGRAM. Begin your reply with the literal line '### {first}'{rest}. Write nothing before the first header and nothing outside these sections. Do NOT solve the problem and do NOT write code -- a later worker does that. A reply without these exact header lines is discarded.",
    "formatRuleNext": ", then the literal line '### {header}'",
    "formatStarter": "<prompts.ts:15-16>",
    "formatStdin": "<prompts.ts:18-21>"
  },
  "user": {
    "codeQuestion": "### Question\n{question}\n\n",
    "codeStarter": "### Format: {format}\n```python\n{starter}\n```\n\n",
    "codeStdin": "### Format: {format}\n\n",
    "ideation": "PROBLEM:\n{problem}\n\nPLAN:\n{plan}",
    "manage": "PROBLEM:\n{problem}\n\nCURRENT SOLUTION:\n{solution}\n\nNOTES:\n{notes}\n\nCURRENT TASK LIST:\n{tasks}\n\nLATEST WORKER RESULT: {summary}\n\nPROPOSED NEW STEPS:\n{proposals}",
    "worker": "PROBLEM:\n{problem}\n\nPLAN:\n{plan}\n\nNOTES:\n{notes}\n\nCURRENT WORK:\n{solution}\n\nYOUR TASK: {goal}",
    "cutoff": "TASK: {task}\n\nCUT-OFF ATTEMPT:\n{attempt}",
    "cutoffOmitted": "\n...[middle omitted]...\n"
  },
  "empty": { "solution": "(none yet)", "list": "(none)", "digest": "(the cut-off attempt could not be summarized)" },
  "tasks": {
    "implement": "<index.ts:48>",
    "repair": "<index.ts:49>",
    "assigned": "Complete this task: {task}",
    "finalize": "Produce the DEFINITIVE final solution now, using all notes and current work."
  },
  "summaries": {
    "ideation": "ideation complete",
    "worker": "worker reported '{status}' on: {topic}. {notes}",
    "cutoff": "worker EXCEEDED THE TOKEN LIMIT and was cut off before finishing task: {topic}. No complete solution was produced -- the approach was too long to finish in one call, so prefer a simpler or different approach next. Summary of its partial thinking: {digest}"
  },
  "feedback": {
    "crop": { "input": 600, "expected": 400, "got": 400 },
    "passed": "[SAMPLE TESTS: PASSED all {total} public samples -- the solution looks correct.] ",
    "failed": "[SAMPLE TESTS: FAILED -- passed {passed}/{total}. The current solution is WRONG. First failing case: input={input} expected={expected} got={got}. Fix the bug or, if this approach keeps failing, switch to a DIFFERENT approach.] ",
    "failedCheck": "[CHECKS: FAILED -- passed {passed}/{total}. The current solution is WRONG. First failing check: {check}. Its output ends: {got}. Fix the bug or, if this approach keeps failing, switch to a DIFFERENT approach.] ",
    "failedCheckNote": "failedCheck is a Chungus addition for repository checks without a stdout comparison; it is not from the paper."
  }
}
```

- `"summary"` keeps `taskChars` and `notesChars`.
- `feedback.crop` holds the sample-failure crops that `src/verification/public-samples.ts:101` applies today. Task 7 reads them from here.

In `prompts.ts`, delete the constants at lines 8-81. Render from data with one helper:

```ts
const { prompts, roles, user, empty, tasks } = protocol;
type PaperRole = keyof typeof roles;

/** Replace {name} placeholders in a protocol template in one pass; inserted values are never re-scanned. */
export function fill(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{(\w+)\}/g, (match, name: string) => values[name] ?? match);
}

function formatRule(sections: readonly string[]): string {
  const [first, ...rest] = sections;
  return fill(prompts.formatRule, { first: first!, rest: rest.map((header) => fill(prompts.formatRuleNext, { header })).join("") });
}

function request(role: ReferenceRole, system: string, userText: string): ReferenceRequest {
  const kind = role.split(":", 1)[0] as PaperRole;
  return { role, messages: [{ role: "system", content: system }, { role: "user", content: userText }], temperature: roles[kind].temperature };
}

function system(kind: PaperRole, base: string, strict: boolean): string {
  const sections = (roles[kind] as { strictSections?: readonly string[] }).strictSections;
  return base + (strict && sections ? formatRule(sections) : "");
}
```

- Rewrite `singleRequest`, `planRequest`, `ideationRequest`, `manageRequest`, `workerRequest`, `cutoffRequest` and `buildCodePrompt` with `fill`.
- The worker system prompt is `fill(prompts.worker, { solver: prompts.solver })`.
- In `index.ts`:
  - `IMPLEMENT_TASK`/`REPAIR_TASK` become `protocol.tasks.implement` and `protocol.tasks.repair`.
  - The summaries at lines 213-224 become `fill(protocol.summaries.worker | cutoff, …)`.
  - `"ideation complete"` (line 242) becomes `protocol.summaries.ideation`.
- In `parse.ts:132-144`, `sampleFeedback` renders `protocol.feedback.passed`/`failed` with `pythonRepr` values.

**Step 4: Run and confirm it passes**

Run: `node --experimental-strip-types --test tests/protocol-data.test.ts tests/reference-parity.test.ts` → PASS (29/29 parity cases unchanged).
Then `npm test && npm run typecheck` → PASS.

**Step 5: Commit**

```bash
git add src/reference tests/protocol-data.test.ts
git commit -m "gvs5h: every paper prompt, temperature, task string and feedback text as protocol data"
```

---

### Task 4: Checks run in the project folder, and output checks

**Owner decision (2026-12-02, 03:49):** "Where should Chungus run those checks?" The owner answered "In the project folder: run directly in your folder, the same way Pi's shell runs commands. No Docker needed. In the benchmark this is the task's container." The paper does the same: it runs its sample tests as a plain subprocess. This task replaces the container check runner for repository runs with one local runner, and adds output checks to it. The container code (`oci.ts`, `public-samples.ts`, `python-sample-worker.ts`) stays only for the old modes until Task 10 deletes it.

**Parallel group:** A2 (with Tasks 5 and 6). **Depends on:** Task 1.

**Files:**
- Rewrite: `src/verification/repository.ts`, as one local check runner (`runCheck`) plus the pass rule (`outputCheckPasses`).
- Modify: `src/pi/repository.ts`:
  - `:65-66`: no sandbox is needed, and the "require a configured OCI sandbox" refusal is deleted;
  - `:124-137`: checks run in `workspace.directory`, not on an archive;
  - `:207-208`: the model's check tool also runs in the folder;
  - `sandbox` set in a `pi-*` mode is refused, because nothing reads it.
- Modify: `src/pi/workspace.ts`. Delete `archive()` and `RepositoryArchive` if nothing else uses them.
- Modify: `tests/features-harness.ts` and the tests that used the stand-in OCI runtime for repository checks. The fixture's check becomes a real script committed in the fixture repo, which reads `src/value.txt` and exits 0 on `value=GOOD`.
- Create: `tests/output-checks.test.ts`.

**Behaviour.** `runCheck(directory, check, signal): Promise<RepoCheckResult>`:
- **How it spawns.** It spawns `check.argv` directly, with no shell, in `directory`, with `process.env` (as Pi's shell tool does), in a new process group. On timeout or abort it kills the whole group.
- **Plain check** (no `stdout`):
  - stdin is closed;
  - stdout and stderr are recorded together, in order;
  - exit 0 means `pass`, any other exit means `fail` with that `exitCode`;
  - if `timeoutMs` passes first, the result is `timeout`;
  - if the program can't start (ENOENT, EACCES), the result is `infrastructure_error`, and its output says what failed.
- **Output check** (`stdout` set):
  - `check.stdin ?? ""` is written to stdin, then stdin is closed;
  - stdout and stderr are read separately;
  - the pass rule is `outputCheckPasses` below;
  - the result carries `sample: { input, expected, got }`.
  - The markers come from the old sample worker (`python-sample-worker.ts:36-82`), so the paper's feedback stays byte for byte the same:
    - a check that runs past its own deadline is a `fail` with `got` = `<timed out (>{seconds:g}s)>`;
    - output over 64 KiB is `<output limit exceeded>`;
    - stdout that isn't UTF-8 is `<error: …>` (status `decode_error`);
    - a non-zero exit with empty stdout is `<runtime error: first 200 chars of stderr>`.
- **Output size.** The recorded `output` keeps today's limit. Read what `runOci` caps and keep the same number.
- **Leftover files.** A check may leave files in the folder, as a command in Pi's shell would. Chungus records candidates from the folder as it is and cleans nothing up. Rollback restores tracked state as it does today.

```ts
/** The output-check rule. ignoreExitCode is the GVS5H paper's sample rule; without it the program must also exit 0. */
export function outputCheckPasses(captured: { status: "exit" | "timeout" | "output_limit" | "decode_error"; exitCode: number | null; got: string },
  expected: string, ignoreExitCode: boolean): boolean {
  return captured.got === expected && captured.status !== "output_limit" &&
    (ignoreExitCode || (captured.status === "exit" && captured.exitCode === 0));
}
```

`expected` is `trimPython(check.stdout)`, Python's `str.strip()` from `src/reference/parse.ts`. `got` is trimmed the same way.

**Step 1: Write the failing tests.** They use real processes, through `process.execPath` with `-e` scripts, so they need neither Python nor Docker:
1. **The pass rule** (pure), with the six cases from `sampleMatches` (`public-samples.ts:66-68`).
2. **Output passes.** An echo program given `stdin: "1 2\n"` and `stdout: " 1 2\n"` passes, and `sample` is `{ input: "1 2\n", expected: "1 2", got: "1 2" }`.
3. **Exit code.** The right output with exit 1 passes with `ignoreExitCode: true` and fails without it.
4. **Timeout.** An output check that never ends, with `timeoutMs: 300`, fails with `got` = `<timed out (>0.3s)>`, and its process group is gone afterwards.
5. **Output limit.** An output check that prints more than 64 KiB fails with `<output limit exceeded>`.
6. **Runtime error.** An output check that throws, with empty stdout, gets `got` = `<runtime error: …>`.
7. **Plain checks.**
   - exit 0 gives `pass`;
   - exit 3 gives `fail` with `exitCode: 3`, and its output is recorded;
   - a check that never ends gives `timeout`;
   - a missing executable gives `infrastructure_error`.
8. **It runs in the folder.** A check that writes `./seen` creates it in `directory`.
9. **Abort.** Aborting the signal kills the process group, including a grandchild.
10. **Repository refusal.** A `pi-*` repository run with `sandbox` set is refused before any model call, with a message that names `sandbox` and the mode.

**Step 2:** Run `node --experimental-strip-types --test tests/output-checks.test.ts`. Expect it to fail, because `runCheck` and `outputCheckPasses` don't exist yet.

**Step 3: Implement** as described, then update the features harness and the tests that used the stand-in OCI runtime for repository checks. `tests/oci.test.ts` and the public-sample tests stay until Task 10, because the old modes still use the container.

**Step 4:** Run `npm test && npm run typecheck && npm run build`, which must pass. Then run `grep -rn "createRepositoryChecker\|RepositoryArchive\|configured OCI sandbox" src tests extensions`, which should print nothing.

**Step 5: Commit**

```bash
git commit -m "checks: run in the project folder like Pi's shell, with output checks (stdin in, trimmed stdout compared)"
```

---

### Task 5: The paper loop behind ports

**Parallel group:** A2. **Depends on:** Task 3.

**Files:**
- Create: `src/reference/loop.ts`
- Modify: `src/reference/index.ts:104-108` (`classify` moves), `:165-291` (the gvs5h-v2 branch delegates to `runGvs5h`)
- Modify: `tests/reference-parity.test.ts:92-201` (the 25 gvs5h cases and the cancellation test drive `runGvs5h`; the 4 single cases stay on `runReference` until Task 8)

**Step 1: Retarget the parity test** (this is the failing test)

In `tests/reference-parity.test.ts`:
- Import `runGvs5h`, `classify` from `../src/reference/loop.ts` and `buildCodePrompt` from `../src/reference/prompts.ts`.
- Split the loop at line 92: `oracle.cases.filter(({ mode }) => mode === "gvs5h-v2")` gets the new body, and the single cases keep the current body.

```ts
for (const fixture of oracle.cases.filter(({ mode }) => mode === "gvs5h-v2")) {
  test("upstream GVS5H parity / " + fixture.id, async () => {
    const { expected, model, maxRounds, strictFormat, task } = fixture;
    const stdin = task.publicSamples.filter(({ testtype }) => testtype.toLowerCase().includes("stdin"));
    // A problem without stdin samples has no checks, so the paper's no-op verifier call ({ran: false}) never happens.
    const ran = expected.verifications.filter(({ result }) => result.ran);
    const verifications = ran.values();
    const replies = fixture.replies.values();
    const requests = expected.requests.values();
    const checkpoints: ReferenceCheckpoint[] = [];
    let file = "";
    let made = 0;
    const failsAt = fixture.replies.findIndex(({ infraExhausted }) => infraExhausted);
    const run = runGvs5h({ problem: buildCodePrompt(task), model, maxRounds, strictFormat, hasChecks: stdin.length > 0 }, {
      async call(request) {
        const reply = replies.next().value;
        const expectedRequest = requests.next().value;
        assert.ok(reply && expectedRequest, "unexpected request");
        assert.deepEqual({ ...request, model }, expectedRequest);
        assert.equal(reply.role, request.role);
        made += 1;
        // Chungus ends the run on a provider failure (src/run-reference.ts:103 today); the paper continues with an empty reply.
        if (reply.infraExhausted) throw new Error("provider failed");
        return { text: reply.text, finishReason: reply.finishReason ?? null };
      },
      async settle(_role, code) { const changed = Boolean(code) && code !== file; if (code) file = code; return changed; },
      async solution() { return file; },
      async verify() {
        const verification = verifications.next().value;
        assert.ok(verification, "unexpected verification");
        assert.equal(file.replace(/\r\n?/g, "\n"), verification.candidate);
        const { result } = verification;
        assert.ok(result.ran);
        const samples = { ran: true as const, passed: result.passed, total: result.total, fail: result.fail };
        assert.equal(sampleFeedback(samples), verification.feedback);
        return samples;
      },
      checkpoint(checkpoint) { checkpoints.push(checkpoint); },
    });
    if (failsAt >= 0) {
      await assert.rejects(run, /provider failed/);
      assert.equal(made, failsAt + 1, "requests up to the failing call match upstream");
      return;
    }
    const result = await run;
    // ...the existing assertions from lines 129-187, with these changes:
    //  - submission = extractSubmission(file ? "```python\n" + file.replace(/\r\n?/g, "\n") + "\n```" : "");
    //  - statusClass = classify(submission, result.truncatedCalls);
    //  - the last verification compares with ran.at(-1)?.result ?? null;
    //  - expected snapshots drop each `_run_samples` transition whose verification did not run.
  });
}
```

For the last bullet, number the `_run_samples` transitions in order against `expected.verifications`, and skip those whose `result.ran` is false. Only the `unsupported` case has one. That call never reaches the model and leaves the ledger unchanged.

Retarget the cancellation test (line 195) the same way.

**Step 2: Run it and confirm it fails**

Run: `node --experimental-strip-types --test tests/reference-parity.test.ts`
Expected: FAIL, because `../src/reference/loop.ts` does not exist.

**Step 3: Implement** `src/reference/loop.ts`

Move lines 165-291 of `index.ts` here, without the single branch and without `infraExhausted`:

```ts
import { crop, extractPython, MAX_NOTES_CHARS, MAX_PLAN_CHARS, parseBullets, parseSections, sampleFeedback,
  serializeTasks, stripCode, stripThink, trimPython } from "./parse.ts";
import type { Task } from "./parse.ts";
import { fill } from "./prompts.ts";
import { protocol } from "./protocol.ts";
import { cutoffRequest, ideationRequest, manageRequest, planRequest, useStrictFormat, workerRequest } from "./prompts.ts";
import type { ReferenceCheckpoint, ReferencePhase, ReferenceRequest, SampleResult, V2Ledger } from "./types.ts";

export type Gvs5hReason = "done" | "repeat" | "no_next_task" | "round_limit";

export interface Gvs5hInput {
  readonly problem: string;
  /** Worker rounds; unset is the paper's protocol.maxRounds. */
  readonly maxRounds?: number;
  /** The model id that strict-format detection reads (protocol.strictFormat). */
  readonly model?: string;
  readonly strictFormat?: "auto" | "0" | "1" | boolean;
  /** Whether checks verify the candidate. Without checks the paper's verifier step never runs. */
  readonly hasChecks: boolean;
  readonly signal?: AbortSignal;
}

export interface Gvs5hReply {
  readonly text: string;
  /** "length" marks a reply cut off at the token limit. */
  readonly finishReason: string | null;
}

export interface Gvs5hPorts {
  /** One role call. A provider failure throws; the run then ends as an infrastructure failure. */
  call(request: ReferenceRequest, signal: AbortSignal): Promise<Gvs5hReply>;
  /** After a worker or finalizer reply: save `code` (the paper's CODE rule; "" when the reply had none)
   * and record the candidate. Resolves true when the candidate changed. */
  settle(role: string, code: string, signal: AbortSignal): Promise<boolean>;
  /** The current solution the roles are shown. */
  solution(): Promise<string>;
  /** Verify the current candidate. Called only when `hasChecks` and the worker wrote. */
  verify(signal: AbortSignal): Promise<SampleResult>;
  checkpoint?(checkpoint: ReferenceCheckpoint): void | Promise<void>;
}

export interface Gvs5hResult {
  readonly reason: Gvs5hReason;
  readonly rounds: number;
  readonly ledger: V2Ledger;
  readonly candidateRevision: number;
  readonly verification: ReferenceCheckpoint["verification"];
  readonly finishReason: string | null;
  readonly nCalls: number;
  readonly truncatedCalls: number;
}

/** upstream run_bench.py _classify_status. Its "infra" class is a Chungus run state (infra_error), not a result. */
export function classify(submission: string, truncatedCalls: number): "ok" | "truncated" | "empty_stop" {
  if (trimPython(submission)) return "ok";
  return truncatedCalls ? "truncated" : "empty_stop";
}

export async function runGvs5h(input: Gvs5hInput, ports: Gvs5hPorts): Promise<Gvs5hResult> {
  const signal = input.signal ?? new AbortController().signal;
  signal.throwIfAborted();
  const maxRounds = input.maxRounds ?? protocol.maxRounds;
  // generate(): ports.call, counting calls and "length" stops (index.ts:124-133, without infraExhausted)
  // checkpoint(), mark(), manage(), managerDecision(), initialTasks(), readText(): as in index.ts
  let ledger: V2Ledger = { "task.md": input.problem, "plan.md": "", "tasks.json": "", "notes.md": "",
    "solution.py": await ports.solution(), "answer.md": "" };
  // ...
  async function worker(task: { readonly id: number; readonly desc: string } | null) {
    const request = workerRequest({ problem: input.problem, plan: readText(ledger["plan.md"]), notes: readText(ledger["notes.md"]),
      solution: readText(ledger["solution.py"]), task });
    const { text, finishReason } = await generate(request);
    const sections = parseSections(text);
    const code = extractPython(sections.get("CODE") ?? "") || extractPython(text);
    const changed = await ports.settle(request.role, code, signal);
    signal.throwIfAborted();
    const solution = await ports.solution();
    if (solution !== ledger["solution.py"]) {
      candidateRevision += 1;
      ledger = { ...ledger, "solution.py": solution };
    }
    // notes, mark(request.role), next, summary and the cutoff step: index.ts:208-224, with protocol templates
    return { next, summary, wrote: Boolean(code) || changed };
  }
  // the plan/ideation/manage/worker sequence of index.ts:228-269, with the verify step:
  //   if (wrote && input.hasChecks) { samples = await ports.verify(signal); verification = { candidateRevision, result: samples }; await mark("verify"); }
  // return { reason, rounds, ledger, candidateRevision, verification, finishReason, nCalls, truncatedCalls };
}
```

How this matches the paper:
- `solution()` reflects `settle()`: in-memory in the parity test, the reply file or the patch in production. The paper's rule "code && code !== ledger" is therefore exactly "the shown solution changed".
- `wrote` keeps the paper's `Boolean(code)`, so an identical write is verified again (the `identical-write` case).

`managerDecision`, `initialTasks` and `readText` move from `index.ts` into `loop.ts`.

`index.ts`'s gvs5h-v2 branch then delegates. It keeps its old infra flag so the old mode's tests stay unchanged until Task 10:

```ts
  let file = "";
  const publicSamples = input.publicSamples ?? [];
  const loop = await runGvs5h({ problem, maxRounds, model: input.model, strictFormat: input.strictFormat,
    hasChecks: publicSamples.some(({ testtype }) => testtype.toLowerCase().includes("stdin")), signal }, {
    async call(request) { const reply = await generate(request); return { text: reply.text, finishReason: reply.finishReason ?? null }; },
    async settle(_role, code) { const changed = Boolean(code) && code !== file; if (code) file = code; return changed; },
    async solution() { return file; },
    verify: (s) => ports.verify(readText(file), publicSamples, s),
    checkpoint: ports.checkpoint,
  });
  const code = readText(loop.ledger["solution.py"]);
  const raw = code ? "```python\n" + code + "\n```" : "";
  const submission = extractSubmission(raw);
  return { mode: input.mode, raw, submission, candidate: loop.ledger["solution.py"], ledger: loop.ledger, reason: loop.reason,
    rounds: loop.rounds, finishReason: loop.finishReason, nCalls: loop.nCalls, truncatedCalls: loop.truncatedCalls,
    verification: loop.verification, candidateRevision: loop.candidateRevision,
    statusClass: !trimPython(code) && infraExhausted ? "infra" : classify(submission, loop.truncatedCalls) };
```

**Step 4: Run and confirm it passes**

Run: `node --experimental-strip-types --test tests/reference-parity.test.ts tests/reference-run.test.ts` → PASS.
- 27 cases are asserted in full.
- `infra-exhausted` is asserted up to its failing call.
- `single-infra` still runs through `runReference`.

Then `npm test && npm run typecheck` → PASS.

**Step 5: Commit**

```bash
git add src/reference tests/reference-parity.test.ts
git commit -m "gvs5h: the paper loop as runGvs5h(input, ports); parity retargeted at it"
```

---

### Task 6: Role settings and replyFile in the repository runner; one round meaning

**Parallel group:** A2. **Depends on:** Tasks 1 and 2.

**Files:**
- Modify: `src/pi/repository.ts:6` (import), `:60-69` (start refusal), `:187-252` (`call()` takes a `RoleCall`), `:264-294` (scaffold call sites, mechanical), `:308-326` (standard and single-budgeted through `standard()`), `:335-336` (entry route), `:346` (task-driven port, mechanical)
- Modify: `src/config.ts:80-81, 91-93` (delete `DESIGN_ROUNDS` and update the comment), `src/run-raw.ts:4, 24, 204` (use `protocol.maxRounds`)
- Modify: `tests/features-harness.ts:35-41, 144-160` (`settings` option; record each request's system text and temperature)
- Create: `tests/reply-file.test.ts`

**Step 1: Extend the harness and write the failing tests**

`tests/features-harness.ts`:
- Add `readonly settings?: Record<string, unknown>` to `RunOptions`, and spread it into the `parseConfig({...})` input at line 152.
- Change the faux factory at lines 148-151 to `(context, options) => { recorded.push({ messages, tools, system: systemText(context.messages), temperature: options?.temperature }); ... }`.
- Add `system: string; temperature: number | undefined` to `Request`.

`tests/reply-file.test.ts`:

```ts
import assert from "node:assert/strict";
import test from "node:test";
import { featureFixture, say, write } from "./features-harness.ts";
import { protocol } from "../src/reference/protocol.ts";

const fixture = await featureFixture();
const toolless = { replyFile: "src/value.txt", roles: { standard: { tools: false, temperature: 0.2, systemPrompt: "Solve." } } };

test("pi-standard: a role without tools writes the last fenced block of its reply to replyFile", async () => {
  const run = await fixture.run("pi-standard", { settings: toolless }, [say("Here:\n```\nvalue=GOOD\n```")]);
  assert.equal(run.result.state, "completed", JSON.stringify(run.summary));
  assert.deepEqual(run.requests[0]!.tools, []);
  assert.equal(run.requests[0]!.system, "Solve.");
  assert.equal(run.requests[0]!.temperature, 0.2);
  assert.match(run.patch, /\+value=GOOD/);
});

test("a writing role without tools and without replyFile is refused before any model call", async () => {
  await assert.rejects(fixture.run("pi-standard", { settings: { roles: { standard: { tools: false } } } }, []),
    /roles.standard.tools false needs replyFile in mode pi-standard/);
});

test("replyFile with a writing role that has tools is refused", async () => {
  await assert.rejects(fixture.run("pi-standard", { settings: { replyFile: "src/value.txt" } }, []),
    /replyFile is not used by mode pi-standard while every writing role has tools/);
});

test("pi-single-budgeted: maxRounds counts every session of the single role, the first included", async () => {
  const bad = (n: number) => [write(`value=BAD${n}\n`), say(`Attempt ${n}`)];
  const run = await fixture.run("pi-single-budgeted", { checks: true, maxRounds: 3 }, [...bad(1), ...bad(2), ...bad(3)]);
  assert.deepEqual(run.roles, ["standard", "standard:repair-2", "standard:repair-3"]);
  assert.equal(run.summary.rounds, 3);
  assert.equal(run.summary.termination, "single_budgeted_incomplete");
  assert.equal(run.unused, 0);
});

test("pi-single-budgeted: without maxRounds the paper's round count applies", async () => {
  const steps = Array.from({ length: protocol.maxRounds }, (_, i) => [write(`value=BAD${i}\n`), say(`Attempt ${i}`)]).flat();
  const run = await fixture.run("pi-single-budgeted", { checks: true }, steps);
  assert.equal(run.summary.rounds, protocol.maxRounds);
  assert.equal(run.unused, 0);
});
```

**Step 2: Run them and confirm they fail**

Run: `node --experimental-strip-types --test tests/reply-file.test.ts`
Expected: FAIL. The role still has tools, the system prompt is the default and nothing is refused. The two round tests should already pass, which documents that Pi's meaning is kept.

**Step 3: Implement** in `src/pi/repository.ts`

```ts
import { extractSubmission } from "../reference/parse.ts";
import { protocol } from "../reference/protocol.ts";
import { defaultRepoPolicy, settingsForRole } from "../config.ts";

/** The roles that change the checkout in each mode. A writing role without tools writes its reply's code to replyFile. */
const writingRoles: Readonly<Record<RepositoryMode, readonly string[]>> = {
  "pi-standard": ["standard"], "pi-single-budgeted": ["standard"],
  "pi-gvs5h": ["worker", "finalizer"],                // Task 7: ["worker", "finalize"]
  "pi-task-driven": ["worker", "finalizer", "standard"],
};

function checkReplySettings(mode: RepositoryMode, config: Config): void {
  const toolless = writingRoles[mode].filter((role) => settingsForRole(config.roles, role)?.tools === false);
  if (toolless.length && !config.replyFile) throw new Error(`roles.${toolless[0]}.tools false needs replyFile in mode ${mode}`);
  if (config.replyFile && mode !== "pi-gvs5h" && !toolless.length) {
    throw new Error(`replyFile is not used by mode ${mode} while every writing role has tools`);
  }
  // Task 9 removes this line when pi-task-driven gains its tool-less reply protocol.
  if (mode === "pi-task-driven" && toolless.length) throw new Error("pi-task-driven does not yet run writing roles without tools");
}
```

Call `checkReplySettings(mode, config)` in `startRepository` right after line 64, before any work starts.

`call()` (lines 187-252) takes one object:

```ts
  interface RoleCall {
    readonly role: string;
    readonly prompt: string;
    /** The tools the mode gives the role; roles.<role>.tools false turns them off. */
    readonly tools: "none" | "read" | "write";
    readonly systemPrompt?: string;
    /** The mode's default; roles.<role>.temperature replaces it, and null removes it. */
    readonly temperature?: number;
    readonly focus?: string;
  }

  async function call({ role, prompt, tools: access, systemPrompt, temperature, focus }: RoleCall): Promise<RoleReply> {
    const own = settingsForRole(config.roles, role);
    const offered = own?.tools === false ? "none" : access;
    // ...lines 188-194 unchanged...
    const tools = offered === "none" ? [] : repositoryTools(workspace, offered === "write", /* lines 195-218 unchanged */);
    // ...lines 219-241 unchanged...
    const chosen = own?.temperature === undefined ? temperature : own.temperature ?? undefined;
    const reply = await runRole({ role, cwd: workspace.directory, prompt, instructions, tools, signal,
      systemPrompt: own?.systemPrompt ?? systemPrompt, projectContext, thinkingLevel, ...(chosen === undefined ? {} : { temperature: chosen }) });
    signal.throwIfAborted();
    lastModelReply = { role, replySha256: sha256(reply.text.trim()) };
    return reply;
  }

  const toolless = (role: string) => settingsForRole(config.roles, role)?.tools === false;

  /** One session of the single role. Without tools, the reply's last fenced block becomes replyFile. */
  async function standard(role: string, prompt: string): Promise<string> {
    const reply = await call({ role, prompt, tools: "write" });
    if (toolless(role)) {
      const code = extractSubmission(reply.text);
      if (code) await workspace.write(config.replyFile!, code);
    }
    await checkCandidate(role);
    return reply.text.trim();
  }
```

- Lines 309-310 become `let reply = await standard("standard", task);`.
- Lines 318-321 become `reply = await standard(role, ...)`, and the following `checkCandidate` is removed.
- Lines 335-336 become `await standard("standard", task);`.
- Lines 313 and 282 use `config.maxRounds ?? protocol.maxRounds`.
- Scaffold and task-driven call sites change mechanically:
  - `call(r, p, false, host)` becomes `(await call({ role: r, prompt: p, tools: "read", systemPrompt: host })).text.trim()`.
  - The writable calls use `tools: "write"`.
  - Line 346 passes `focus`.

Elsewhere:
- In `src/config.ts`, delete lines 80-81. Change the comment at lines 91-92 to: "Unset: pi-task-driven runs until every task is settled; pi-gvs5h and pi-single-budgeted use the paper's protocol.maxRounds."
- In `src/run-raw.ts`, replace `DESIGN_ROUNDS` with `protocol.maxRounds` (import from `./reference/protocol.ts`).

**Step 4: Run and confirm it passes**

Run: `node --experimental-strip-types --test tests/reply-file.test.ts` → PASS.
Then `npm test && npm run typecheck` → PASS. With no settings, every role keeps its tools and default prompt, so no default changes.
Then `grep -rn "DESIGN_ROUNDS" src tests` → no output.

**Step 5: Commit**

```bash
git add src/pi/repository.ts src/config.ts src/run-raw.ts tests/features-harness.ts tests/reply-file.test.ts
git commit -m "repository: per-role tools, temperature and system prompt; replyFile for tool-less roles; one round meaning"
```

---

### Task 7: pi-gvs5h runs the paper loop

**Sequential.** **Depends on:** Tasks 4, 5 and 6.

**Files:**
- Modify: `src/pi/repository.ts`:
  - delete `field` and `parseGvs5hTasks` (41-53), `modelContext` and `acceptNotes` (255-261), and the plan/notes/tasks state at 99-101 and 121;
  - replace `scaffold()` (263-298) with `paper()`;
  - line 362 calls `paper()`;
  - add `sample` to the check views at 319 and 341-342;
  - `writingRoles["pi-gvs5h"]` becomes `["worker", "finalize"]`.
- Modify tests that scripted the old JSON pi-gvs5h:
  - `tests/application.test.ts:170-172`;
  - `tests/tool-call-recording.test.ts:289-298`;
  - `tests/features-checks.test.ts:47-56` (todo → skip "pi-gvs5h follows the paper; it has no rollback"), `:75-87` (rewrite with paper replies), `:89-92` (todo → skip);
  - `tests/features-decisions.test.ts:80-83` (todo → skip);
  - `tests/features-context.test.ts:63-66, 128-131, 222-225` (todo → skip);
  - `tests/repository-limits.test.ts:10, 14-20` (delete the `parseGvs5hTasks` test).
- Create: `tests/gvs5h-repository.test.ts`

**Step 1: Write the failing tests** (`tests/gvs5h-repository.test.ts`)

```ts
import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { featureFixture, say, write } from "./features-harness.ts";
import { protocol } from "../src/reference/protocol.ts";

const fixture = await featureFixture();
const plan = say("### PLAN\nSet the value.\n### TASKS\n- Set value=GOOD");
const ideas = say("### NOTES\n- **Value:** one file holds it\n### NEXT\n- Write value=GOOD");
const manage = (status: "continue" | "done", next = "Set value=GOOD") =>
  say(`### STATUS\n${status}\n### NEXT\n${status === "done" ? "" : next}\n### TASKS\n- [${status === "done" ? "done" : "todo"}] Set value=GOOD`);
const workerReply = say("### CODE\n```python\nprint(1)\n```\n### NOTES\n- **Value:** set\n### NEXT\nnone\n### STATUS\nsolved");

test("pi-gvs5h runs the paper's roles: advisors without tools at the paper's temperatures, workers with file tools", async () => {
  const run = await fixture.run("pi-gvs5h", {}, [plan, ideas, manage("continue"), write("value=GOOD\n"), workerReply, manage("done")]);
  assert.deepEqual(run.roles, ["primary_plan", "ideation", "primary_manage", "worker:1", "primary_manage"]);
  assert.deepEqual(run.requests.map(({ tools }) => tools.length > 0), [false, false, false, true, true, false]);
  assert.deepEqual(run.requests.map(({ temperature }) => temperature), [0.3, 0.4, 0.2, 0.2, 0.2, 0.2]);
  assert.equal(run.requests[0]!.system, protocol.prompts.plan);
  assert.equal(run.summary.termination, "manager_done_unverified");
  assert.match(run.patch, /\+value=GOOD/);
});

test("a failing check overrides the manager's done", async () => {
  const run = await fixture.run("pi-gvs5h", { checks: true }, [plan, ideas, manage("continue"), write("value=BAD\n"), workerReply,
    manage("done"), write("value=GOOD\n"), workerReply, manage("done")]);
  assert.deepEqual(run.roles.filter((role) => role.startsWith("worker:")), ["worker:1", "worker:2"]);
  assert.match(run.prompt("primary_manage") ?? "", /LATEST WORKER RESULT: ideation complete/);
  assert.match(run.last("primary_manage")?.prompt ?? "", /\[SAMPLE TESTS: PASSED all 1 public samples/);
  assert.equal(run.summary.termination, "manager_done");
});

test("a worker reply cut off for length gets the paper's summary step, without tools", async () => {
  const cut = fauxAssistantMessage("### CODE\n```python\nprint(", { stopReason: "length" });
  const run = await fixture.run("pi-gvs5h", { maxRounds: 1 }, [plan, ideas, manage("continue"), cut, say("It tried X."),
    manage("continue", "Try Y"), write("value=GOOD\n"), workerReply]);
  assert.deepEqual(run.roles, ["primary_plan", "ideation", "primary_manage", "worker:1", "cutoff_summary", "primary_manage", "finalize"]);
  assert.deepEqual(run.requests[4]!.tools, []);
  assert.match(run.requests[5]!.prompt, /worker EXCEEDED THE TOKEN LIMIT/);
  assert.equal(run.summary.termination, "round_limit");
});

test("with replyFile and tool-less writers, the CODE section becomes the file and is shown as the current solution", async () => {
  const settings = { replyFile: "src/value.txt", roles: { worker: { tools: false }, finalize: { tools: false } } };
  const code = say("### CODE\n```python\nvalue=GOOD\n```\n### NOTES\n- **Value:** set\n### NEXT\nnone\n### STATUS\nsolved");
  const run = await fixture.run("pi-gvs5h", { settings }, [plan, ideas, manage("continue"), code, manage("done")]);
  assert.deepEqual(run.requests[3]!.tools, []);
  assert.match(run.requests[4]!.prompt, /CURRENT SOLUTION:\nvalue=GOOD/);
  assert.match(run.patch, /\+value=GOOD/);
});

test("roles.<role>.temperature null sends no temperature for that role", async () => {
  const run = await fixture.run("pi-gvs5h", { settings: { roles: { primary_plan: { temperature: null } } } },
    [plan, ideas, manage("continue"), write("value=GOOD\n"), workerReply, manage("done")]);
  assert.equal(run.requests[0]!.temperature, undefined);
  assert.equal(run.requests[1]!.temperature, 0.4);
});
```

The failing-check test uses the features fake runtime, which knows only plain checks. A plain check that passes renders `feedback.passed`. A plain check that fails renders `feedback.failedCheck`. The second worker writes GOOD, so the last manage prompt shows PASSED.

**Step 2: Run them and confirm they fail**

Run: `node --experimental-strip-types --test tests/gvs5h-repository.test.ts`
Expected: FAIL. The roles are `planner`/`brainstormer`, the JSON protocol rejects section replies, and the run ends with `protocol_error`.

**Step 3: Implement** in `src/pi/repository.ts`

```ts
import { runGvs5h } from "../reference/loop.ts";
import { crop } from "../reference/parse.ts";
import type { SampleResult } from "../reference/types.ts";

type PaperRole = keyof typeof protocol.roles;

/** The paper's verifier verdict, from the checks: passed/total and the first failing check (cropped as in the paper). */
function checkSummary(results: readonly RepoCheckResult[]): SampleResult {
  const { crop: limit } = protocol.feedback;
  const failed = results.find(({ status }) => status !== "pass");
  return { ran: true, total: results.length, passed: results.filter(({ status }) => status === "pass").length,
    fail: !failed ? null : failed.sample
      ? { input: crop(failed.sample.input, 0, limit.input), expected: crop(failed.sample.expected, 0, limit.expected),
        got: crop(failed.sample.got, 0, limit.got) }
      : { check: failed.id, input: "", expected: "", got: crop(failed.output, -limit.got) } };
}
```

`SampleFailure` (`src/reference/types.ts:35-39`) gains `readonly check?: string`. `sampleFeedback` (`parse.ts`) renders `feedback.failedCheck` with `{check, got}` when `check` is set. The parity cases never set it.

Replace `scaffold()` (lines 263-298):

```ts
  /** pi-gvs5h: the paper's loop (src/reference/loop.ts) with this checkout as its workspace. */
  async function paper(): Promise<string> {
    const replyFile = config.replyFile;
    const shown = async (): Promise<string> => {
      if (!replyFile) return (await workspace.patch()).text;
      try { return await workspace.read(replyFile); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return ""; throw error; }
    };
    const result = await runGvs5h({ problem: task, maxRounds: config.maxRounds, model: pi.model.id,
      hasChecks: policy.checks.length > 0, signal: context.signal }, {
      async call(request) {
        const [system, user] = request.messages;
        const kind = request.role.split(":", 1)[0] as PaperRole;
        const writes = (protocol.roles[kind] as { writes?: boolean }).writes === true;
        const reply = await call({ role: request.role, prompt: user!.content, systemPrompt: system!.content,
          temperature: request.temperature, tools: writes ? "write" : "none" });
        return { text: reply.text, finishReason: reply.stopReason };
      },
      async settle(role, code) {
        const before = committed?.digest ?? baselineDigest;
        if (code && replyFile) await workspace.write(replyFile, code);
        await checkCandidate(role);
        return committed?.digest !== before;
      },
      solution: shown,
      async verify() { return checkSummary(evidence); },
      async checkpoint(state) {
        rounds = state.rounds;
        await context.ledger({ ...state.ledger }, { phase: state.phase, rounds: state.rounds, candidateRevision: state.candidateRevision });
      },
    });
    if (result.reason !== "done") return result.reason;
    return gateStatus(evidence) === "pass" ? "manager_done" : "manager_done_unverified";
  }
```

Notes:
- Before relying on the `ENOENT` branch, confirm the error `workspace.read` throws for a missing file (`src/pi/workspace.ts:687`). Match whatever code it uses.
- Line 362 becomes `} else termination = await paper();`. The `complete` test at lines 366-367 already accepts `manager_done*`.
- With `plan`/`notes`/`tasks` (lines 99-101) and `ledger()` (line 121) gone, line 301 becomes `await writeLedger("init", { plan: "", notes: "", tasks: [] });`.
- Check views: line 319 and lines 341-342 add `...(sample ? { sample: { input: bounded(sample.input, OUTPUT_LIMIT), expected: bounded(sample.expected, OUTPUT_LIMIT), got: bounded(sample.got, OUTPUT_LIMIT) } } : {})`. Plain checks have no `sample`, so their prompts are unchanged.
- Rewrite each old JSON pi-gvs5h test script with the section replies above. In `tests/application.test.ts:170-172`, the run is now plan, ideation, manage, a worker with a `README.md` write, the worker reply, then manage done. Drop the assertion that the first request offers `repo_read`, because the planner has no tools.

**Step 4: Run and confirm it passes**

Run: `node --experimental-strip-types --test tests/gvs5h-repository.test.ts tests/application.test.ts tests/tool-call-recording.test.ts tests/features-checks.test.ts tests/features-context.test.ts tests/features-decisions.test.ts tests/repository-limits.test.ts` → PASS.
Then `npm test && npm run typecheck` → PASS.
Then `grep -nE "slice\(0, 12\)|bounded\([^)]*, (4000|8000)\)" src/pi/repository.ts` → no output. The paper's 12, 4000 and 8000 now exist only in the protocol file.

**Step 5: Commit**

```bash
git add src/pi/repository.ts src/reference tests
git commit -m "pi-gvs5h: the paper's loop, prompts, reply format and verifier on the repository runner"
```

---

### Task 8: Single-arm parity and paper-setup parity through the four modes

**Parallel group:** A4 (with Task 9). **Depends on:** Task 7.

This task is tests and settings files only. The paper's single baseline maps to `pi-standard` with no special case (see Open question 6).

**Files:**
- Create: `configs/paper-lcb-single.json`, `configs/paper-lcb-gvs5h.json`
- Create: `tests/lcb-folder.ts` (builds a LiveCodeBench folder and a faux Pi)
- Create: `tests/paper-parity-pi.test.ts`
- Modify: `tests/reference-parity.test.ts` (delete the single-case loop; it moves here)

**Step 1: Write the settings files and the failing tests**

`configs/paper-lcb-single.json`. The `systemPrompt` value is `protocol.prompts.solver`, copied byte for byte; a test pins it. It sets no temperature: the owner made temperature a setting that is off by default (see "Amendment: temperature and saved replies"). A user who wants the paper's 0.2 adds `"temperature": 0.2` to `roles.standard`.

```json
{
  "replyFile": "solution.py",
  "roles": { "standard": { "tools": false, "systemPrompt": "You are an elite competitive programmer. Solve the given problem in Python. Think carefully about algorithmic complexity and edge cases. Output EXACTLY ONE complete, self-contained Python program inside a single ```python ...``` fenced block, and nothing else after it." } }
}
```

`configs/paper-lcb-gvs5h.json`:

```json
{ "replyFile": "solution.py", "roles": { "worker": { "tools": false }, "finalize": { "tools": false } } }
```

The benchmark adds per-problem `repo.checks` to these files (follow-up plan); the checks run in the folder, with no sandbox setting.

`tests/lcb-folder.ts`:
- `lcbFolder(root, problem)` makes a Git repository with `task.md` (the problem) and an empty `solution.py`, and commits once.
- `fauxPi(models)` registers a faux provider `offline` with one model per oracle model id. Strict-format detection reads Pi's model id (`reference-model`). Upstream's `_strict()` (`multiagent.py:22-24`) matches "muse"/"glimmer" in its `backend:model` string, and no upstream backend prefix contains either word, so the result is the same (Task 8 review).

`tests/paper-parity-pi.test.ts`:

```ts
const settings = (name: string) => JSON.parse(readFileSync(new URL(`../configs/${name}`, import.meta.url), "utf8")) as Record<string, unknown>;

test("the single-arm settings carry the paper's solver prompt exactly and set no temperature", () => {
  const standard = (settings("paper-lcb-single.json").roles as any).standard;
  assert.equal(standard.systemPrompt, protocol.prompts.solver);
  assert.equal(Object.hasOwn(standard, "temperature"), false);
});

// The upstream oracle ran a model that does not reason, at the paper's 0.2. Parity adds that one setting, exactly as a user would.
const withPaperTemperature = (file: Record<string, unknown>) => {
  const roles = file.roles as any;
  return { ...file, roles: { ...roles, standard: { ...roles.standard, temperature: protocol.roles.single.temperature } } };
};

for (const fixture of oracle.cases.filter(({ mode }) => mode === "single")) {
  test("upstream single baseline through pi-standard / " + fixture.id, async (t) => {
    const problem = buildCodePrompt(fixture.task);
    const folder = await lcbFolder(t, problem);
    const seen: { context: Context; options?: SimpleStreamOptions }[] = [];
    const [reply] = fixture.replies;
    faux.setResponses([(context, options) => { seen.push({ context, options }); return toFaux(reply!); }]);
    const handle = await startRepository("pi-standard", parseConfig({ ...withPaperTemperature(settings("paper-lcb-single.json")), output }), { repo: folder, task: problem, pi });
    const outcome = await handle.result;
    const [expected] = fixture.expected.requests;
    assert.equal(systemText(seen[0]!.context), expected!.messages[0]!.content);
    assert.equal(userText(seen[0]!.context), expected!.messages[1]!.content);
    assert.equal(seen[0]!.options?.temperature, expected!.temperature);
    assert.deepEqual(offeredTools(seen[0]!.context), []);
    const submission = await readFile(join(folder, "solution.py"), "utf8");
    assert.equal(submission, fixture.expected.submission);
    const truncated = (await events(outcome)).filter(({ type, finishReason }) => type === "inference_end" && finishReason === "length").length;
    assert.equal(outcome.state === "infra_error" ? "infra" : classify(submission, truncated), fixture.expected.benchmarkStatus);
  });
}
```

`toFaux(reply)` maps the oracle's `finishReason` to `stopReason` ("length" or "stop"). For `infraExhausted` it returns an `error` message with `errorMessage: "401 Unauthorized"`. Confirm that `isTransientFailure` (`src/provider-recovery.ts:13-16`) treats this as permanent, so the test does not wait through retries.

Add three pi-gvs5h cases with `strictFormat: "auto"` and no checks, through `startRepository("pi-gvs5h", parseConfig({ ...settings("paper-lcb-gvs5h.json"), output }), ...)`: `repeated`, `cutoff-empty-digest` and `round-cap`. Assert:
- each request's system message, user message and temperature equal the oracle's;
- the roles from `inference_start` equal the oracle's roles;
- the final `solution.py` equals `expected.ledger["solution.py"]`;
- `summary.rounds` equals the oracle's worker count.

**Step 2: Run them**

Run: `node --experimental-strip-types --test tests/paper-parity-pi.test.ts`
Expected: FAIL on the first run until `configs/*.json` and `tests/lcb-folder.ts` exist. After that it passes without source changes. If it does not pass, the difference is a real harness bug in Tasks 2, 6 or 7: fix it there, and do not special-case the test.

**Step 3: Remove the single cases from `tests/reference-parity.test.ts`**

They now live in `tests/paper-parity-pi.test.ts`. The 29 oracle cases are covered as follows:
- 25 on `runGvs5h`: 24 in full, and `infra-exhausted` up to its failing call;
- 4 on `pi-standard`, with `single-infra` asserted as `infra_error`;
- 3 pi-gvs5h cases again end to end.

**Step 4: Run everything**

Run: `npm test && npm run typecheck` → PASS.

**Step 5: Commit**

```bash
git add configs/paper-lcb-single.json configs/paper-lcb-gvs5h.json tests/lcb-folder.ts tests/paper-parity-pi.test.ts tests/reference-parity.test.ts
git commit -m "parity: the paper's single baseline through pi-standard and its LiveCodeBench setup through pi-gvs5h, from settings files"
```

---

### Task 9: Fold task-driven-raw into pi-task-driven

**Parallel group:** A4 (with Task 8). **Depends on:** Task 7. This task assumes Open question 4 is answered "fold in". If the answer is "delete", skip this task and remove the Task 6 guard line in Task 10.

**Files:**
- Modify: `src/pi/task-driven.ts`. Add `TOOL_LESS_WORK` (from `src/run-raw.ts:55`) and `parseReplyWithProgram` (from `src/run-raw.ts:76-102`, throwing `ModelProtocolError`, plus the empty-program rule from `src/run-raw.ts:244-247`).
- Modify: `src/pi/repository.ts`. Remove the Task 6 guard line; in the task-driven branch (`:340-359`), the call port writes programs and passes `workInstructions`/`candidateText` (`src/pi/task-driven.ts:41-43`) when workers have no tools; require worker and finalizer tools to agree.
- Modify: `tests/reply-file.test.ts` (add cases)

**Step 1: Write the failing tests** (append to `tests/reply-file.test.ts`)

```ts
const raw = { replyFile: "src/value.txt", roles: { planner: { tools: false }, worker: { tools: false }, finalizer: { tools: false } } };
const plan = json({ plan: "Set it", tasks: [{ id: "value", description: "Set value=GOOD", dependsOn: [] }] });

test("pi-task-driven with tool-less workers: metadata JSON, then the whole program, which becomes replyFile", async () => {
  const run = await fixture.run("pi-task-driven", { settings: raw }, [plan,
    say('{"status":"done","notes":"","summary":"wrote it"}\n```python\nvalue=GOOD\n```')]);
  assert.match(run.prompt("worker:1") ?? "", /No tools\. Return the metadata JSON object first/);
  assert.match(run.prompt("worker:1") ?? "", /"solution":""/);
  assert.match(run.patch, /\+value=GOOD/);
  assert.equal(run.summary.termination, "tasks_done_unverified");
});

test("a tool-less worker reply without a program is a protocol error", async () => {
  const run = await fixture.run("pi-task-driven", { settings: raw }, [plan, say('{"status":"done","notes":"","summary":"x"}')]);
  assert.equal(run.summary.termination, "protocol_error");
});

test("pi-task-driven: worker and finalizer must agree on tools", async () => {
  await assert.rejects(fixture.run("pi-task-driven", { settings: { replyFile: "src/value.txt", roles: { worker: { tools: false } } } }, []),
    /roles.worker.tools and roles.finalizer.tools must match in mode pi-task-driven/);
});
```

**Step 2: Run them and confirm they fail**

Run: `node --experimental-strip-types --test tests/reply-file.test.ts`
Expected: FAIL with "pi-task-driven does not yet run writing roles without tools".

**Step 3: Implement**

In `src/pi/task-driven.ts`:

```ts
/** The work instruction for a writing role without tools (the raw-code protocol). */
export const TOOL_LESS_WORK = 'No tools. Return the metadata JSON object first, with no "code" field, then the entire current Python program in a separate ```python fenced code block. If blocked, preserve the prior program.';

/** Metadata JSON, then one complete fenced program. Internal backticks are data; the final standalone fence closes it. */
export function parseReplyWithProgram(text: string, current: string): { metadata: Record<string, unknown>; code: string } {
  // body of src/run-raw.ts:77-101 with writable = true, throwing ModelProtocolError;
  // then: if (!trimPython(code) && trimPython(current)) throw new ModelProtocolError("Invalid complete candidate program");
}
```

In `src/pi/repository.ts`:
- Delete the guard line from Task 6.
- In `checkReplySettings`, add:

```ts
  if (mode === "pi-task-driven" && settingsForRole(config.roles, "worker")?.tools !== settingsForRole(config.roles, "finalizer")?.tools) {
    throw new Error("roles.worker.tools and roles.finalizer.tools must match in mode pi-task-driven");
  }
```

In the task-driven branch, read the reply file once before scheduling (`let replyText = config.replyFile ? await readReply() : "";`). Then:

```ts
        const toollessWork = toolless("worker");
        const result = await runTaskDriven(task, config.maxRounds ?? Infinity, candidate(), context.signal, {
          async call(role, prompt, writable, focus) {
            const reply = await call({ role, prompt, tools: writable ? "write" : "read", systemPrompt: host, focus });
            if (!writable || !toolless(role)) return parseModelJson(reply.text.trim(), role);
            const { metadata, code } = parseReplyWithProgram(reply.text, replyText);
            await workspace.write(config.replyFile!, code);
            replyText = code;
            return metadata;
          },
          ...(toollessWork ? { workInstructions: TOOL_LESS_WORK, candidateText: () => replyText } : {}),
          // check, rank, artifact, archive, projection, restore, checkpoint: unchanged
        }, research);
```

Write `readReply()` once and reuse it in `paper()` (Task 7). The raw controls' tool-free system prompt and their temperatures (planner 0.3, others 0.2) are now settings: `roles.<role>.systemPrompt` and `roles.<role>.temperature`.

**Step 4: Run and confirm it passes**

Run: `node --experimental-strip-types --test tests/reply-file.test.ts tests/task-driven.test.ts` → PASS.
Then `npm test && npm run typecheck` → PASS.

**Step 5: Commit**

```bash
git add src/pi/task-driven.ts src/pi/repository.ts tests/reply-file.test.ts
git commit -m "pi-task-driven: tool-less writing roles return a program that becomes replyFile (folds task-driven-raw)"
```

---

## Phase B — one codebase (gated)

### Task 10: Delete the five old modes, their code, settings and tests

**Sequential.** **Depends on:** Tasks 1-9, and the gate in Step 0.

**Files:**
- Delete:
  - `src/run-reference.ts`, `src/run-raw.ts`, `src/run-best-of-n.ts`;
  - `src/verification/public-samples.ts`, `src/verification/python-sample-worker.ts`;
  - `tests/raw.test.ts`, `tests/best-of-n.test.ts`, `tests/reference-run.test.ts`, `tests/reference-retry.test.ts`, `tests/public-samples.test.ts`.
- Rename: `src/reference/` → `src/gvs5h/`, `gvs5h-v2.json` → `protocol.json`, and `tests/reference-parity.test.ts` → `tests/gvs5h-parity.test.ts`.
- Modify: `src/reference/index.ts`. Delete `runReference` and the single branch; anything still exported moves to `loop.ts`, `prompts.ts` or `parse.ts`, and `index.ts` is deleted.
- Modify: `src/reference/types.ts`. Remove `ReferenceMode`, `ReferenceInput`, `ReferencePorts`, `ReferenceReply`, `ReferenceResult`, `ReferenceStatusClass`, `PublicSample` and `"single"` from `ReferenceRole`. `SingleLedger` folds into `V2Ledger`.
- Modify: `src/reference/protocol.json`. Remove `roles.single`, which only the parity test and configs read. Keep it if Open question 6 picks option (b).
- Modify: `src/reference/prompts.ts`. `singleRequest` is deleted. `buildCodePrompt` moves to `tests/lcb-folder.ts`, and the follow-up plan moves it to benchmark preparation.
- Modify: `src/config.ts`:
  - line 4 becomes `export const modes = ["pi-standard", "pi-gvs5h", "pi-task-driven", "pi-single-budgeted"] as const;`;
  - delete `bestOfN`/`publicSamplePolicy` (lines 105-107, 291, 307-308).
- Modify: `src/application.ts`. Delete line 9 and lines 52-66. Line 48 becomes `output: output ?? "runs"`.
- Modify: `src/pi/repository.ts:24`. `RepositoryMode` becomes `Mode`.
- Modify: `src/verification/repository.ts`. Import `trimPython` from `../gvs5h/parse.ts`.
- Modify tests:
  - `tests/pi.integration.test.ts:277-292` (delete the `startReference` case);
  - `tests/task-driven.test.ts:45` (the four modes);
  - `tests/run.test.ts:24` (`mode: "pi-standard"`);
  - `tests/reply-file.test.ts:8` imports `rawSystemPrompts` from `src/run-raw.ts` for the settings-file test (`:115-121`). Write the two prompts in as string literals, copied byte for byte from `src/run-raw.ts` before deleting it. That test is then the only guard of the finalizer's prompt bytes, because the side-by-side test goes with `tests/raw.test.ts`;
  - every import of `src/reference/` → `src/gvs5h/`.

**Step 0: Gate. Stop if this prints anything.**

```bash
grep -rnE 'publicSamplePolicy|bestOfN|gvs5h-v2|task-driven-raw|single-best-of-n|"single-budgeted"|"single"' \
  research extensions tests/native-benchmark.test.ts tests/variant-settings.test.ts \
  | grep -v 'extensions/index.ts:.*For a reference task, run /chungus --mode gvs5h-v2 --task-file FILE'
```

The one line left out is the help text that Task 12 rewrites; the benchmark plan expects it to be the only hit.

The benchmark plan's branch is merged into core before this task (its merge point M2). That plan's Task 3 deletes `src/benchmark.ts` and `tests/benchmark*.ts`, so the grep does not name them. Naming a missing path would make grep fail and stop the gate. Any hit is a benchmark-side dependency the follow-up plan missed ("Benchmark-side dependencies" below): report it and stop.

**Step 1: Write the failing test** (append to `tests/task-driven.test.ts` next to line 45)

```ts
test("Chungus has exactly four modes", () => {
  assert.deepEqual([...modes], ["pi-standard", "pi-gvs5h", "pi-task-driven", "pi-single-budgeted"]);
  for (const old of ["single", "gvs5h-v2", "single-budgeted", "task-driven-raw", "single-best-of-n"]) assert.throws(() => parseMode(old));
  assert.throws(() => parseConfig({ bestOfN: 3 }), /Unknown config field bestOfN/);
  assert.throws(() => parseConfig({ publicSamplePolicy: "strict" }), /Unknown config field publicSamplePolicy/);
});
```

**Step 2: Run it and confirm it fails**

Run: `node --experimental-strip-types --test tests/task-driven.test.ts` → FAIL.

**Step 3: Delete, rename and update imports** as listed under Files.

**Step 4: Verify: tests, and one of each shared job**

```bash
npm test && npm run typecheck && npm run build
grep -rnE "\.stream\(|streamSimple\(" src            # only src/pi/session.ts and src/decision.ts: one role runner, one decision caller
grep -rnE "rejectionDelay|retryDelayMs|withRecovery" src   # only src/provider-recovery.ts, src/pi/session.ts, src/decision.ts: one retry policy
grep -rn "context.dispatch\|run.dispatch" src         # only src/pi/session.ts and src/decision.ts: one usage and cost accounting
grep -rn "repository_checks\|\"verification\"" src    # only src/pi/repository.ts: one verification event shape
grep -rn "new BudgetExhausted(.*candidateSha256" src  # only src/pi/repository.ts: one candidate-saving-on-budget-stop path
grep -rn "restoreCheckpoint" src/pi                   # only src/pi/repository.ts (and workspace.ts): one rollback
grep -rn "RunStore.create\|new RunStore" src          # only src/run.ts: one run store
```

Each command must show only the files named in its comment.

**Step 5: Commit**

```bash
git add -A src tests configs
git commit -m "plugin: four modes on one codebase; delete the reference, raw and best-of-N paths"
```

---

### Task 11: Each mode refuses settings it does not read

**Sequential.** **Depends on:** Task 10. **Gate:** `grep -ln singleReview research/round2/benchmark/settings/*.json` prints nothing, or the follow-up plan has split those files per mode (`harbor-benchmark.json:20` uses them with `pi-task-driven`).

**Files:**
- Create: `src/modes.ts`
- Modify: `src/config.ts:312-314` (`loadConfig(path, mode?)`), `src/application.ts:46` (pass the mode)
- Modify: tests that pass settings a mode does not read through `launch`/`main` (find them with `grep -rn "maxRounds\|singleReview\|research" tests/application.test.ts tests/pi.integration.test.ts`). `startRepository` is not refused, so the features harness is unaffected.
- Create: `tests/modes.test.ts`

**Step 1: Write the failing tests** (`tests/modes.test.ts`)

```ts
import assert from "node:assert/strict";
import test from "node:test";
import { refuseUnusedSettings } from "../src/modes.ts";

test("each mode refuses a setting it does not read, naming the setting and the mode", () => {
  assert.throws(() => refuseUnusedSettings("pi-standard", { maxRounds: 3 }), /Setting maxRounds is not used by mode pi-standard/);
  assert.throws(() => refuseUnusedSettings("pi-standard", { singleReview: false }), /Setting singleReview is not used by mode pi-standard/);
  assert.throws(() => refuseUnusedSettings("pi-gvs5h", { research: { rollback: true } }), /Setting research.rollback is not used by mode pi-gvs5h/);
  assert.throws(() => refuseUnusedSettings("pi-task-driven", { singleReview: true }), /Setting singleReview is not used by mode pi-task-driven/);
  assert.throws(() => refuseUnusedSettings("pi-single-budgeted", { research: { scheduler: { order: "unblock" } } }),
    /Setting research.scheduler.order is not used by mode pi-single-budgeted/);
  assert.throws(() => refuseUnusedSettings("pi-standard", { models: { roles: { planner: { provider: "p", id: "m" } } } }),
    /Setting models.roles.planner is not used by mode pi-standard/);
  assert.throws(() => refuseUnusedSettings("pi-gvs5h", { roles: { planner: {} } }), /Setting roles.planner is not used by mode pi-gvs5h/);
  assert.throws(() => refuseUnusedSettings("pi-gvs5h", { roles: { primary_manage: { tools: true } } }),
    /Setting roles.primary_manage.tools is not used by mode pi-gvs5h/);
  // pi-task-driven runs its standard role only through entry routing, which is off by default.
  assert.throws(() => refuseUnusedSettings("pi-task-driven", { roles: { standard: { tools: false } } }),
    /Setting roles.standard is not used by mode pi-task-driven/);
  assert.throws(() => refuseUnusedSettings("pi-task-driven", { models: { roles: { standard: { provider: "p", id: "m" } } } }),
    /Setting models.roles.standard is not used by mode pi-task-driven/);
  refuseUnusedSettings("pi-task-driven", { research: { scheduler: { entryRouting: true } }, roles: { standard: { tools: false } } });
});

test("every mode accepts the settings it declares", () => {
  refuseUnusedSettings("pi-standard", { repo: { checks: [] }, replyFile: "solution.py",
    roles: { standard: { tools: false } }, models: { default: { provider: "p", id: "m" } }, maxCalls: 2, timeoutMs: 5, maxCostUsd: 1, maxTokens: 9 });
  refuseUnusedSettings("pi-single-budgeted", { singleReview: false, research: { rollback: false }, maxRounds: 3, roles: { "standard:repair-2": {} } });
  refuseUnusedSettings("pi-gvs5h", { maxRounds: 10, replyFile: "solution.py",
    roles: { worker: { tools: false }, finalize: { tools: false }, primary_plan: { temperature: null } }, models: { roles: { primary_manage: { provider: "p", id: "m" } } } });
  refuseUnusedSettings("pi-task-driven", { maxRounds: 4, replyFile: "solution.py", research: { rollback: true, scheduler: { order: "unblock" }, context: { selection: "full" },
    decision: { mode: "disabled" }, roleGuidance: { planner: "x" } }, models: { roles: { "worker:2": { provider: "p", id: "m" } } } });
});

test("launch refuses before any model call", async () => { /* write {"maxRounds": 2} to a temp file; assert.rejects(launch(["--mode","pi-standard","--config",file], { cwd, task: "x", pi }), /Setting maxRounds is not used by mode pi-standard/) */ });
```

**Step 2: Run them and confirm they fail**

Run: `node --experimental-strip-types --test tests/modes.test.ts` → FAIL, because the module is missing.

**Step 3: Implement** `src/modes.ts`

```ts
import type { Mode } from "./config.ts";

/** Settings every mode reads. A trailing ".*" covers everything below it. */
const shared = ["repo.*", "output", "models.default.*", "models.roles.*", "roles.*",
  "maxCalls", "timeoutMs", "maxCostUsd", "maxTokens"];

/** The settings each mode reads. Anything else in a settings file stops Chungus before it starts. */
export const modeSettings: Readonly<Record<Mode, readonly string[]>> = {
  "pi-standard": [...shared, "replyFile"],
  "pi-single-budgeted": [...shared, "replyFile", "maxRounds", "singleReview", "research.rollback"],
  "pi-gvs5h": [...shared, "replyFile", "maxRounds"],
  "pi-task-driven": [...shared, "replyFile", "maxRounds", "research.*"],
};

/** The roles each mode runs. Keys under models.roles and roles must name one of them (or one instance, e.g. worker:2). */
export const modeRoles: Readonly<Record<Mode, readonly string[]>> = {
  "pi-standard": ["standard"],
  "pi-single-budgeted": ["standard"],
  "pi-gvs5h": ["primary_plan", "ideation", "primary_manage", "worker", "finalize", "cutoff_summary"],
  "pi-task-driven": ["planner", "worker", "manager", "finalizer", "standard"],
};

/** pi-gvs5h follows the paper: its advisors never get tools, so roles.<advisor>.tools is not read. */
const advisorsWithoutTools: Partial<Record<Mode, readonly string[]>> = {
  "pi-gvs5h": ["primary_plan", "ideation", "primary_manage", "cutoff_summary"],
};

function leaves(value: unknown, path: readonly string[] = []): string[][] {
  if (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length) {
    return Object.entries(value).flatMap(([key, child]) => leaves(child, [...path, key]));
  }
  return path.length ? [[...path]] : [];
}

function covers(pattern: string, path: readonly string[]): boolean {
  const parts = pattern.split(".");
  const wide = parts.at(-1) === "*";
  const fixed = wide ? parts.slice(0, -1) : parts;
  return fixed.every((part, index) => path[index] === part) && (wide ? path.length > fixed.length : path.length === fixed.length);
}

/** pi-task-driven runs its standard role only when research.scheduler.entryRouting is true (it defaults to false). */
function entryRouting(settings: unknown): boolean {
  return (settings as { research?: { scheduler?: { entryRouting?: unknown } } } | null)?.research?.scheduler?.entryRouting === true;
}

/** Refuse any setting the mode does not read, naming the setting and the mode. Reads the raw file, before defaults. */
export function refuseUnusedSettings(mode: Mode, settings: unknown): void {
  const refuse = (path: readonly string[]): never => { throw new Error(`Setting ${path.join(".")} is not used by mode ${mode}`); };
  for (const path of leaves(settings)) {
    if (!modeSettings[mode].some((pattern) => covers(pattern, path))) refuse(path);
    const at = path[0] === "roles" ? 1 : path[0] === "models" && path[1] === "roles" ? 2 : -1;
    if (at < 0) continue;
    const role = path[at]!.split(":", 1)[0]!;
    if (!modeRoles[mode].includes(role) || (role === "standard" && mode === "pi-task-driven" && !entryRouting(settings))) {
      refuse(path.slice(0, at + 1));
    }
    if (path[0] === "roles" && path[2] === "tools" && advisorsWithoutTools[mode]?.includes(role)) refuse(path);
  }
}
```

In `src/config.ts`:

```ts
export async function loadConfig(path: string | undefined, mode?: Mode): Promise<Config> {
  const settings: unknown = path ? JSON.parse(await readFile(path, "utf8")) : {};
  if (mode) refuseUnusedSettings(mode, settings);
  return parseConfig(settings);
}
```

`src/application.ts:46` becomes `const loaded = await loadConfig(configuredPath, mode);`. Make `writingRoles` in `repository.ts` read `modeRoles`, so the role lists exist once: it keeps its own subset (the writers) and asserts each one is in `modeRoles[mode]`.

**Amendment (implementation):** an empty object is not a setting the mode ignores when it sits on the way to a setting the mode reads. `{"repo": {}}` for pi-gvs5h, `{"research": {}}` for pi-single-budgeted and `{"roles": {}}` are accepted, as `parseConfig` accepted them. An empty object at path P is read when P is a prefix of a pattern's fixed parts, or a wide pattern's fixed parts are a prefix of P. The role check runs only when the path reaches a role name. `{"research": {}}` for pi-standard is still refused, because that mode reads nothing under `research`.

**Amendments (Task 11 review):**
- **Role instances.** A key with an instance (`role:x`) is accepted only for the instances the mode creates: `worker:<number>` in pi-gvs5h (`src/gvs5h/prompts.ts`) and pi-task-driven (`src/pi/task-driven.ts`), and `standard:repair-<n>`/`standard:review-<n>` in pi-single-budgeted (`src/pi/repository.ts`). pi-standard creates none. `src/modes.ts` holds that table next to `modeRoles`. Any other instance is refused at its key, for example `Setting roles.standard:review-2 is not used by mode pi-standard`.
- **Parse first.** `loadConfig` runs `parseConfig` before the refusal, so an unknown setting gets "Unknown config field" and a bad value gets its value error, never "not used by mode".
- **One rule, one place.** `checkReplySettings` no longer special-cases pi-task-driven's `standard` without entry routing (added in Task 9's review). For any user, `launch` refuses `roles.standard` first, so that rule decided nothing.

**Step 4: Run and confirm it passes**

Run: `node --experimental-strip-types --test tests/modes.test.ts tests/application.test.ts` → PASS.
Then `npm test && npm run typecheck && npm run build` → PASS.

**Step 5: Commit**

```bash
git add src/modes.ts src/config.ts src/application.ts src/pi/repository.ts tests/modes.test.ts tests/application.test.ts
git commit -m "modes: each mode declares the settings and roles it reads and refuses the rest"
```

---

### Task 12: Docs

**Sequential.** **Depends on:** Task 11.

**Files:**
- Modify: `docs/usage.md:90-106` (modes), `:108-153` (settings table: remove `publicSamplePolicy` at 129; add `roles`, `replyFile`, `repo.checks[].stdin/stdout/ignoreExitCode`; one `maxRounds` row with the per-mode meaning; a column or sentence saying which mode reads which setting, matching `src/modes.ts`), `:155-165` ("Run the paper scaffold" → "Run the paper's LiveCodeBench setup": a folder with the problem text and `solution.py`, `configs/paper-lcb-gvs5h.json` or `configs/paper-lcb-single.json`, per-problem output checks).
- Modify: `docs/usage.md`, a short section "How Chungus changes your folder" (owner decisions, 2026-12-02). Also fix line 92, "Work starts from the clean `HEAD` snapshot", which is wrong. The section covers:
  - Chungus edits the folder in place, starting from it as it is, uncommitted work included;
  - checks run in the folder, like Pi's shell;
  - versions, rollback and `change.patch` cover only files roles edited, gitignored ones included;
  - a rollback restores each file as it was just before a role first edited it, so it never deletes your files or undoes what a check wrote;
  - `change.patch` is measured from the folder as found, so it applies to your original checkout;
  - each role's reply text is saved under the run's `replies/`.
- Modify: `README.md` (four modes, and one line saying the paper protocol lives in `src/gvs5h/protocol.json`).
- Modify: `SPEC.md:21-31`. Add a dated note above the table: the `single`/`gvs5h-v2` arms are now `pi-standard` and `pi-gvs5h` with settings, and parity is in `tests/gvs5h-parity.test.ts` and `tests/paper-parity-pi.test.ts`. Do not rewrite the historical spec.
- Modify: `extensions/index.ts` (the `/chungus` help with no arguments). The help text "For a reference task, run /chungus --mode gvs5h-v2 --task-file FILE." becomes "For a programming problem, run /chungus in its folder with --config configs/paper-lcb-gvs5h.json."

**Step 1:** Write the doc changes.

**Step 2:** Check that nothing still names a deleted mode or setting:

```bash
grep -rnE 'gvs5h-v2|task-driven-raw|single-best-of-n|"single-budgeted"|publicSamplePolicy|bestOfN' docs/usage.md README.md extensions/index.ts
```

This must print nothing. SPEC.md is historical and may keep the old names below the note.

**Step 3:** Run `npm test && npm run typecheck && npm run build` → PASS.

**Step 4: Commit**

```bash
git add docs/usage.md README.md SPEC.md extensions/index.ts
git commit -m "docs: four modes, per-mode settings, the paper's LiveCodeBench setup as settings"
```

---

## Owner decisions (2026-12-02), applied to this plan

- **Planning roles on repositories (Q-planner).** They keep the paper's design: plan, ideation, manage and the cutoff summary get no tools, and code knowledge reaches them through the workers' NOTES. Whether read-only access helps is a later variant to measure; this plan doesn't build it.
- **Prompt wording on repositories (open question 1).** The paper's prompts are used verbatim everywhere, as this plan already does. Repository wording, meaning replacements for the "self-contained Python program", "stdin" and "### CODE" lines, is NOT added by this plan. The owner said it "needs to be validated before being put in", so it is drafted and validated separately and then reviewed by the owner.
- **Provider failure (open question 2).** The owner chose: "It needs to fail but you need to be able to restart it from where it failed... restart number 4." In practice:
  - after the shared retry policy, the run ends and records the failure as a *provider* failure, distinguishable from a harness bug and a model failure (Task 2 adds this);
  - a benchmark resume reruns exactly the tasks that ended in provider failure and keeps the finished ones (benchmark follow-up plan).
- **Benchmark gate (3):** (a). Phase B waits for the benchmark follow-up plan.
- **task-driven-raw (4):** (a), folded in (Task 9).
- **best-of-N (5):** (a), deleted. The owner was told "Best-of-N goes" and didn't object.
- **Single arm (6):** (a).
- **Role names (7):** (a), the paper's names.
- **"one to twelve tasks" (8):** (a), unchanged.

## Review amendments (from the Task 1 code review)

These apply to the tasks named. Implementers of those tasks must apply them.

- **Task 6: role settings combine.** `settingsForRole` combines field by field: `{ ...roles[base], ...roles[instance] }`. A field left out keeps the base value, and an explicit `null` still overrides. `parseRoles` refuses `tools` on instance keys such as `worker:1` or `standard:repair-2`, because tools decide where code is written and so are set per role, not per instance. Give the two lookups one shared helper: replace the model lookup in `src/pi/session.ts:45` and `settingsForRole` with one generic `forRole<T>(table, role)` plus `baseRole(role)`, using `Object.hasOwn` so a role named like a built-in property (`constructor`) can't resolve. Reuse `baseRole` where `split(":", 1)[0]` appears (`src/pi/task-driven.ts`, `src/usage.ts`).
- **Task 6: replyFile checked before any model call.** Run `replyFile` through the workspace's own path rules (`accessPolicy`/`repositoryPath` in `src/pi/workspace.ts`; export one small `writable(policy, path)` helper if needed). Do this in `checkReplySettings`, before the first model call, so a protected or disallowed `replyFile` is refused without spending anything. Also check instance keys, not only base names.
- **Task 6: tests.** Add one-line refusal tests for:
  - an invalid model role name;
  - `stdin`/`ignoreExitCode` type errors when `stdout` is present;
  - a non-boolean `tools`;
  - temperatures exactly 0 and 2 (accepted);
  - a blank `systemPrompt`;
  - `replyFile` set to `.git/x` or `/x`;
  - `settingsForRole(undefined, ...)`.

  Remove the double blank line at `tests/config.test.ts:82-83`.
- **Task 7: missing replyFile.** The `shown()` helper must treat a missing `replyFile` as empty. `workspace.read` throws a plain `Error("Repository file does not exist")` with no `code` (`src/pi/workspace.ts`), so catching only `code === "ENOENT"` would throw on the first read.
- **Task 7: one role lookup.** Use `baseRole(request.role)` (added by Task 6) instead of `request.role.split(":", 1)[0] as PaperRole`.
- **Task 7: crop limits from data.** `src/verification/public-samples.ts` still crops with the literals 600/400/400. Read `protocol.feedback.crop` there too, so the limits exist once (unless Task 10 has already deleted the file).
- **Task 7: `settle` writes `replyFile` only for a role without tools** (from the Task 5 review). The paper's code fallback (`extractPython(text)`) can pick up a snippet the worker only quoted. With file tools on, writing `code` to `replyFile` on every reply would overwrite the worker's own edit. Use Task 6's rule: only a writing role without tools writes its reply's code to `replyFile`. `settle` receives `role` for this.
- **Task 7: port signatures** (from Task 5 as merged). `solution(signal)` takes the run's AbortSignal, because `shown()` may run a git subprocess. `settle(role: ReferenceRole, …)` takes the role type. `candidateRevision` goes up when `settle` reports a change, even when the shown solution file didn't change.
- **Tasks 6-7: pi-gvs5h and replyFile.** Task 6 exempts pi-gvs5h from the "replyFile unused" refusal because Task 7 makes `replyFile` the solution file the paper loop shows its roles. Between the two tasks, pi-gvs5h accepts `replyFile` without using it. No temporary refusal is added, because both tasks land before `TJ/one-chungus-core` merges.
- **Task 12: saved replies in the docs** (from Task 2c). `SPEC.md` §9 says full responses are "opt-in" and "redacted". Since Task 2c, role replies are saved by default and verbatim under the run's `replies/`, as the owner decided. Update §9 to match, and add `replies/` to the run-folder list in `docs/usage.md` (around line 104).
- **Task 12: docs.** Say that providers enforce their own temperature range; Chungus accepts 0-2.

## Amendment: checks run in the project folder (owner decision, applied 2026-12-02)

The owner decided that checks run "in the project folder: run directly in your folder, the same way Pi's shell runs commands. No Docker needed. In the benchmark this is the task's container." The plan as first written kept the container runner, and Task 4 is rewritten above to follow the decision. It overrides earlier text as follows:
- **Verified fact 5** (archive framing for `runOci`) no longer applies to repository checks.
- **Tasks 7 and 8** run output checks through the local `runCheck`, with real local processes in tests. Wherever they mention `tests/oci-fake.ts`, a stand-in runtime, `sandbox` or a sandbox image, read: no sandbox, and checks run in the folder. The owner smoke in Risks needs no sandbox image.
- **Task 10** also deletes `src/verification/oci.ts`, `tests/oci.test.ts`, the `sandbox` setting and its parser (`src/config.ts`), and the `sandbox` references in `extensions/` and benchmark settings. Once the old modes are gone, nothing reads them.
- **Task 10** also deletes `RepositoryArchive` (`src/pi/workspace.ts`), which only `oci.ts` uses once Task 4 lands. With `oci.ts` gone, the output cropping (1 MiB head and 15 MiB tail) exists only in `src/verification/repository.ts`. Until then it is duplicated on purpose, so that Task 4 doesn't edit `oci.ts`.
- **Task 11's** shared setting list drops `sandbox.*`.
- **The benchmark follow-up plan.** A LiveCodeBench task's `.chungus.json` has no `sandbox`, and its checks run inside the Harbor task container. The container needs Python for `solution.py`, and nothing else.

## Amendment: temperature and saved replies (owner decisions, 2026-12-02)

- **Temperature is a setting, and it is off by default where the provider recommends against it** (owner, 2026-12-02). OpenAI's reasoning models accept temperature only when reasoning effort is "none" and reject it otherwise. So:
  - the paper's single-arm settings file (Task 8, `configs/paper-lcb-single.json`) sets **no** temperature;
  - anyone who wants the paper's 0.2 adds `roles.standard.temperature`;
  - pi-gvs5h's paper defaults follow the rule below.
  - Known difference: on a model that doesn't reason, the single arm then sends no temperature while pi-gvs5h sends the paper's.

- **Temperature follows the paper's intent (Task 7).** The paper's code leaves temperature out for its own reasoning models by matching their names. The owner chose the intent, not the name list:
  - a mode's default temperature (the paper's 0.2/0.3/0.4) is left out when Pi's model info has `reasoning: true`;
  - an explicit `roles.<role>.temperature` in settings is always sent;
  - when a default is left out, the run record says so (for example `temperatureLeftOut: "reasoning model"` on `role_session_start`), so a reader can tell "not requested" from "requested".

  This goes in `call()` in `src/pi/repository.ts`, where the mode's default meets the role's setting. Test it with a faux model marked `reasoning: true` and one marked `false`.
- **Save each role's reply (new Task 2c, after Task 6 merges).** The owner asked that each role's reply text be saved in the local run folder, "that way we can look over and improve". This is observation only: it changes no behaviour or prompts.
  - The role runner (`src/pi/session.ts`) writes the untrimmed reply text to `replies/<sequence>-<role>.txt` in the run directory. `inference_end` gains `replyPath`, relative to the run directory.
  - A reply that fails to settle is saved too, if it has text.
  - The existing `replySha256` stays.
  - Tests: every role session in a faux run has a saved reply whose SHA-256 matches its record.
- **Provider failure (owner decision, open question 2).** Benchmark plan Task 7 records it as `status.json` `state: "provider_error"`, right after one-plugin Task 2. That is the only place it is built, and this plan adds no separate task for it.

## Amendment: versions cover only the files roles edit (owner decision, 2026-12-02)

**The problem.** The Task 4 code review found it. Since checks now run in the project folder, files they write (reports, coverage, caches) land in the folder. The workspace recorded whole-folder versions, so each check run looked like a new candidate. In a scratch copy, rollback then failed: either "outside the write policy", or "Restored candidate does not match its checkpoint". `pi-single-budgeted` also made twice the repair calls.

**What other harnesses do.** The owner asked to do what popular harnesses do:
- Claude Code's checkpoints track only edits made through its file tools. Changes made by shell commands are not tracked or undone.
- Aider commits only the files it edited, and its undo reverts only its own commit.
- Codex CLI snapshots the whole tree, but its undo is reported experimental.

**The rule (Task 4b, done in the Task 4 worktree before Task 4 merges).**
- A version is the starting folder, plus the current content of every path a role changed through the workspace (`write`, `remove`, `replyFile`).
- Files written by checks, or by anything else, are not part of a version. Chungus leaves them in the folder as they are.
- What this means for each operation:
  - `patch()` returns the version and its diff; there is no separate `checkpoint()` (as built).
  - `restoreCheckpoint(version)` restores only role-changed paths. It never touches a check's files, so it never needs the write policy for them.
  - The diff is measured from the folder as found (see "Patch base" below).
  - The candidate digest comes from it, so a check that writes files never creates a new candidate.
- **Edge case.** A check that rewrites a file a role edited (a formatter, say) changes that file's content, and so the next version. This is the same caveat Claude Code documents.
- **The checkpoint is the version the checks judged.** That is the tree behind the digest taken before the checks ran, not a fresh read afterwards. Otherwise a formatter-style check makes rollback fail with "Restored candidate does not match its checkpoint" (found in the Task 4 review).
- **Ignored files** (owner, 2026-12-02: "Track them"). A role's edit to a path the ignore rules exclude (`.env.local`, a build output) is part of the version, the patch and rollback, as in Claude Code. The write policy is unchanged. Files that checks write stay untracked whether ignored or not.
- **First-edit base** (as Claude Code backs up a file before its first edit). On a role's first write or remove of any path, the path as the folder has it then (content or absent) becomes that path's rollback base. A rollback therefore never deletes a user's existing file and never undoes a check's change.
- **Patch base** (owner, 2026-12-02: "Folder as found"). `patch()` and the candidate digest measure against the folder as Chungus found it, so `change.patch` always applies to the original checkout. If a check changed a file before a role edited it, that earlier change is in the patch for that file too.
- **Tests:**
  - A fixture check that writes a timestamped, non-ignored file inside `allowedPaths` and another outside them. Rollback works in `pi-task-driven`. `pi-single-budgeted` makes the expected number of calls. Both files stay in the folder. The patch has only the role's edit.
  - A role-edited file that a check rewrites is part of the next version.
  - Starting from uncommitted work still works. The start version is the folder as it was found.

## Unvalidated model-facing wording (owner, 2026-12-02)

The owner: "This is something that needs to be written down because we cannot trust that one of these is better than the other, especially not when it's completely ambiguous from what it actually does." Wording a model reads, but that the paper does not have, stays recorded here as unvalidated until a test shows what it does. No claim may say one version is better.

1. **The failed plain-check line** (pi-gvs5h's manager, when a repository check that compares no output fails). The paper only has a line for failed stdin samples.
   - **In the code now (Task 7, placeholder):** `[CHECKS: FAILED -- passed {passed}/{total}. The current solution is WRONG. First failing check: {check}. Its output ends: {got}. Fix the bug or, if this approach keeps failing, switch to a DIFFERENT approach.] `. The output tail is inserted as is, so a trailing newline lands before the final sentence.
   - **Alternative (draft `docs/drafts/2026-12-02-gvs5h-repository-wording.md`, branch `TJ/one-chungus-wording` at `f5f16f5`):** `First failing check: check={check} exit={exit} output={got}.`, with the values quoted the way the paper quotes them, and the last 1,400 characters of output rather than about 400.
   - **The only evidence so far** is small and Rust-only: in 6 saved SWE-rebench `cargo test` logs, a 400-character tail showed the failure marker for 1 bug, and a 1,400-character tail for all 6. It says nothing about how a manager acts on either line.
   - **To settle it:** a paired test on repositories that have checks, judged on manager and worker behaviour as the draft's section 3.4 describes. It needs the owner's approval, because it costs money.
2. **The draft's other open questions** (domain words, the `### CODE` slot, "Write a FRESH solution" without rollback, the cut-off line). They are unanswered; pi-gvs5h stays verbatim until they are.
3. **Reply file with tool-using writers in pi-gvs5h is refused** (owner, 2026-12-02: "Let's do what's closest to the paper"). In the paper (upstream `40ec3d29`, `multiagent.py:220, 252-253, 337-339`), workers have "no access to additional tools". The harness writes the worker's `### CODE` to `solution.py`, and that one file is what planners see, what the done-check tests and what is graded. So pi-gvs5h starts only in two setups. One is the paper's: no tools for worker and finalize, plus a `replyFile`. The other is the repository setup: tools, no `replyFile`, and planners see the patch of every role edit. Every other combination refuses to start with a plain message. The paper never tests tools, multiple files or repositories; §4 mentions codebases only as untested.
4. **Uncropped patch (known risk).** In the repository setup, planners are shown the whole patch each round, as the paper shows the whole `solution.py`. A role that rewrites a large file can push a prompt past the context window. The run then ends `infra_error`, a harness failure. It is not cropped, because cropping would change what roles read.
5. **Not open:** the role runner's tool line ("Use the supplied repository tools…") is left out of pi-gvs5h (owner, 2026-12-02, "Drop it for pi-gvs5h"). A check that cannot start ends the run as `unsupported` in every mode, so no verdict line is needed for it.

## Deferred questions for the owner (ask together at the very end)

The owner, 2026-12-02: when something is still unsure after reading the paper and doing the research, "save that for the last bit. Then ask me after you have done all the other work." Each item says what is already in place meanwhile.

1. **Validate the failed plain-check line?** It is listed under "Unvalidated model-facing wording". Settling it needs a paid paired test, which the owner must approve. Meanwhile the plan's line is in place, marked unvalidated.
2. **The wording draft's other questions** (`f5f16f5`): domain words, the `### CODE` slot, "write a FRESH solution" with no rollback, and the cut-off line. Meanwhile pi-gvs5h stays verbatim.
3. **pi-task-driven's default system prompt for tool-less writers.** Without a `systemPrompt` setting, a tool-less worker gets pi-task-driven's default host prompt ("…Return the requested JSON object without a code fence."), which contradicts `TOOL_LESS_WORK`'s fenced program. Two directions: change the default prompt for tool-less writers, or leave it and rely on `configs/lcb-task-driven-raw.json`. Either way it is model-facing wording. Meanwhile that settings file gives consistent prompts.
4. **`repo.maxToolCallsPerSlot` is a whole-run total under a name that says otherwise.** It has been there since the first commit (`3751137`). "Slot" is defined nowhere (SPEC.md and PLAN.md never use the word). The counter is set once per run and counts every role's tool calls (`src/pi/repository.ts:175, 273-281`). Two directions: rename it to what it does (settings files that set it would then be refused as unknown), or keep the name. Meanwhile the docs describe what it does: one budget for all of a run's roles together (Task 12 review).
5. **No SWE-rebench setup has checks, and there is no equal-budget control (audit items 10 and 15).** A SWE-rebench task carries no `.chungus.json`, so Chungus runs there as on a repository whose owner configured no checks. Rollback, the finalizer's repair, early stop and pi-single-budgeted's check-driven repair then never fire. `no-finalizer.json` and `early-stop.json` behave like `full.json` (`research/round2/benchmark/settings/README.md`, "Needs checks"). The default benchmark runs each on 24 bugs × 3 attempts: 144 trials that repeat `full`. Writing a check per task would be a per-task command, which the owner ruled out. Two directions: (a) leave those two files out of the SWE-rebench default; (b) keep them and pay for the repeated trials. A third needs the owner's ruling on the hard-coding rule and a look at the release data: give every task the repository's own test command from the dataset, in its `.chungus.json`, as each LiveCodeBench task carries its sample checks. Separately, `pi-single-budgeted` runs with no budget, as every condition has since `b354481`, so an equal-budget control needs a budget the owner picks. Meanwhile the default runs every settings file, and the settings README marks the two that need checks (final review).

## Open questions for the owner (all answered; see "Owner decisions")

1. **Paper prompts on repositories.** The paper's prompts talk about "a self-contained Python program" and a CODE section, which is wrong on a repository.
   - (a) Use the paper's prompts verbatim everywhere, and let anyone override a role's system prompt with the general `roles.<role>.systemPrompt`.
   - (b) Keep a second, repository wording as data in `protocol.json`, used when `replyFile` is unset.
   - (c) Verbatim, with no override.
   - **Recommendation: (a).** It is literally the paper, needs no branch, and the LiveCodeBench setup needs no prompt settings. The plain-check feedback line (`feedback.failedCheck`) is our addition, marked as such in the data.
2. **Provider failure in pi-gvs5h.**
   - (a) Throw after the one shared retry policy, so the run ends as `infra_error`.
   - (b) Follow the paper's replay: an empty reply, and the loop continues.
   - **Recommendation: (a).** Every mode already does this, today's `gvs5h-v2` already throws (`src/run-reference.ts:103`), and harness failures stay classifiable. The cost: the oracle case `infra-exhausted` is asserted up to its failing call, not in full.
3. **Benchmark breakage.** Deleting the modes and `publicSamplePolicy`, and refusing unused settings, breaks the LiveCodeBench benchmark leg and the Harbor settings folder.
   - (a) Gate Tasks 10-12 on the follow-up plan that moves LiveCodeBench onto the Harbor runner.
   - (b) This plan makes keep-green edits on the benchmark side and deletes the LiveCodeBench leg.
   - **Recommendation: (a).** The benchmark runners are out of scope, and Phase A is useful on its own.
4. **task-driven-raw.**
   - (a) Fold it in. `pi-task-driven` with tool-less writing roles and `replyFile` uses the existing `workInstructions`/`candidateText` ports (Task 9).
   - (b) Delete it and accept `pi-task-driven` with tools on LiveCodeBench folders as its replacement.
   - **Recommendation: (a).** The brief asks for the behaviour to be reachable, and the ports already exist.
5. **best-of-N.**
   - (a) Delete it. Choosing among N runs by their public checks becomes a runner-side step in the follow-up plan.
   - (b) Keep it as a new general setting (for example `samples: N` on `pi-standard`).
   - **Recommendation: (a).** Please confirm.
6. **The single arm.**
   - (a) Use `pi-standard` with `configs/paper-lcb-single.json`, which carries the paper's solver prompt as text (pinned to `protocol.json` by a test).
   - (b) Let a settings value reference the protocol file (for example `"systemPrompt": {"protocol": "solver"}`).
   - (c) Add a special case for the single baseline.
   - **Recommendation: (a).** No special case and no new reference syntax. The cost is one copied string, guarded by a test.
7. **pi-gvs5h role names.**
   - (a) The paper's names: `primary_plan`, `ideation`, `primary_manage`, `worker`, `finalize`, `cutoff_summary`.
   - (b) Keep `planner`, `brainstormer`, `manager`, `worker`, `finalizer` and map them.
   - **Recommendation: (a).** Fewer mappings, and the parity requests compare role names directly. Existing `models.roles.planner` settings for `pi-gvs5h` stop applying, and Task 11 then refuses them.
8. **pi-task-driven's "one to twelve tasks".**
   - (a) Leave the wording (`src/pi/task-driven.ts:101`). It is pi-task-driven's own prompt, and nothing enforces it.
   - (b) Render it from `protocol.maxTasks`. This changes pi-task-driven's default prompt to "1 to 12".
   - **Recommendation: (a).**

## Risks

1. **Paper temperatures and reasoning models.**
   - OpenAI reasoning models may reject `temperature`, which ends a `pi-gvs5h` run as `infra_error`. Mitigation: `roles.<role>.temperature: null`.
   - pi-ai drops temperature for Anthropic when thinking is on, so the paper's temperatures apply only with thinking off. Both should be checked in the owner's first live smoke.
2. **The Python output-check path is not exercised offline.**
   - `prctl` is Linux-only, and this plan runs no Docker. Unit tests cover the TypeScript rule and framing with a stand-in runtime.
   - Owner smoke: build an LCB folder with `tests/lcb-folder.ts`, then run `chungus run --mode pi-gvs5h --config <folder>/.chungus.json` on Linux, where the checks run in the folder. Check that `verification/*.json` has `sample` fields and that a wrong program fails.
3. **The check environment differs from the old sample worker.**
   - The program now runs as `python3 solution.py` in `/tmp/checkout` with `CI=true`.
   - Removed: `PYTHONIOENCODING`, the 11 CPU-second ulimit (`public-samples.ts:89`) and the Python 3.12 assertion.
   - The program can now write files in the checkout.
   - A per-check `cpuSeconds` could be added later if time-limit fidelity matters.
4. **Per-mode refusal breaks shared settings files.** `research/round2/benchmark/settings/*.json` (18 files) carry `singleReview` and `publicSamplePolicy` and are used with `pi-task-driven` (`harbor-benchmark.json:20`), and with `pi-single-budgeted` in `test_benchmark_settings.py:90-96`. Tasks 10 and 11 are gated on this.
5. **Request shape.** The Agent sends the system prompt as a system message, with Pi's session metadata. Model-visible text matches the paper byte for byte, but the provider payload is not identical to the old direct `selected.stream` call. Some providers map system to developer.
6. **An identical write reuses cached check results** (`src/pi/repository.ts:162`) instead of rerunning the checks as the paper did. This is equivalent only for deterministic checks.
7. **Large patches.** On a repository without `replyFile`, CURRENT SOLUTION is the whole patch, unbounded. `fitContextWindow` trims history but not the prompt itself, so a very large diff can overflow the context window.
8. **LiveCodeBench folders must be Git repositories** with one commit (`resolveRepository`). The follow-up builder must `git init` and commit.
9. **Merge conflicts.** Tasks 2, 6, 7 and 9 all edit `src/pi/repository.ts`. They are sequential by design, and any other branch touching that file must rebase between waves.
10. **Benchmark history.** The old JSON-protocol `pi-gvs5h` and the new paper `pi-gvs5h` are different arms. Results from before Task 7 are not comparable.
11. **Dropped no-op verify checkpoints.** A problem with only functional samples now has no checks, so the paper's `{ran: false}` verify call and its checkpoint disappear (oracle case `unsupported`). The model sees no difference, but recorded ledgers differ.
12. **Reasoning text as the reply (upstream `openai_chat`).** Upstream's OpenAI-compatible backend uses the reasoning text as the reply when the content is empty (`orchestrator.py:194-197`). Chungus takes only text blocks (`replyText`), as upstream's Anthropic backend does (`orchestrator.py:315-316`). The oracle stubs this out, and it matters only for OpenAI-compatible models that return empty content (Task 8 review).
13. **Folding task-driven-raw into pi-task-driven: known differences** (Task 9). Behaviour is otherwise equal byte for byte in a side-by-side test. What still differs:
   - pi-task-driven's JSON parser also accepts a bare ``` fence, where run-raw.ts accepted only a `json`-tagged fence;
   - with the research entry-routing setting, the task can go to one `standard` session, where run-raw.ts ran its single-budgeted loop;
   - the run no longer records `rawReplyProtocol`;
   - a program error is reported before a metadata error (only the reason text differs).
   - the checkpoint ledger has no `solution.py` entry; the program is in the folder and its patch;
   - the candidate is saved as `change.patch` (the patch of the reply file), where run-raw.ts saved `candidate/solution.py`.
   Matching these would need a parser and routing just for this setup, which goes against one codebase. The raw settings (`configs/lcb-task-driven-raw.json`) set no temperatures, under the owner's temperature decision, and the equivalence test adds run-raw.ts's 0.3/0.2 as a user would.

## Benchmark-side dependencies on the deleted modes (for the follow-up plan)

- `extensions/native-benchmark.ts:23` has `expectedModes = ["single", "single-budgeted", "gvs5h-v2", "task-driven-raw"]`. The LCB smoke launches `launch` (import at `:11`) with `--mode condition.mode`.
- `extensions/index.ts` has help text naming `gvs5h-v2` (line 390 at `6ddb343`; Task 12 rewrites the text only, and the Task 10 gate leaves it out).
- `src/benchmark.ts`:
  - `:157` uses `parseMode` for condition modes;
  - `:164-165` splits raw and repository conditions on `mode.startsWith("pi-")`;
  - `:260` has `candidateFilename`, `solution.py` for non-`pi-` modes, used at `:266` and `:388`;
  - per-mode refusal applies only through `launch` with a settings file (`loadConfig(path, mode)`), so conditions must go that way.
- `research/round2/benchmark/prepare.ts`:
  - `:132` sets `singleReview: true` and `publicSamplePolicy: "strict"`;
  - `:173` reads `parseConfig(baseConfig).bestOfN`, a typecheck error once `bestOfN` goes;
  - `:191-193` holds the LCB mode list.
- `research/round2/benchmark/study.mjs`:
  - `:89-91` (`delete full.bestOfN`, `singleReview`, `publicSamplePolicy`);
  - `:101` (`task-driven-raw`);
  - `:128-135` (LCB modes and `bestOfN`).
- `research/round2/benchmark/prepare_lcb_smoke.py:29` has `EXPECTED_MODES`.
- `research/round2/benchmark/settings/*.json` (18 files) and `settings/README.md` carry `singleReview` and `publicSamplePolicy`.
  - `harbor-benchmark.json:20` uses them with `pi-task-driven`.
  - `test_benchmark_settings.py:33, 90-96` uses them with `pi-single-budgeted`.
  - `tests/variant-settings.test.ts:27` asserts their keys.
- Tests:
  - `research/round2/benchmark/prepare.test.ts:63, 110, 169`;
  - `study.test.mjs:64-89, 152`;
  - `evidence.test.mjs:68-88, 141`;
  - `native-study.test.ts`;
  - `tests/benchmark.test.ts:46-47, 55, 126-132`;
  - `tests/benchmark-progress.test.ts:93`;
  - `tests/benchmark-view.test.ts:23-113` (condition ids only);
  - `tests/native-benchmark.test.ts`.
- What the follow-up needs to build:
  - an LCB folder builder: `task.md` from `buildCodePrompt` (now in `tests/lcb-folder.ts`), an empty `solution.py`, and `.chungus.json` = `configs/paper-lcb-gvs5h.json` or `configs/paper-lcb-single.json` + output checks from the stdin samples (`ignoreExitCode: true`, `timeoutMs: 10000`), then `git init` and commit;
  - the candidate becomes `candidate/change.patch` (the `solution.py` diff) instead of `candidate/solution.py`, so `lcb_grade.py`/`lcb-oci.ts` read `solution.py` from the patched folder;
  - best-of-N selection by public checks over N runs, if Open question 5 keeps it.
