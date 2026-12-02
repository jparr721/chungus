// The paper's LiveCodeBench setup as a Chungus user has it: a Git folder with the problem and an empty solution.py, output
// checks from the public stdin samples, and a faux Pi that replays the upstream oracle's scripted replies. No network.
import { readFileSync } from "node:fs";
import { mock } from "node:test";
import type { TestContext } from "node:test";
import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { CheckSpec } from "../src/config.ts";
import type { PublicSample, ReferenceReply, SampleResult } from "../src/reference/index.ts";
import { createPiSession } from "../src/pi/session.ts";
import type { PiSession } from "../src/pi/session.ts";
import { project } from "./workspace-fixture.ts";

// Fixture produced by reference/upstream-oracle.py from the upstream Python source
// pinned in reference/manifest.json, with scripted model replies. Never edit by hand.
export interface OracleRequest { role: string; model: string; temperature: number; messages: { role: string; content: string }[] }
export interface OracleVerification { candidate: string; cases: PublicSample[]; result: SampleResult; feedback: string }
export interface OracleCase {
  id: string;
  mode: "single" | "gvs5h-v2";
  model: string;
  maxRounds: number;
  strictFormat: "auto" | "0" | "1";
  task: { questionContent: string; starterCode: string; publicSamples: PublicSample[] };
  replies: (ReferenceReply & { role: string })[];
  expected: {
    requests: OracleRequest[];
    ledger: Record<string, string>;
    raw: string;
    submission: string;
    finishReason: string | null;
    truncatedCalls: number;
    nCalls: number;
    benchmarkStatus: string;
    transitions: { symbol: string; after: Record<string, string> }[];
    verifications: OracleVerification[];
    logs: string[];
  };
}
export interface Oracle {
  sourceCommit: string;
  sourceSha256: Record<string, string>;
  defaults: Record<string, unknown>;
  cases: OracleCase[];
}

export const oracle = JSON.parse(readFileSync(new URL("../reference/fixtures/upstream-oracle.json", import.meta.url), "utf8")) as Oracle;

/** A committed Git folder holding the problem as task.md and an empty solution.py, as the paper's workspace starts. */
export async function lcbFolder(t: TestContext, problem: string): Promise<string> {
  return (await project(t, { "task.md": problem, "solution.py": "" })).source;
}

/** The public stdin samples as output checks on solution.py, the way the paper's verifier runs them. */
export function sampleChecks(samples: readonly PublicSample[]): CheckSpec[] {
  return samples.filter(({ testtype }) => testtype.toLowerCase().includes("stdin")).map(({ input, output }, index) => ({
    id: `sample-${index + 1}`, argv: ["python3", "solution.py"], stdin: input, stdout: output, ignoreExitCode: true, timeoutMs: 10_000,
  }));
}

/** A faux provider `offline` with one model per oracle model id (`offline/<id>`), none of them reasoning, as the oracle's. */
export async function fauxPi(models: readonly string[]) {
  mock.method(globalThis, "fetch", async () => { throw new Error("Network is disabled for LiveCodeBench fixtures"); });
  const ids = [...new Set(models.map((model) => {
    const [provider, id] = model.split("/", 2);
    if (provider !== "offline" || !id) throw new Error(`Not an offline oracle model: ${model}`);
    return id;
  }))];
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null,
    allowModelNetwork: false, refreshOnCreate: false });
  const faux = fauxProvider({ provider: "offline", models: ids.map((id) => ({ id, reasoning: false })) });
  runtime.registerNativeProvider(faux.provider);
  const registry = new ModelRegistry(runtime);
  return {
    faux,
    pi(model: string): PiSession {
      const found = registry.find("offline", model.slice("offline/".length));
      if (!found) throw new Error(`No faux model ${model}`);
      return createPiSession(registry, found, "off");
    },
  };
}

/** An oracle reply as Pi's provider returns it. A provider failure the paper retried to exhaustion is a permanent one here
 * (401), so Pi does not retry it. */
export function toFaux(reply: ReferenceReply): AssistantMessage {
  if (reply.infraExhausted) return fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 Unauthorized" });
  return fauxAssistantMessage(reply.text, { stopReason: reply.finishReason === "length" ? "length" : "stop" });
}
