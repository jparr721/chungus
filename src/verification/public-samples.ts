import { trimPython } from "../reference/parse.ts";
import type { PublicSample, SampleResult } from "../reference/types.ts";
import { OciInfrastructureError, runOci, type OciOptions } from "./oci.ts";
import { pythonSampleWorker } from "./python-sample-worker.ts";

const MAX_FRAME_BYTES = 4 * 1_048_576;
const HELPER_TIMEOUT_MS = 20_000;

interface WorkerResponse {
  status: "exit" | "timeout" | "output_limit" | "decode_error";
  exitCode: number;
  stdout: string;
  stderr: string;
  got: string;
}

export type PublicSampleCase = Omit<WorkerResponse, "got"> & { passed: boolean };
type RanSamples = Extract<SampleResult, { ran: true }>;
export type PublicSampleVerification = { ran: false } | (RanSamples & { cases: PublicSampleCase[] });

function prefix(value: string, length: number): string {
  let result = "";
  for (const character of value) {
    if (length === 0) break;
    result += character;
    length -= 1;
  }
  return result;
}

function createFrame(code: string, input: string): Buffer {
  const body = Buffer.from(JSON.stringify({ code, input }), "utf8");
  if (body.length > MAX_FRAME_BYTES) {
    throw new OciInfrastructureError("The public sample input exceeds the sandbox transfer limit");
  }
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  return Buffer.concat([length, body]);
}

function isWorkerResponse(value: unknown): value is WorkerResponse {
  if (typeof value !== "object" || value === null) return false;
  return (
    "status" in value && (value.status === "exit" || value.status === "timeout"
      || value.status === "output_limit" || value.status === "decode_error")
    && "exitCode" in value && typeof value.exitCode === "number" && Number.isSafeInteger(value.exitCode)
    && "stdout" in value && typeof value.stdout === "string"
    && "stderr" in value && typeof value.stderr === "string"
    && "got" in value && typeof value.got === "string"
  );
}

function readWorkerResponse(stdout: Buffer): WorkerResponse {
  let response: unknown;
  try {
    response = JSON.parse(stdout.toString("utf8"));
  } catch (error) {
    throw new OciInfrastructureError("The isolated public verifier returned malformed JSON", { cause: error });
  }
  if (!isWorkerResponse(response)) {
    throw new OciInfrastructureError("The isolated public verifier returned an invalid result");
  }
  return response;
}

export function sampleMatches(evidence: Pick<WorkerResponse, "status" | "exitCode">, got: string, expected: string, policy: "reference" | "strict"): boolean {
  return got === expected && (policy === "reference" ? evidence.status !== "output_limit" : evidence.status === "exit" && evidence.exitCode === 0);
}

export function createPublicSampleVerifier(options: OciOptions, policy: "reference" | "strict" = "reference") {
  return async function verifyPublicSamples(
    code: string,
    tests: readonly PublicSample[],
    signal: AbortSignal,
  ): Promise<PublicSampleVerification> {
    signal.throwIfAborted();
    const samples = tests.filter((test) => test.testtype.toLowerCase().includes("stdin"));
    if (!trimPython(code) || samples.length === 0) return { ran: false };

    let passed = 0;
    let fail: RanSamples["fail"] = null;
    const cases: PublicSampleCase[] = [];
    for (const sample of samples) {
      const result = await runOci(options, {
        entrypoint: "python3",
        args: ["-I", "-B", "-c", pythonSampleWorker],
        stdin: createFrame(code, sample.input),
        timeoutMs: HELPER_TIMEOUT_MS,
        cpuSeconds: 11,
      }, signal);
      signal.throwIfAborted();
      if (result.status !== "exit" || result.exitCode !== 0 || result.stderr.length > 0) {
        throw new OciInfrastructureError("The isolated public verifier could not complete the sample");
      }

      const { got, ...evidence } = readWorkerResponse(result.stdout);
      const expected = trimPython(sample.output);
      const matches = sampleMatches(evidence, got, expected, policy);
      cases.push({ ...evidence, passed: matches });
      if (matches) passed += 1;
      else if (fail === null) fail = { input: prefix(sample.input, 600), expected: prefix(expected, 400), got: prefix(got, 400) };
    }
    return { ran: true, passed, total: samples.length, fail, cases };
  };
}
