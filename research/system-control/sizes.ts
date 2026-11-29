import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ModelRegistry, ModelRuntime, VERSION } from "@earendil-works/pi-coding-agent";
import { CHARS_PER_TOKEN } from "../../src/decision.ts";
import { atomicWrite, sha256 } from "../../src/storage/runs.ts";
import { fileCategories, trackedFiles } from "../../src/system-control/tree.ts";
import type { FileCategory, TrackedFile } from "../../src/system-control/tree.ts";
import { cacheRepository, readDevsetSources, systemControlCache } from "./fetch.ts";
import type { DevelopmentSource } from "./fetch.ts";

const builderIds = ["gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.2-astra"];
const outputTokensPerFile = 150;
type Prices = Readonly<Record<string, { input: number; output: number }>>;
type Snapshot = DevelopmentSource & { readonly files: readonly TrackedFile[] };

interface CategorySize {
  textFiles: number;
  textBytes: number;
  binaryFiles: number;
  binaryBytes: number;
  inputTokens: number;
  outputTokens: number;
}

function emptyCategories(): Record<FileCategory, CategorySize> {
  const empty = () => ({ textFiles: 0, textBytes: 0, binaryFiles: 0, binaryBytes: 0, inputTokens: 0, outputTokens: 0 });
  return { source: empty(), test: empty(), docs: empty(), generated: empty() };
}

function measure(files: readonly TrackedFile[]) {
  const categories = emptyCategories();
  for (const file of files) {
    const group = categories[file.category];
    if (file.binary) { group.binaryFiles++; group.binaryBytes += file.bytes; }
    else { group.textFiles++; group.textBytes += file.bytes; }
  }
  for (const group of Object.values(categories)) {
    group.inputTokens = Math.ceil(group.textBytes / CHARS_PER_TOKEN);
    group.outputTokens = group.textFiles * outputTokensPerFile;
  }
  return categories;
}

function costs(groups: Iterable<CategorySize>, prices: Prices) {
  let inputTokens = 0, outputTokens = 0;
  for (const group of groups) {
    inputTokens += group.inputTokens;
    outputTokens += group.outputTokens;
  }
  return Object.fromEntries(Object.entries({ ...prices, none: { input: 0, output: 0 } }).map(([id, price]) => {
    const input = inputTokens * price.input, output = outputTokens * price.output;
    return [id, { inputUsd: input / 1e6, outputUsd: output / 1e6, totalUsd: (input + output) / 1e6 }];
  }));
}

function snapshotKey(source: DevelopmentSource) {
  return `${source.repository}@${source.baseCommit}`;
}

export async function costReport(input: Iterable<Snapshot> | AsyncIterable<Snapshot>, prices: Prices) {
  const snapshots = [], seen = new Set<string>(), totals = emptyCategories();
  for await (const { repository, baseCommit, files } of input) {
    const key = snapshotKey({ repository, baseCommit });
    if (seen.has(key)) continue;
    seen.add(key);
    const categories = measure(files);
    for (const category of fileCategories) {
      const group = categories[category];
      for (const field of Object.keys(group) as (keyof CategorySize)[]) totals[category][field] += group[field];
    }
    snapshots.push({ repository, baseCommit, categories, costs: costs(Object.values(categories), prices) });
  }
  return { snapshots, totals: { categories: totals, costs: costs(Object.values(totals), prices),
    byCategory: Object.fromEntries(fileCategories.map(category => [category, costs([totals[category]], prices)])) } };
}

export async function catalogPrices(registry: Pick<ModelRegistry, "find">): Promise<Prices> {
  return Object.fromEntries(builderIds.map(id => {
    const model = registry.find("openai", id);
    if (!model) throw new Error(`Builder openai/${id} is missing from Pi's model catalog`);
    return [`openai/${id}`, { input: model.cost.input, output: model.cost.output }];
  }));
}

async function* inventory(cache: string, sources: readonly DevelopmentSource[]) {
  const unique = new Map(sources.map(source => [snapshotKey(source), source]));
  let done = 0;
  for (const [key, source] of unique) {
    try {
      const files = await trackedFiles(cacheRepository(cache, source.repository), source.baseCommit);
      console.error(`[${++done}/${unique.size}] Measured ${key} (${files.length} files)`);
      yield { ...source, files };
    } catch (error) { throw new Error(`Could not inventory ${key}`, { cause: error }); }
  }
}

async function main() {
  const [devset = join(systemControlCache, "devset.json"), cache = join(systemControlCache, "repos"),
    output = join(systemControlCache, "sizes.json")] = process.argv.slice(2);
  const { tasks, ...provenance } = await readDevsetSources(devset);
  const registry = new ModelRegistry(await ModelRuntime.create({ allowModelNetwork: false }));
  const prices = await catalogPrices(registry);
  const report = await costReport(inventory(cache, tasks), prices);
  await mkdir(dirname(output), { recursive: true, mode: 0o700 });
  await atomicWrite(output, JSON.stringify({ schemaVersion: 1, ...provenance, devsetSha256: sha256(await readFile(devset)),
    taskCount: tasks.length, repositoryCount: new Set(tasks.map(task => task.repository)).size,
    piVersion: VERSION, inputBytesPerToken: CHARS_PER_TOKEN, outputTokensPerFile, pricesPerMillionUsd: prices, ...report }, null, 2) + "\n");
  console.table(report.totals.categories);
  console.table(report.totals.costs);
  console.log(`${tasks.length} development tasks, ${report.snapshots.length} distinct repository commits. Report: ${output}`);
}

if (import.meta.main) await main();
