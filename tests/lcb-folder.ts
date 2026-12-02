// The paper's LiveCodeBench setup as a Chungus user has it: a Git folder with the problem and an empty solution.py, and a faux
// Pi that replays the upstream oracle's scripted replies. No network.
import { readFileSync } from "node:fs";
import { mock } from "node:test";
import type { TestContext } from "node:test";
import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { fill, protocol } from "../src/gorilla/protocol.ts";
import type { SampleResult } from "../src/gorilla/types.ts";
import { createPiSession } from "../src/pi/session.ts";
import type { PiSession } from "../src/pi/session.ts";
import { project } from "./workspace-fixture.ts";

// Fixture produced by reference/upstream-oracle.py from the upstream Python source
// pinned in reference/manifest.json, with scripted model replies. Never edit by hand.
export interface OracleRequest { role: string; model: string; temperature: number; messages: { role: string; content: string }[] }
export interface OracleSample { testtype: string; input: string; output: string }
export interface OracleReply { text: string; finishReason?: string | null; infraExhausted?: boolean }
export interface OracleVerification { candidate: string; cases: OracleSample[]; result: SampleResult; feedback: string }
export interface OracleCase {
  id: string;
  mode: "single" | "gvs5h-v2";
  model: string;
  maxRounds: number;
  strictFormat: "auto" | "0" | "1";
  task: { questionContent: string; starterCode: string; publicSamples: OracleSample[] };
  replies: (OracleReply & { role: string })[];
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

export function buildCodePrompt({ questionContent, starterCode }: {
  readonly questionContent: string;
  readonly starterCode?: string;
}): string {
  const question = fill(protocol.user.codeQuestion, { question: questionContent });
  if (starterCode) return question + fill(protocol.user.codeStarter, { format: protocol.prompts.formatStarter, starter: starterCode });
  return question + fill(protocol.user.codeStdin, { format: protocol.prompts.formatStdin });
}

/** A committed Git folder holding the problem as task.md and an empty solution.py, as the paper's workspace starts. */
export async function lcbFolder(t: TestContext, problem: string): Promise<string> {
  return (await project(t, { "task.md": problem, "solution.py": "" })).source;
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
export function toFaux(reply: OracleReply): AssistantMessage {
  if (reply.infraExhausted) return fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 Unauthorized" });
  return fauxAssistantMessage(reply.text, { stopReason: reply.finishReason === "length" ? "length" : "stop" });
}
