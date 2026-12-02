export type ReferenceMode = "single" | "gvs5h-v2";

export type ReferenceRole =
  | "single"
  | "primary_plan"
  | "ideation"
  | "primary_manage"
  | `worker:${number}`
  | "cutoff_summary"
  | "finalize";

export interface ReferenceMessage {
  readonly role: "system" | "user";
  readonly content: string;
}

export interface ReferenceRequest {
  readonly role: ReferenceRole;
  readonly messages: readonly ReferenceMessage[];
  readonly temperature: number;
}

export interface ReferenceReply {
  readonly text: string;
  readonly finishReason?: string | null;
  readonly infraExhausted?: boolean;
}

export interface PublicSample {
  readonly testtype: string;
  readonly input: string;
  readonly output: string;
}

export interface SampleFailure {
  readonly input: string;
  readonly expected: string;
  readonly got: string;
  /** A failed repository check that compares no output: its id. `got` is then the end of its output. */
  readonly check?: string;
}

export type SampleResult =
  | { readonly ran: false }
  | { readonly ran: true; readonly passed: number; readonly total: number; readonly fail: SampleFailure | null };

export interface ReferenceInput {
  readonly mode: ReferenceMode;
  readonly problem?: string;
  readonly questionContent?: string;
  readonly starterCode?: string;
  readonly publicSamples?: readonly PublicSample[];
  readonly maxRounds?: number;
  readonly strictFormat?: "auto" | "0" | "1" | boolean;
  readonly model?: string;
  readonly signal?: AbortSignal;
}

export interface ReferencePorts {
  readonly generate: (request: ReferenceRequest, signal: AbortSignal) => Promise<ReferenceReply>;
  readonly verify: (code: string, tests: readonly PublicSample[], signal: AbortSignal) => Promise<SampleResult>;
  readonly checkpoint?: (checkpoint: ReferenceCheckpoint) => void | Promise<void>;
}

interface SingleLedger {
  readonly "task.md": string;
}

export interface V2Ledger extends SingleLedger {
  readonly "plan.md": string;
  readonly "tasks.json": string;
  readonly "notes.md": string;
  readonly "solution.py": string;
  readonly "answer.md": string;
}

export type ReferenceLedger = SingleLedger | V2Ledger;
export type ReferenceReason = "single" | "done" | "repeat" | "no_next_task" | "round_limit";
export type ReferenceStatusClass = "ok" | "infra" | "truncated" | "empty_stop";

export interface ReferenceVerification {
  readonly candidateRevision: number;
  readonly result: SampleResult;
}

export type ReferencePhase =
  | "init"
  | ReferenceRole
  | "verify"
  | "complete";

export interface ReferenceCheckpoint {
  readonly phase: ReferencePhase;
  readonly ledger: ReferenceLedger;
  readonly rounds: number;
  readonly candidateRevision: number;
  readonly verification: ReferenceVerification | null;
}

export interface ReferenceResult {
  readonly mode: ReferenceMode;
  readonly raw: string;
  readonly submission: string;
  readonly candidate: string;
  readonly ledger: ReferenceLedger;
  readonly reason: ReferenceReason;
  readonly rounds: number;
  readonly finishReason: string | null;
  readonly nCalls: number;
  readonly truncatedCalls: number;
  readonly verification: ReferenceVerification | null;
  readonly candidateRevision: number;
  readonly statusClass: ReferenceStatusClass;
}
