import { readFile } from "node:fs/promises";
import { record, requiredText } from "../config.ts";
import type { PublicSample, ReferenceInput, ReferenceMode, ReferencePorts, SampleResult } from "../reference/index.ts";
import { sha256 } from "../storage/runs.ts";

function array(input: unknown, label: string): unknown[] {
  if (!Array.isArray(input)) throw new Error(`${label} must be an array`);
  return input;
}

function string(input: unknown, label: string): string {
  if (typeof input !== "string") throw new Error(`${label} must be a string`);
  return input;
}

function samples(input: unknown): PublicSample[] {
  return array(input, "public samples").map((item) => {
    const value = record(item, "sample");
    return { testtype: requiredText(value.testtype, "sample.testtype"),
      input: string(value.input, "sample.input"), output: string(value.output, "sample.output") };
  });
}

function resultOf(input: unknown): SampleResult {
  const value = record(input, "sample result");
  if (value.ran === false) return { ran: false };
  const { passed, total } = value;
  if (value.ran !== true || typeof passed !== "number" || typeof total !== "number"
      || !Number.isInteger(passed) || !Number.isInteger(total) || passed < 0 || passed > total || total < 1) {
    throw new Error("Invalid replay sample result");
  }
  const fail = passed === total ? null : record(value.fail, "failing sample");
  return { ran: true, passed, total, fail: fail && {
    input: string(fail.input, "fail.input"), expected: string(fail.expected, "fail.expected"), got: string(fail.got, "fail.got"),
  } };
}

export async function loadReferenceReplay(path: string, mode: ReferenceMode, caseId?: string) {
  const bytes = await readFile(path);
  const envelope = record(JSON.parse(bytes.toString("utf8")) as unknown, "replay");
  const selected = array(envelope.cases, "replay cases").map((entry) => record(entry, "replay case"))
    .find((entry) => entry.mode === mode && (caseId === undefined || entry.id === caseId));
  if (!selected) throw new Error(`No replay case for ${mode}${caseId ? `/${caseId}` : ""}`);
  const id = requiredText(selected.id, "replay case ID");
  const task = record(selected.task, "case task");
  const expected = record(selected.expected, "expected trace");
  const replies = array(selected.replies, "replies").map((entry) => {
    const row = record(entry, "reply");
    return { role: requiredText(row.role, "reply role"), text: string(row.text, "reply text"),
      finishReason: string(row.finishReason, "reply finish reason") };
  });
  const requests = array(expected.requests, "expected requests").map((entry) => record(entry, "expected request"));
  if (requests.length !== replies.length) throw new Error("Replay fixture request and reply counts differ");
  const verification = array(expected.verifications, "verifications").map((entry) => {
    const row = record(entry, "verification");
    return { candidate: string(row.candidate, "checked candidate"), cases: samples(row.cases), result: resultOf(row.result) };
  });
  const { strictFormat, maxRounds } = selected;
  if ((strictFormat !== "auto" && strictFormat !== "0" && strictFormat !== "1")
      || typeof maxRounds !== "number" || !Number.isSafeInteger(maxRounds)) throw new Error("Invalid replay settings");
  const input: ReferenceInput = { mode, maxRounds, strictFormat, model: requiredText(selected.model, "replay model"),
    questionContent: string(task.questionContent, "question text"), starterCode: string(task.starterCode, "starter code"),
    publicSamples: samples(task.publicSamples) };
  let call = 0;
  let check = 0;
  const ports: ReferencePorts = {
    async generate(request, signal) {
      signal.throwIfAborted();
      const reply = replies[call];
      const trace = requests[call++];
      if (!reply || !trace || request.role !== reply.role || request.role !== trace.role || request.temperature !== trace.temperature
          || JSON.stringify(request.messages) !== JSON.stringify(trace.messages)) {
        throw new Error(`Replay request ${call} diverged at ${request.role}`);
      }
      return reply;
    },
    async verify(code, tests, signal) {
      signal.throwIfAborted();
      const fixture = verification[check++];
      if (!fixture || code !== fixture.candidate || JSON.stringify(tests) !== JSON.stringify(fixture.cases)) {
        throw new Error(`Replay verification ${check} diverged`);
      }
      return fixture.result;
    },
  };
  return { id, digest: sha256(bytes), input, ports, verifyConsumption() {
    if (call !== replies.length || check !== verification.length) throw new Error("Replay did not consume its full trace");
  } };
}
