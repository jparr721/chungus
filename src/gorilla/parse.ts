import { fill, protocol } from "./protocol.ts";
import type { SampleResult } from "./types.ts";

export interface Task {
  readonly id: number;
  readonly desc: string;
  readonly status: "pending" | "in_progress" | "done";
  readonly result: "";
}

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

/** Python's text[start:end], counting code points as Python does. A negative bound counts from the end. It walks only from
 * the end a bound counts from, so a short slice at either end of a long text stays cheap. */
export function crop(text: string, start: number, end?: number): string {
  const from = codePointOffset(text, start);
  const to = end === undefined ? text.length : codePointOffset(text, end);
  return from < to ? text.slice(from, to) : "";
}

const isHigh = (unit: number) => unit >= 0xd800 && unit <= 0xdbff;
const isLow = (unit: number) => unit >= 0xdc00 && unit <= 0xdfff;

/** The UTF-16 offset of code point `bound`, clamped to the text; a surrogate pair is one code point, a lone surrogate one. */
function codePointOffset(text: string, bound: number): number {
  let offset = bound < 0 ? text.length : 0;
  if (bound < 0) {
    for (let count = -bound; count > 0 && offset > 0; count -= 1) {
      offset -= isLow(text.charCodeAt(offset - 1)) && isHigh(text.charCodeAt(offset - 2)) ? 2 : 1;
    }
  } else {
    for (let count = bound; count > 0 && offset < text.length; count -= 1) {
      offset += isHigh(text.charCodeAt(offset)) && isLow(text.charCodeAt(offset + 1)) ? 2 : 1;
    }
  }
  return offset;
}

export function stripThink(text: string): string {
  return trimPython(text.replace(/<think>.*?<\/think>/gs, ""));
}

export function stripCode(text: string): string {
  return trimPython(text.replace(/\x60{3}.*?\x60{3}/gs, () => protocol.notes.codeOmitted));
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
      if (tasks.length === protocol.maxTasks) break;
    }
  }
  return tasks;
}

export function parseNext(text: string): string {
  const first = parseBullets(text)[0] ?? trimPython(text);
  return trimPython(first.replace(nextMarker, ""));
}

export function extractPython(text: string): string {
  // Upstream opens a block at ```python or a bare ```, wherever it stands. Chungus asks for a block in the solution file's
  // language, so a fence that opens a line may also carry any info string without backticks, as in CommonMark; backticks
  // inside a line stay prose. Every block upstream reads, Chungus reads the same.
  const fence = new RegExp("(?:(?:^|\\n)[ \\t]*\\x60{3}[^\\n\\x60]*|\\x60{3}(?:python)?" + whitespace + "*)\\n(.*?)\\x60{3}", "s");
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
  const total = String(result.total);
  if (result.passed === result.total) return fill(protocol.feedback.passed, { total });
  const passed = String(result.passed);
  // A repository check that compares no output has no case to show: Chungus's own line names the check and its output's end.
  if (result.fail?.check !== undefined) {
    return fill(protocol.feedback.failedCheck, { passed, total, check: result.fail.check, got: result.fail.got });
  }
  return fill(protocol.feedback.failed, {
    passed,
    total,
    input: pythonRepr(result.fail?.input ?? ""),
    expected: pythonRepr(result.fail?.expected ?? ""),
    got: pythonRepr(result.fail?.got ?? ""),
  });
}
