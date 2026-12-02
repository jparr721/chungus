export type ReferenceRole =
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

export interface V2Ledger {
  readonly "task.md": string;
  readonly "plan.md": string;
  readonly "tasks.json": string;
  readonly "notes.md": string;
  readonly "solution.py": string;
  readonly "answer.md": string;
}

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
  readonly ledger: V2Ledger;
  readonly rounds: number;
  readonly candidateRevision: number;
  readonly verification: ReferenceVerification | null;
}
