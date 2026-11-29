// Prints the benchmark configurations as JSON for harbor_benchmark.py. No model calls.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { benchmarkConditions } from "./study.mjs";

export async function validateMapSource(source, builder, parseMap) {
  try {
    const bytes = await readFile(source.source);
    const { header } = parseMap(bytes.toString("utf8"));
    if (header.repository !== source.repository || header.commit !== source.commit || header.builder !== builder)
      throw new Error("repository, base commit, or builder differs from the requested identity");
    const usage = header.usage;
    const buildCostUsd = builder === "none" && usage === null ? 0 :
      usage?.unknownCostCalls === 0 ? usage.billedSubtotalUsd + usage.estimatedSubtotalUsd : null;
    const buildReceipts = header.batchReceipts?.map(({ id, usage }) =>
      ({ id, knownUsd: usage.billedSubtotalUsd + usage.estimatedSubtotalUsd, unknownCostCalls: usage.unknownCostCalls }));
    return { file: source.file, sha256: createHash("sha256").update(bytes).digest("hex"), buildCostUsd,
      ...(buildReceipts === undefined ? {} : { buildReceipts }) };
  } catch (error) {
    throw new Error(`Invalid System Control map for ${source.task}: ${error.message}`);
  }
}

async function main() {
  const { mapSources = [], ...settings } = JSON.parse(process.argv[2] ?? "{}");
  if (settings.effortLevelsFor || settings.systemControl?.maintain) {
    const [ai, coding] = await Promise.all([import("@earendil-works/pi-ai"), import("@earendil-works/pi-coding-agent")]);
    const runtime = await coding.ModelRuntime.create({ credentials: new ai.InMemoryCredentialStore(), allowModelNetwork: false, refreshOnCreate: false });
    const registry = new coding.ModelRegistry(runtime);
    if (settings.effortLevelsFor) {
      const model = registry.find(settings.effortLevelsFor.provider, settings.effortLevelsFor.id);
      if (!model) throw new Error("Effort-level model is not in Pi's catalog");
      settings.effortLevels = ai.getSupportedThinkingLevels(model);
      delete settings.effortLevelsFor;
    }
    const maintain = settings.systemControl?.maintain;
    if (maintain) {
      const model = registry.find(maintain.provider, maintain.id);
      if (!model) throw new Error(`System Control maintainer ${maintain.provider}/${maintain.id} is not in Pi's catalog`);
      if (maintain.thinkingLevel !== undefined && !ai.getSupportedThinkingLevels(model).includes(maintain.thinkingLevel))
        throw new Error("System Control maintainer does not support its configured thinking level");
    }
  }
  const conditions = benchmarkConditions(settings);
  if (mapSources.length) {
    const { parseMap } = await import("../../../dist/src/system-control/map.js");
    conditions.maps = [];
    for (const source of mapSources) conditions.maps.push(await validateMapSource(source, settings.systemControl.builder, parseMap));
  }
  process.stdout.write(JSON.stringify(conditions) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
