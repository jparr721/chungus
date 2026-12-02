import type { AgentTool } from "@earendil-works/pi-agent-core";
import { createBashTool } from "@earendil-works/pi-coding-agent";
import { RE2JS } from "re2js";
import { Type } from "typebox";
import type { TSchema } from "typebox";
import type { RoleTools, ShellSettings } from "./session.ts";
import type { RepositoryWorkspace } from "./workspace.ts";

/** One tool result, matching native Pi's own 50 KB tool-output truncation. Longer content is paged. */
export const OUTPUT_LIMIT = 51_200;
const PAGE_BODY_LIMIT = OUTPUT_LIMIT - 256;
// Display width of one matching line; the full line is always available through repo_read.
const MATCH_LINE_CHARS = 400;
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

/** A search pattern, compiled by RE2, the engine family of ripgrep's default engine and so of Pi's own grep: it runs in
 * time linear in the line, so no pattern can block the process the way a backtracking engine can. Its syntax is RE2's,
 * close to ripgrep's (a Unicode escape is \x{e9}, not \u00e9), which has no
 * backreferences or lookaround. */
function compileSearch(text: string) {
  try { return RE2JS.compile(text); } catch (error) {
    throw new Error(`Invalid regular expression: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function defineTool<T extends TSchema>(tool: AgentTool<T>): AgentTool<T> {
  return tool;
}

/** Keys stay out of a role's shell, so a command cannot print one into a transcript: a variable whose name contains KEY,
 * SECRET or TOKEN, in any case, is left out, as Codex CLI does with its opt-in secret-name exclusion
 * (shell_environment_policy.ignore_default_excludes = false). The filter goes by name only: a command can still read a
 * file that holds a key. */
const SECRET_NAME = /KEY|SECRET|TOKEN/i;

/** The shell a writing role gets: Pi's settings for it, and a call before each command, which can change the folder
 * without changing the patch. */
export interface RoleShell {
  readonly settings?: ShellSettings;
  ran(): void;
}

/** Standalone Pi's own bash with the user's Pi shell settings, run in the project folder. As with Claude Code's
 * checkpoints, a file only a command changed is in no version or patch (see openRepository), so the tool sends file
 * changes to the file tools. */
function shellTool(directory: string, admit: () => void, shell: RoleShell): RoleTools[number] {
  const { commandPrefix, shellPath } = shell.settings ?? {};
  const bash = createBashTool(directory, { ...(commandPrefix ? { commandPrefix } : {}), ...(shellPath ? { shellPath } : {}),
    exposeSessionEnvironment: false,
    spawnHook: (spawn) => ({ ...spawn, env: Object.fromEntries(Object.entries(spawn.env).filter(([name]) => !SECRET_NAME.test(name))) }) });
  return { ...bash, executionMode: "sequential",
    description: `${bash.description} The working directory is the project folder. Use it to run commands such as the project's tests or build. Change files with repo_write, repo_edit and repo_remove: a file only a command changed is not part of the patch.`,
    async execute(...args) { admit(); shell.ran(); return bash.execute(...args); } };
}

export function repositoryTools(workspace: RepositoryWorkspace, writable: boolean, admit: () => void,
  checkIds: readonly string[], check: (id: string, signal: AbortSignal | undefined) => Promise<unknown>,
  recall?: { get(id: string): string | undefined; search(query: string): readonly { id: string; text: string }[] },
  shell?: RoleShell): RoleTools {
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
      description: "Find every line matching literal text (or a regular expression in RE2 syntax when regex is true) in all permitted files. Results are path:line: text. Supply the next offset to continue a long result.",
      parameters: Type.Object({
        text: Type.String({ minLength: 1 }), path: Type.Optional(Type.String()),
        regex: Type.Optional(Type.Boolean({ description: "Treat text as a regular expression in RE2 syntax, close to ripgrep's: no backreferences or lookaround, and a Unicode escape is \\x{e9}" })),
        offset: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "Zero-based index of the first match to return" })),
      }),
      executionMode: "sequential", async execute(_id, input) {
        admit();
        const pattern = input.regex ? compileSearch(input.text) : undefined;
        const matches = pattern ? (line: string) => pattern.matcher(line).find() : (line: string) => line.includes(input.text);
        const files = await workspace.list(input.path);
        const start = input.offset ?? 0;
        const found: string[] = [];
        let total = 0;
        let characters = 0;
        let unreadable = 0;
        let full = false;
        for (const path of files) {
          const text = await workspace.read(path).catch(() => null);
          if (text === null) { unreadable += 1; continue; }
          for (const [index, line] of text.split("\n").entries()) {
            if (!matches(line)) continue;
            total += 1;
            if (total <= start || full) continue;
            const shown = Array.from(line).length > MATCH_LINE_CHARS ? bounded(line, MATCH_LINE_CHARS) + "…" : line;
            const match = `${path}:${index + 1}: ${shown}`;
            if (characters + match.length > PAGE_BODY_LIMIT) { full = true; continue; }
            found.push(match);
            characters += match.length + 1;
          }
        }
        const end = Math.min(start, total) + found.length;
        const header = `Matches [${Math.min(start, total)}, ${end}) of ${total} in ${files.length} files. Next offset ${nextOffset(end, total)}. ${unreadable} unreadable.`;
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
    ...(shell ? [shellTool(workspace.directory, admit, shell)] : []),
  );
  if (checkIds.length) definitions.push(defineTool({ name: "repo_check", label: "Run declared check",
    description: `Run a configured check in the project folder. IDs: ${checkIds.join(", ")}`,
    parameters: Type.Object({ id: Type.String() }), executionMode: "sequential", async execute(_id, { id }, signal) {
      admit(); return result(JSON.stringify(await check(id, signal)));
    } }));
  return definitions;
}
