import { protocol } from "./protocol.ts";
import type { SampleResult } from "./types.ts";

export interface Task {
  readonly id: number;
  readonly desc: string;
  readonly status: "pending" | "in_progress" | "done";
  readonly result: "";
}

export const MAX_TASKS = protocol.maxTasks;
export const MAX_PLAN_CHARS = protocol.maxPlanChars;
export const MAX_NOTES_CHARS = protocol.maxNotesChars;

const whitespaceChars = "\\u0009-\\u000d\\u001c-\\u0020\\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const whitespace = "[" + whitespaceChars + "]";
const edgeWhitespace = new RegExp("^" + whitespace + "+|" + whitespace + "+$", "gu");
const sectionPatterns = [
  new RegExp("^#{1,3}" + whitespace + "*([A-Za-z_]+)" + whitespace + "*$"),
  new RegExp("^\\*\\*([A-Za-z_]+)\\*\\*" + whitespace + "*:?" + whitespace + "*$"),
  new RegExp("^([A-Z_]{3,})" + whitespace + "*:" + whitespace + "*$"),
];
const bullet = new RegExp("^" + whitespace + "*(?:[-*]|\\p{Nd}+[.)])" + whitespace + "+(.*[^" + whitespaceChars + "])", "u");
const taskStatus = new RegExp("^\\[" + whitespace + "*([A-Za-z_ \\u0130\\u0131\\u017f\\u212a]+?)" + whitespace + "*\\]" + whitespace + "*(.*)", "u");
const nextMarker = new RegExp("^[-*]" + whitespace + "*");

export function trimPython(text: string): string {
  return text.replace(edgeWhitespace, "");
}

function splitPythonLines(text: string): string[] {
  const lines = text.split(/\r\n|[\n\r\v\f\u001c-\u001e\u0085\u2028\u2029]/u);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

export function crop(text: string, start: number, end?: number): string {
  return [...text].slice(start, end).join("");
}

export function stripThink(text: string): string {
  return trimPython(text.replace(/<think>.*?<\/think>/gs, ""));
}

export function stripCode(text: string): string {
  return trimPython(text.replace(/\x60{3}.*?\x60{3}/gs, "[code omitted -- approach only]"));
}

export function parseSections(text: string): ReadonlyMap<string, string> {
  const sections = new Map<string, string>();
  let current: string | undefined;
  let buffer: string[] = [];

  for (const line of splitPythonLines(stripThink(text))) {
    const header = trimPython(line);
    const name = sectionPatterns.flatMap((pattern) => pattern.exec(header)?.[1] ?? [])[0];
    if (name === undefined) {
      buffer.push(line);
      continue;
    }
    if (current !== undefined) sections.set(current, trimPython(buffer.join("\n")));
    current = name.toUpperCase();
    buffer = [];
  }

  if (current !== undefined) sections.set(current, trimPython(buffer.join("\n")));
  return sections;
}

export function parseBullets(text: string): string[] {
  return splitPythonLines(text).flatMap((line) => {
    const value = bullet.exec(line)?.[1];
    return value === undefined ? [] : [trimPython(value)];
  });
}

export function parseTasks(text: string): Task[] {
  const tasks: Task[] = [];
  for (const item of parseBullets(text)) {
    const match = taskStatus.exec(item);
    const tag = match?.[1]?.toLowerCase().replace(/[ _]/g, "");
    const desc = trimPython(match?.[2] ?? item);
    if (desc) {
      const status = tag === "done" ? "done" : tag === "wip" || tag === "inprogress" ? "in_progress" : "pending";
      tasks.push({ id: tasks.length + 1, desc, status, result: "" });
      if (tasks.length === MAX_TASKS) break;
    }
  }
  return tasks;
}

export function parseNext(text: string): string {
  const first = parseBullets(text)[0] ?? trimPython(text);
  return trimPython(first.replace(nextMarker, ""));
}

export function extractPython(text: string): string {
  const fence = new RegExp("\\x60{3}(?:python)?" + whitespace + "*\\n(.*?)\\x60{3}", "s");
  return trimPython(fence.exec(stripThink(text))?.[1] ?? "");
}

export function extractSubmission(text: string): string {
  const lines = text.split("\n");
  const fences = lines.flatMap((line, index) => line.includes("\x60\x60\x60") ? [index] : []);
  const open = fences.at(-2);
  const close = fences.at(-1);
  return open === undefined ? "" : lines.slice(open + 1, close).join("\n");
}

export function serializeTasks(tasks: readonly Task[]): string {
  return JSON.stringify(tasks, null, 2).replace(/[\u007f-\uffff]/g, (char) =>
    "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));
}

function pythonRepr(text: string): string {
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'";
  const escaped = [...text].map((char) => {
    if (char === quote || char === "\\") return "\\" + char;
    if (char === "\n") return "\\n";
    if (char === "\r") return "\\r";
    if (char === "\t") return "\\t";
    if (char === " " || !/[\p{C}\p{Z}]/u.test(char)) return char;
    const code = char.codePointAt(0) ?? 0;
    const hex = code.toString(16);
    if (code < 0x100) return "\\x" + hex.padStart(2, "0");
    if (code < 0x10000) return "\\u" + hex.padStart(4, "0");
    return "\\U" + hex.padStart(8, "0");
  }).join("");
  return quote + escaped + quote;
}

export function sampleFeedback(result: SampleResult): string {
  if (!result.ran) return "";
  if (result.passed === result.total) {
    return "[SAMPLE TESTS: PASSED all " + result.total + " public samples -- the solution looks correct.] ";
  }
  const input = pythonRepr(result.fail?.input ?? "");
  const expected = pythonRepr(result.fail?.expected ?? "");
  const got = pythonRepr(result.fail?.got ?? "");
  return "[SAMPLE TESTS: FAILED -- passed " + result.passed + "/" + result.total +
    ". The current solution is WRONG. First failing case: input=" + input +
    " expected=" + expected + " got=" + got + ". Fix the bug or, if this approach keeps " +
    "failing, switch to a DIFFERENT approach.] ";
}
