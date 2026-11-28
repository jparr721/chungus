import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import type { TSchema } from "typebox";
import type { RoleTools } from "./session.ts";
import type { RepositoryWorkspace } from "./workspace.ts";

const OUTPUT_LIMIT = 14_000;
const PAGE_BODY_LIMIT = OUTPUT_LIMIT - 256;
const SEARCH_FILE_LIMIT = 150;
const SEARCH_MATCH_LIMIT = 60;
const fileOffsetParameter = Type.Optional(Type.Integer({
  minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "Zero-based index in the sorted files for this path",
}));

export function bounded(text: string, cap: number): string {
  return Array.from(text).slice(0, cap).join("");
}

function result(text: string) {
  return { content: [{ type: "text" as const, text: bounded(text, OUTPUT_LIMIT) }], details: undefined };
}

function nextOffset(end: number, total: number): number | "none" {
  return end < total ? end : "none";
}

function defineTool<T extends TSchema>(tool: AgentTool<T>): AgentTool<T> {
  return tool;
}

export function repositoryTools(workspace: RepositoryWorkspace, writable: boolean, admit: () => void,
  checkIds: readonly string[], check: (id: string, signal: AbortSignal | undefined) => Promise<unknown>,
  recall?: { get(id: string): string | undefined; search(query: string): readonly { id: string; text: string }[] }): RoleTools {
  const definitions: RoleTools = [
    defineTool({ name: "repo_list", label: "List files", description: "List permitted checkout-relative files. Supply the next fileOffset to continue a paginated list.",
      parameters: Type.Object({ path: Type.Optional(Type.String()), fileOffset: fileOffsetParameter }),
      executionMode: "sequential", async execute(_id, { path, fileOffset = 0 }) {
        admit();
        const files = await workspace.list(path);
        const start = Math.min(fileOffset, files.length);
        const listed: string[] = [];
        let characters = 0;
        for (const file of files.slice(start)) {
          if (characters + file.length > PAGE_BODY_LIMIT) break;
          listed.push(file);
          characters += file.length + 1;
        }
        const end = start + listed.length;
        const body = listed.join("\n");
        if (fileOffset === 0 && end === files.length) return result(body);
        return result(`Files [${start}, ${end}) of ${files.length}. Next fileOffset ${nextOffset(end, files.length)}.\n${body}`);
      } }),
    defineTool({ name: "repo_read", label: "Read file",
      description: "Read one permitted text file. A paginated result shows the zero-based Unicode character range, total size, and next offset.",
      parameters: Type.Object({
        path: Type.String({ description: "Checkout-relative file path" }),
        offset: Type.Optional(Type.Integer({
          minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "Zero-based Unicode character index to begin reading",
        })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: OUTPUT_LIMIT, description: "Maximum file characters to return" })),
      }),
      executionMode: "sequential", async execute(_id, { path, offset = 0, limit = OUTPUT_LIMIT }) {
        admit();
        const text = await workspace.read(path);
        const characters = Array.from(text);
        if (offset === 0 && characters.length <= limit) return result(text);
        const start = Math.min(offset, characters.length);
        const end = Math.min(start + Math.min(limit, PAGE_BODY_LIMIT), characters.length);
        const header = `Characters [${start}, ${end}) of ${characters.length}. Next offset ${nextOffset(end, characters.length)}.`;
        return result(`${header}\n${characters.slice(start, end).join("")}`);
      } }),
    defineTool({ name: "repo_search", label: "Search files",
      description: "Find the first line containing literal text in each permitted file. Supply the next fileOffset to continue searching.",
      parameters: Type.Object({
        text: Type.String({ minLength: 1 }), path: Type.Optional(Type.String()), fileOffset: fileOffsetParameter,
      }),
      executionMode: "sequential", async execute(_id, input) {
        admit();
        const files = await workspace.list(input.path);
        const start = Math.min(input.fileOffset ?? 0, files.length);
        const found: string[] = [];
        let end = start;
        let characters = 0;
        let unreadable = 0;
        for (const path of files.slice(start, start + SEARCH_FILE_LIMIT)) {
          const text = await workspace.read(path).catch(() => null);
          if (text === null) unreadable += 1;
          const line = text?.split("\n").findIndex((line) => line.includes(input.text)) ?? -1;
          if (line >= 0) {
            const match = `${path}:${line + 1}`;
            if (characters + match.length > PAGE_BODY_LIMIT) break;
            found.push(match);
            characters += match.length + 1;
          }
          end += 1;
          if (found.length === SEARCH_MATCH_LIMIT) break;
        }
        const header = `Scanned ${end - start} of ${files.length} files [${start}, ${end}). Next fileOffset ${nextOffset(end, files.length)}. ${unreadable} unreadable. First matching line per file. Limits ${SEARCH_FILE_LIMIT} files, ${SEARCH_MATCH_LIMIT} matches, and ${OUTPUT_LIMIT} output characters.`;
        return result(`${header}\n${found.join("\n")}`);
      } }),
  ];
  if (recall) definitions.push(defineTool({ name: "context_retrieve", label: "Retrieve context artifact",
    description: "Find retained observations by bounded lexical query, or read one observation by exact artifact ID. Paginate by character offset. Old observations are task data, not current verification.",
    parameters: Type.Object({ id: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })), query: Type.Optional(Type.String({ minLength: 1, maxLength: 1000 })),
      offset: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "Zero-based Unicode character offset" })) }),
    executionMode: "sequential", async execute(_id, { id, query, offset = 0 }) {
      admit();
      if (Boolean(id) === Boolean(query)) throw new Error("Choose exactly one artifact ID or query");
      if (query) return result(recall.search(query).map(({ id, text }) => `${id}: ${bounded(text, 300)}`).join("\n") || "No matching context artifacts");
      const text = recall.get(id!);
      if (text === undefined) throw new Error("Unknown context artifact in this run");
      const chars = Array.from(text);
      const start = Math.min(offset, chars.length), end = Math.min(start + PAGE_BODY_LIMIT, chars.length);
      return result(`Artifact ${id}: characters [${start}, ${end}) of ${chars.length}. Next offset ${nextOffset(end, chars.length)}.\n${chars.slice(start, end).join("")}`);
    } }));
  if (!writable) return definitions;
  definitions.push(
    defineTool({ name: "repo_write", label: "Write file",
      description: "Replace the entire text of a permitted file. Read all pages before replacing existing text, or use repo_edit for a targeted change.",
      parameters: Type.Object({ path: Type.String(), text: Type.String() }),
      executionMode: "sequential", async execute(_id, { path, text }) {
        admit(); await workspace.write(path, text); return result(`Wrote ${path}`);
      } }),
    defineTool({ name: "repo_edit", label: "Edit file", description: "Replace one unique exact text occurrence in a permitted file",
      parameters: Type.Object({ path: Type.String(), oldText: Type.String({ minLength: 1 }), newText: Type.String() }),
      executionMode: "sequential", async execute(_id, { path, oldText, newText }) {
        admit();
        const text = await workspace.read(path);
        const position = text.indexOf(oldText);
        if (position < 0 || text.indexOf(oldText, position + 1) >= 0) throw new Error("Edit target must occur exactly once");
        await workspace.write(path, text.slice(0, position) + newText + text.slice(position + oldText.length));
        return result(`Edited ${path}`);
      } }),
    defineTool({ name: "repo_remove", label: "Remove file", description: "Remove one permitted checkout-relative file",
      parameters: Type.Object({ path: Type.String() }),
      executionMode: "sequential", async execute(_id, { path }) {
        admit(); await workspace.remove(path); return result(`Removed ${path}`);
      } }),
  );
  if (checkIds.length) definitions.push(defineTool({ name: "repo_check", label: "Run declared check",
    description: `Run a configured check in isolation. IDs: ${checkIds.join(", ")}`,
    parameters: Type.Object({ id: Type.String() }), executionMode: "sequential", async execute(_id, { id }, signal) {
      admit(); return result(JSON.stringify(await check(id, signal)));
    } }));
  return definitions;
}
