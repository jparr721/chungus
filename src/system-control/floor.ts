import { extname } from "node:path";
import { requiredText } from "../config.ts";
import { sha256 } from "../storage/runs.ts";
import type { BuildMapOptions } from "./build.ts";
import type { MapEntry, SystemMap } from "./map.ts";
import { readBlobs, trackedFiles } from "./tree.ts";
import type { TrackedFile } from "./tree.ts";

type Language = { readonly documentation: readonly RegExp[]; readonly declarations: readonly RegExp[] };

const blockDoc = /^\/\*[*!]([\s\S]*?)\*\//;
const typescript: Language = {
  documentation: [blockDoc],
  declarations: [/^[ \t]*(?:(?:export|default|declare|abstract|async)[ \t]+)*(?:function[ \t]*\*?|class|interface|type|enum|namespace|const|let|var)[ \t]+([$_\p{ID_Start}][$_\p{ID_Continue}]*)/gmu],
};

const python: Language = {
  documentation: [/^(?:[ \t]*(?:#[^\r\n]*)?\r?\n)*[ \t]*[rRuU]?("""|''')([\s\S]*?)\1/],
  declarations: [/^[ \t]*(?:async[ \t]+)?(?:def|class)[ \t]+([_\p{ID_Start}][\p{ID_Continue}]*)/gmu],
};

const languages: Readonly<Partial<Record<string, Language>>> = {
  ".ts": typescript, ".tsx": typescript, ".mts": typescript, ".cts": typescript,
  ".py": python, ".pyi": python,
  ".go": {
    documentation: [/^((?:[ \t]*\/\/[^\r\n]*(?:\r?\n|$))+)/, /^\/\*([\s\S]*?)\*\//],
    declarations: [/^[ \t]*(?:func[ \t]+(?:\([^\r\n)]*\)[ \t]+)?|(?:type|const|var)[ \t]+)([_\p{ID_Start}][\p{ID_Continue}]*)/gmu],
  },
  ".java": {
    documentation: [blockDoc],
    declarations: [
      /^[ \t]*(?:(?:public|protected|private|abstract|final|sealed|non-sealed|static|strictfp)[ \t]+)*(?:class|interface|enum|record|@interface)[ \t]+([$_\p{ID_Start}][$_\p{ID_Continue}]*)/gmu,
      /^[ \t]*(?:(?:public|private|protected|abstract|final|static|native|synchronized|default|strictfp)[ \t]+)*(?!return\b|throw\b|new\b|assert\b)[\w$.]+(?:<[^{}\r\n;]*>)?(?:\[\])?[ \t]+([$_\p{ID_Start}][$_\p{ID_Continue}]*)[ \t]*\([^{}\r\n;]*\)[ \t]*(?:throws[^{;\r\n]+)?(?=[{;]|$)/gmu,
    ],
  },
  ".rs": {
    documentation: [/^((?:[ \t]*\/\/[/!][^\r\n]*(?:\r?\n|$))+)/, blockDoc],
    declarations: [
      /^[ \t]*(?:pub(?:\([^)]+\))?[ \t]+)?(?:(?:async|unsafe|const)[ \t]+)*(?:fn|struct|enum|trait|type|mod|const|static)[ \t]+([_\p{ID_Start}][\p{ID_Continue}]*)/gmu,
      /^[ \t]*macro_rules![ \t]+([_\p{ID_Start}][\p{ID_Continue}]*)/gmu,
    ],
  },
};

const floorIdentity = sha256("system-control-floor-v1");
const batchBytes = 8 * 1024 * 1024;

function describe(content: string, language?: Language) {
  if (!language) return { purpose: "", symbols: [] };
  const source = content.trimStart();
  const leading = language.documentation.map(pattern => pattern.exec(source)).find(Boolean);
  const doc = (leading?.at(-1) ?? "").replace(/^[ \t]*(?:\/\/[/!]?|\*)[ \t]?/gm, "").replace(/\s+/g, " ").trim();
  const purpose = doc.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? doc;
  const code = source.slice(leading?.[0].length ?? 0);
  const declarations = language.declarations.flatMap(pattern => [...code.matchAll(pattern)]).sort((a, b) => a.index - b.index);
  const symbols = [...new Set(declarations.map(match => match[1]!))];
  return { purpose, symbols };
}

function* inputBatches(files: readonly TrackedFile[]) {
  let batch: TrackedFile[] = [];
  let size = 0;
  for (const file of files) {
    if (batch.length && size + file.bytes > batchBytes) {
      yield batch;
      batch = [];
      size = 0;
    }
    batch.push(file);
    size += file.bytes;
  }
  if (batch.length) yield batch;
}

type FloorOptions = Pick<BuildMapOptions, "repo" | "repository" | "commit" | "categories" | "tree" | "include">;

export async function buildFloor(options: FloorOptions, signal?: AbortSignal): Promise<SystemMap> {
  const { repo, repository, commit, categories } = options;
  signal?.throwIfAborted();
  const name = requiredText(repository, "map repository");
  const files = await trackedFiles(repo, commit, options);
  const eligible = (file: TrackedFile) => !file.binary && (!categories || categories.includes(file.category));
  const supported = (file: TrackedFile) => languages[extname(file.path).toLowerCase()];
  const descriptions = new Map<string, ReturnType<typeof describe>>();
  // Read committed source in bounded groups, without reading blobs whose paths supply their whole entry.
  for (const batch of inputBatches(files.filter(file => eligible(file) && supported(file)))) {
    signal?.throwIfAborted();
    const contents = await readBlobs(repo, batch.map(file => file.blob));
    for (const file of batch) descriptions.set(file.path, describe(contents.get(file.blob)!.toString("utf8"), supported(file)));
  }

  signal?.throwIfAborted();
  const entries = files.map((file): MapEntry => {
    const identity = { path: file.path, blob: file.blob };
    if (file.binary) return { ...identity, status: "binary" };
    if (!eligible(file)) return { ...identity, status: "excluded" };
    const { purpose, symbols } = descriptions.get(file.path) ?? { purpose: "", symbols: [] };
    return { ...identity, status: "described", purpose, symbols, behavior: [], criticality: null, assumptions: [], dependsOn: [], usedBy: [] };
  });
  return { header: { kind: "chungus-system-map", version: 1, repository: name, commit, builder: "none",
    ...(categories ? { categories } : {}), promptSha256: floorIdentity, files: entries.length, usage: null }, entries };
}
