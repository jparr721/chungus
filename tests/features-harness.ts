// Shared offline fixture for the research feature tests (tests/features-*.test.ts).
// Every model is local: a Pi faux chat provider plays the roles, a scripted native classifier plays the
// decision model, and a stand-in OCI runtime answers repository checks. No network, Docker or credentials.
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, mock } from "node:test";
import { createProvider, fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import type { AssistantMessage, Context, FauxResponseFactory, Message } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { parseConfig } from "../src/config.ts";
import { startRepository } from "../src/pi/repository.ts";
import type { RepositoryMode } from "../src/pi/repository.ts";
import { createPiSession } from "../src/pi/session.ts";

export const TASK = "Update the value file so its value is correct";
/** Large observations, well above the default 1000-character observation budget. */
export const KEEP = "KEEP " + "k".repeat(3000);
export const DROP = "DROP " + "d".repeat(3000);
const CHAT = "chungus-features-faux";
const JUDGE = "chungus-features-judge";
const IMAGE = `local/features@sha256:${"a".repeat(64)}`;

export type Candidate = { readonly id: string; readonly text: string };
export type Scorer = (purpose: string, candidate: Candidate, query: string) => number;
export type Step = AssistantMessage | ((context: Context) => AssistantMessage);
export interface Decision { readonly purpose: string; readonly query: string; readonly candidates: readonly Candidate[] }
export interface Request {
  readonly role: string;
  readonly prompt: string;
  readonly messages: readonly Message[];
  readonly tools: readonly string[];
  /** The instruction text of the request's system messages. */
  readonly system: string;
  /** The temperature Pi passed to the provider, if any. */
  readonly temperature: number | undefined;
}
export interface RunOptions {
  readonly research?: unknown;
  /** Configure one repository check through the stand-in OCI runtime: it passes when a file says value=GOOD. */
  readonly checks?: boolean;
  readonly maxRounds?: number;
  readonly score?: Scorer;
  /** More settings (for example roles and replyFile), spread over the fixture's own; repo merges field by field. */
  readonly settings?: Record<string, unknown>;
}
export type Event = Record<string, unknown> & { type: string };

export const say = (reply: string) => fauxAssistantMessage(reply);
export const json = (value: unknown) => say(JSON.stringify(value));
export const tool = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
  fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
export const write = (text: string) => tool("repo_write", { path: "src/value.txt", text });
export const read = (file: string) => tool("repo_read", { path: `src/${file}` });

/** Research settings with every field explicit, overridable per test. */
export function research(overrides: { rollback?: boolean; scheduler?: object; context?: object; decision?: object } = {}) {
  return {
    rollback: overrides.rollback ?? false,
    scheduler: { order: "ordered", manager: "blocked", managerRetries: 1, finalizer: true, earlyStop: false, entryRouting: false,
      effort: "fixed", effortLevels: ["low", "medium", "high"], ...overrides.scheduler },
    context: { selection: "full", maxChars: 1_000_000, compaction: "off", observationChars: 1000, recentObservations: 2,
      retrieve: false, retrievalLimit: 3, minScore: 0.6, ...overrides.context },
    decision: { mode: "disabled", threshold: 0.6, ...overrides.decision },
  };
}
/** The scripted decision model, as a model-backed research.decision section. */
export const judge = { mode: "native-classifier", model: { provider: JUDGE, id: "judge" }, threshold: 0.6 };

/** Pi declares tools on system messages; replaying them in order gives the tools offered to the model. */
function offeredTools(messages: readonly Message[]): string[] {
  const offered = new Set<string>();
  for (const message of messages) if (message.role === "system") {
    for (const { name } of message.toolsAdded ?? []) offered.add(name);
    for (const { name } of message.toolsRemoved ?? []) offered.delete(name);
  }
  return [...offered];
}

function text(message: Message | undefined): string {
  if (!message || (message.role !== "user" && message.role !== "system")) return "";
  return typeof message.content === "string" ? message.content
    : message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("");
}

export async function featureFixture() {
  mock.method(globalThis, "fetch", async () => { throw new Error("Network is disabled for feature fixtures"); });
  const root = await mkdtemp(join(tmpdir(), "chungus-features-"));
  after(() => rm(root, { recursive: true, force: true }));
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null,
    allowModelNetwork: false, refreshOnCreate: false });
  const cost = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
  const faux = fauxProvider({ provider: CHAT, models: [{ id: "main", reasoning: true, cost }] });
  runtime.registerNativeProvider(faux.provider);
  let scorer: Scorer = () => 0;
  const decisions: Decision[] = [];
  runtime.registerNativeProvider(createProvider({ id: JUDGE, auth: { apiKey: { name: "Fixture", resolve: async () => ({ auth: {} }) } },
    models: [{ type: "classifier", api: "features-judge", provider: JUDGE, id: "judge", name: "Feature judge",
      baseUrl: "http://localhost:0", input: ["text"], cost, contextWindow: 1_000_000 }],
    classifiers: { "features-judge": { async classify(model, context) {
      const state = structuredClone(context.state) as unknown as Decision;
      decisions.push(state);
      return { api: model.api, provider: model.provider, model: model.id, stopReason: "stop", timestamp: Date.now(),
        answers: Object.fromEntries(state.candidates.map((candidate, index) =>
          [`item_${index}`, { type: "bool" as const, probability: scorer(state.purpose, candidate, state.query) }])) };
    } } } }));
  const registry = new ModelRegistry(runtime);
  const host = createPiSession(registry, registry.find(CHAT, "main")!, "medium");

  const source = join(root, "source");
  await mkdir(join(source, "src"), { recursive: true });
  await writeFile(join(source, "src", "value.txt"), "value=BASE\n");
  await writeFile(join(source, "src", "keep.txt"), KEEP);
  await writeFile(join(source, "src", "drop.txt"), DROP);
  const git = (...args: string[]) => execFileSync("git", ["-C", source, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
  git("init", "--template=");
  git("add", "src");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "fixture");

  // A stand-in for `docker`: the check passes exactly when the streamed checkout contains value=GOOD.
  const state = join(root, "oci");
  await mkdir(state);
  const ociRuntime = join(root, "runtime.mjs");
  await writeFile(ociRuntime, `#!/usr/bin/env node
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const [scope, action] = args;
const exitFile = (id) => join(${JSON.stringify(state)}, id);
if (scope === "image") process.stdout.write(JSON.stringify({ Id: "sha256:" + "c".repeat(64), Os: "linux", Config: {} }));
else if (action === "create") process.stdout.write(createHash("sha256").update(args[args.indexOf("--name") + 1]).digest("hex"));
else if (action === "start") {
  const chunks = [];
  process.stdin.on("data", (chunk) => chunks.push(chunk));
  process.stdin.on("end", () => {
    const pass = Buffer.concat(chunks).includes("value=GOOD");
    writeFileSync(exitFile(args.at(-1)), pass ? "0" : "1");
    process.stdout.write("CHUNGUS_REPOSITORY_CHECK_STARTED\\n" + (pass ? "ok\\n" : "value is not GOOD\\n"));
    process.exitCode = pass ? 0 : 1;
  });
} else if (action === "inspect") process.stdout.write(JSON.stringify({ Status: "exited", Error: "", ExitCode: Number(readFileSync(exitFile(args.at(-1)), "utf8")) }));
else if (action !== "rm") process.exit(2);
`);
  await chmod(ociRuntime, 0o755);
  const output = join(root, "runs");

  async function run(mode: RepositoryMode, options: RunOptions, steps: readonly Step[]) {
    // Chungus edits the folder itself, so every case starts from the committed fixture, not the last case's edits.
    git("checkout", "--", "."); git("clean", "-fdq");
    const recorded: Omit<Request, "role" | "prompt">[] = [];
    faux.setResponses(steps.map((step): FauxResponseFactory => (context, options) => {
      recorded.push({ messages: structuredClone(context.messages), tools: offeredTools(context.messages),
        system: context.messages.filter(({ role }) => role === "system").map(text).filter(Boolean).join("\n"), temperature: options?.temperature });
      return typeof step === "function" ? step(context) : step;
    }));
    scorer = options.score ?? (() => 0);
    decisions.length = 0;
    const { repo, ...settings } = options.settings ?? {};
    const config = parseConfig({ output,
      repo: { allowedPaths: ["src"], ...(options.checks ? { checks: [{ id: "unit", argv: ["fixture-check"] }] } : {}), ...repo as object | undefined },
      ...(options.checks ? { sandbox: { image: IMAGE, runtime: ociRuntime } } : {}),
      ...(options.maxRounds === undefined ? {} : { maxRounds: options.maxRounds }),
      ...(options.research === undefined ? {} : { research: options.research }), ...settings });
    const handle = await startRepository(mode, config, { repo: source, task: TASK, pi: host });
    const result = await handle.result;
    const events = (await readFile(join(result.directory, "events.jsonl"), "utf8")).trim().split("\n")
      .map((line) => JSON.parse(line) as Event);
    // Role requests are sequential, so chat dispatches and faux requests pair up in order.
    const chatRoles = events.filter(({ type, role }) => type === "inference_start" && !String(role).startsWith("decision:"))
      .map(({ role }) => String(role));
    const requests: Request[] = recorded.map((request, index) =>
      ({ ...request, role: chatRoles[index] ?? "unknown", prompt: text(request.messages.find(({ role }) => role === "user")) }));
    const patch = await readFile(join(result.directory, "attempts", "initial", "candidate", "change.patch"), "utf8").catch(() => "");
    const dispatched = new Map(events.filter(({ type }) => type === "inference_start").map(({ id, role }) => [id, String(role)]));
    return {
      result, events, requests, patch, decisions: [...decisions],
      summary: result.summary as Record<string, unknown>,
      roles: events.filter(({ type }) => type === "role").map(({ role }) => String(role)),
      of: (type: string) => events.filter((event) => event.type === type),
      /** The prompt each role started with (the first request of that role). */
      prompt: (role: string) => requests.find((request) => request.role === role)?.prompt,
      /** The request a role sent last, after all of its tool results. */
      last: (role: string) => requests.findLast((request) => request.role === role),
      /** The thinking level each of a role's model requests asked Pi for. */
      levels: (role: string) => events.filter(({ type, id }) => type === "inference_end" && dispatched.get(id) === role)
        .map(({ requestedThinkingLevel }) => requestedThinkingLevel),
      unused: faux.getPendingResponseCount(),
    };
  }
  return { run };
}

/** The text of every tool result in a request, in order. */
export function observations(request: Request | undefined): string[] {
  return (request?.messages ?? []).flatMap((message) => message.role === "toolResult"
    ? [message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("")] : []);
}
