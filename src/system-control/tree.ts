import { git, gitPathRows, gitStream, OBJECT_ID, repositoryPath } from "../pi/workspace.ts";

export const fileCategories = ["source", "test", "docs", "generated"] as const;
export type FileCategory = (typeof fileCategories)[number];
type TreeFile = { readonly path: string; readonly blob: string; readonly bytes: number };
export type TrackedFile = TreeFile & { readonly binary: boolean; readonly category: FileCategory };

export function fileCategory(path: string): FileCategory {
  if (/(?:^|\/)(?:vendor|third_party|node_modules|dist)\//i.test(path) ||
      /(?:\.lock(?:\.json)?|\.min\.js|\.snap|\.generated\.[^/]+)$/i.test(path) ||
      /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|bun\.lockb|pnpm-lock\.yaml|go\.sum)$/i.test(path))
    return "generated";
  if (/(?:^|\/)(?:tests?|__tests__|spec|testdata|fixtures?)\//i.test(path) ||
      /(?:_test\.go|\.(?:test|spec)\.[^/]+|(?:^|\/)test_[^/]*\.py)$/i.test(path))
    return "test";
  if (/(?:^|\/)docs\//i.test(path) || /\.(?:md|rst|txt)$/i.test(path)) return "docs";
  return "source";
}

/** Batch responses consist of a short LF-terminated header, the exact blob bytes, and an LF. */
async function* batchBlobs(repo: string, ids: Iterable<string>, sampleBytes = Infinity) {
  const blobs = [...new Set(ids)];
  if (!blobs.length) return;
  if (!blobs.every(id => OBJECT_ID.test(id))) throw new Error("Use exact Git blob IDs");
  const input = blobs.map(id => Buffer.from(id + "\n"));
  const chunks = gitStream(repo, ["cat-file", "--batch"], input)[Symbol.asyncIterator]();
  let chunk: Buffer = Buffer.alloc(0);
  let offset = 0;

  async function refill() {
    if (offset < chunk.length) return true;
    const next = await chunks.next();
    if (next.done) return false;
    chunk = next.value;
    offset = 0;
    return true;
  }

  async function readHeader() {
    const parts: Buffer[] = [];
    let bytes = 0;
    while (await refill()) {
      const end = chunk.indexOf(10, offset);
      const part = chunk.subarray(offset, end < 0 ? chunk.length : end);
      parts.push(part);
      bytes += part.length;
      if (bytes > 128) break;
      offset += part.length + (end < 0 ? 0 : 1);
      if (end >= 0) return Buffer.concat(parts, bytes).toString("ascii");
    }
    throw new Error("Incomplete Git blob batch header");
  }

  try {
    for (const blob of blobs) {
      const [id, kind, rawSize] = (await readHeader()).split(" ");
      const size = Number(rawSize);
      if (id !== blob || kind !== "blob" || !Number.isSafeInteger(size) || size < 0)
        throw new Error(`Git blob ${blob} is unavailable`);
      const sample = Buffer.allocUnsafe(Math.min(sampleBytes, size));
      let consumed = 0;
      while (consumed < size && await refill()) {
        const take = Math.min(size - consumed, chunk.length - offset);
        if (consumed < sample.length)
          chunk.copy(sample, consumed, offset, offset + Math.min(take, sample.length - consumed));
        consumed += take;
        offset += take;
      }
      if (consumed !== size || !await refill() || chunk[offset++] !== 10)
        throw new Error(`Incomplete Git blob ${blob}`);
      yield [blob, sample] as const;
    }
    if (await refill()) throw new Error("Unexpected data after Git blob batch");
  } finally { await chunks.return?.(); }
}

export async function trackedFileBlobs(repo: string, revision: string, kind: "commit" | "tree" = "commit"): Promise<TreeFile[]> {
  if (!OBJECT_ID.test(revision) || (await git(repo, ["cat-file", "-t", revision])).toString().trim() !== kind)
    throw new Error(`Use an exact ${kind} ID for a System Control inventory`);
  const tree = gitPathRows(await git(repo, ["ls-tree", "-rlz", "--full-tree", revision]));
  const files: TreeFile[] = [];
  for (const row of tree) {
    const tab = row.indexOf("\t");
    const [mode, kind, blob, rawSize] = row.slice(0, tab).split(/ +/);
    if (mode === "120000" || mode === "160000") continue;
    const bytes = Number(rawSize);
    if (tab < 0 || kind !== "blob" || !blob || !OBJECT_ID.test(blob) || !Number.isSafeInteger(bytes) || bytes < 0)
      throw new Error("Unsupported Git tree entry");
    files.push({ path: repositoryPath(row.slice(tab + 1)), blob, bytes });
  }
  return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

export async function trackedFiles(repo: string, commit: string, options?: { tree?: string; include?: (path: string) => boolean }): Promise<TrackedFile[]> {
  const files = (await trackedFileBlobs(repo, options?.tree ?? commit, options?.tree === undefined ? "commit" : "tree"))
    .filter(({ path }) => options?.include?.(path) ?? true);
  const classifications = new Map<string, boolean>();
  for await (const [blob, sample] of batchBlobs(repo, files.map(file => file.blob), 8000))
    classifications.set(blob, sample.includes(0));
  return files.map(file => ({ ...file, binary: classifications.get(file.blob)!, category: fileCategory(file.path) }));
}

export async function readBlobs(repo: string, blobs: Iterable<string>): Promise<Map<string, Buffer>> {
  const result = new Map<string, Buffer>();
  for await (const [id, data] of batchBlobs(repo, blobs)) result.set(id, data);
  return result;
}
