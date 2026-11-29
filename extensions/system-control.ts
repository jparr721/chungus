import { mkdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { cacheRepository, readDevsetSources, systemControlCache } from "../research/system-control/fetch.ts";
import type { DevelopmentSource } from "../research/system-control/fetch.ts";
import { costReport, outputTokensPerFile } from "../research/system-control/sizes.ts";
import { parseConfig } from "../src/config.ts";
import { CHARS_PER_TOKEN, createDecisionRanker } from "../src/decision.ts";
import { createPiSession } from "../src/pi/session.ts";
import { git } from "../src/pi/workspace.ts";
import { startRun } from "../src/run.ts";
import type { RunContext } from "../src/run.ts";
import { assertOutside, atomicWrite, defaultRepositoryOutput, sha256 } from "../src/storage/runs.ts";
import { buildMap } from "../src/system-control/build.ts";
import { evaluateBuilder, evaluateMaintenance } from "../src/system-control/evaluate.ts";
import type { DevelopmentTask } from "../src/system-control/evaluate.ts";
import { buildFloor } from "../src/system-control/floor.ts";
import { maintainMap } from "../src/system-control/maintain.ts";
import { parseMap, serializeMap } from "../src/system-control/map.ts";
import type { MapHeader } from "../src/system-control/map.ts";
import { builderKey, mapPath, modelParts } from "../src/system-control/paths.ts";
import { withReferenceSnapshot } from "../src/system-control/reference.ts";
import { fileCategories, fileCategory, trackedFiles } from "../src/system-control/tree.ts";
import type { FileCategory } from "../src/system-control/tree.ts";

export interface SystemControlDirectories { maps: string; research: string; runs: string }
const defaults: SystemControlDirectories = { maps: join(homedir(), ".cache", "chungus", "maps"),
  research: systemControlCache, runs: defaultRepositoryOutput() };
const selector = (source: DevelopmentSource) => `${source.repository}@${source.baseCommit}`;

function chosenCategories(value?: string): FileCategory[] | undefined {
  if (value === undefined) return undefined;
  const categories = [...new Set(value.split(","))];
  if (!categories.every(category => fileCategories.includes(category as FileCategory)))
    throw new Error("Use --categories with source,test,docs,generated");
  return categories as FileCategory[];
}

function selectSources<T extends DevelopmentSource>(tasks: readonly T[], selections?: readonly string[]): T[] {
  if (!selections?.length) return [...tasks];
  const selected = new Set(selections);
  const matched = tasks.filter(task => selected.has(selector(task)));
  if (new Set(matched.map(selector)).size !== selected.size) throw new Error("Some --snapshot values are not in the development set");
  return matched;
}

async function repoName(repo: string): Promise<string> {
  const origin = await git(repo, ["config", "--get", "remote.origin.url"]).then(value => value.toString().trim(), () => "");
  const github = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(origin);
  if (github?.[1]) return modelParts(github[1]).join("/");
  return "local/" + basename(repo).replace(/[^A-Za-z0-9_.-]/g, "_") + "-" + sha256(repo).slice(0, 12);
}

interface SnapshotEstimate extends DevelopmentSource {
  readonly categories: Partial<Record<FileCategory, { inputTokens: number; outputTokens: number }>>;
}

function estimate(rows: readonly SnapshotEstimate[], categories: readonly FileCategory[], price: { input: number; output: number }) {
  let input = 0, output = 0;
  for (const row of rows) for (const category of categories) {
    const size = row.categories[category];
    if (!size || !Number.isSafeInteger(size.inputTokens) || size.inputTokens < 0 ||
        !Number.isSafeInteger(size.outputTokens) || size.outputTokens < 0) throw new Error("Incomplete development size estimate");
    input += size.inputTokens;
    output += size.outputTokens;
  }
  return (input * price.input + output * price.output) / 1e6;
}

async function startBuild(args: string[], ctx: ExtensionCommandContext, directories: SystemControlDirectories, devset: boolean) {
  const { values } = parseArgs({ args, strict: true, options: {
    repo: { type: "string" }, commit: { type: "string" }, model: { type: "string" }, categories: { type: "string" },
    snapshot: { type: "string", multiple: true },
  } });
  const builder = values.model;
  if (!builder) throw new Error("Specify --model provider/model or --model none");
  const builderParts = builder === "none" ? undefined : modelParts(builder);
  const model = builderParts && ctx.modelRegistry.find(...builderParts);
  if (builderParts && !model) throw new Error(`Builder ${builder} is not in Pi's model catalog`);
  const categories = chosenCategories(values.categories);
  let jobs: (DevelopmentSource & { repo: string })[];
  let taskCount = 1;
  let projectedUsd: number | undefined;
  if (devset) {
    if (values.repo || values.commit) throw new Error("Use --snapshot repository@commit to scope a development build");
    const { tasks, devsetSha256 } = await readDevsetSources(join(directories.research, "devset.json"));
    const selected = selectSources(tasks, values.snapshot);
    taskCount = selected.length;
    jobs = [...new Map(selected.map(task => [selector(task), task])).values()]
      .map(task => ({ ...task, repo: cacheRepository(join(directories.research, "repos"), task.repository) }));
    if (model) {
      const measured: { devsetSha256?: string; snapshots?: SnapshotEstimate[] } = JSON.parse(await readFile(join(directories.research, "sizes.json"), "utf8"));
      if (measured.devsetSha256 !== devsetSha256 || !Array.isArray(measured.snapshots))
        throw new Error("The development size report does not match the current manifest");
      const rows = new Map(measured.snapshots.map(row => [selector(row), row]));
      projectedUsd = estimate(jobs.map(task => {
        const row = rows.get(selector(task));
        if (!row) throw new Error(`Missing size estimate for ${selector(task)}`);
        return row;
      }), categories ?? fileCategories, model.cost);
    }
  } else {
    if (!values.repo || !values.commit || values.snapshot) throw new Error("Use --repo DIR --commit SHA with map build");
    const repo = await realpath(resolve(ctx.cwd, values.repo));
    const source = { repository: await repoName(repo), baseCommit: values.commit };
    jobs = [{ ...source, repo }];
    if (model) {
      const files = await trackedFiles(repo, source.baseCommit);
      const report = await costReport([{ ...source, files }], { [builder]: model.cost });
      projectedUsd = estimate(report.snapshots, categories ?? fileCategories, model.cost);
    }
  }
  if (!jobs.length) throw new Error("No repository snapshots selected");
  // Resolve prerequisites before asking for provider spending.
  const prepared = await Promise.all(jobs.map(async job => {
    const path = mapPath(directories.maps, job.repository, job.baseCommit, builder);
    await assertOutside(path, await realpath(job.repo), "System Control map output must be outside the checkout");
    if ((await git(job.repo, ["cat-file", "-t", job.baseCommit])).toString().trim() !== "commit")
      throw new Error(`Missing Git base for ${selector(job)}`);
    return { ...job, path };
  }));
  const repositories = new Set(jobs.map(job => job.repository)).size;
  if (model && !await ctx.ui.confirm("Build System Control maps with paid inference?",
    `${builder} · ${taskCount} tasks · ${jobs.length} snapshots across ${repositories} repositories.\n` +
    `Estimated build cost before cache reuse: $${projectedUsd!.toFixed(2)}. Scope: ${(categories ?? fileCategories).join(", ")}.`)) return;
  const host = model && createPiSession(ctx.modelRegistry, model, clampThinkingLevel(model, ctx.thinkingLevel ?? "off"));
  return startRun("pi-standard", parseConfig({ output: directories.runs }), { work: "system-control:build", builder }, async run => {
    const maps = [];
    for (const job of prepared) {
      await run.phase("system-control:build");
      const options = { repo: job.repo, repository: job.repository, commit: job.baseCommit, categories,
        cache: join(directories.research, "builder-cache") };
      const map = host ? await buildMap(host, run, options) : await buildFloor(options, run.signal);
      await mkdir(dirname(job.path), { recursive: true, mode: 0o700 });
      await atomicWrite(job.path, serializeMap(map.header, map.entries));
      maps.push(job.path);
    }
    return { maps, mapPath: maps.length === 1 ? maps[0] : directories.maps };
  });
}

async function developmentTasks(path: string) {
  const bytes = await readFile(path);
  const value: { schemaVersion?: number; tasks?: DevelopmentTask[] } = JSON.parse(bytes.toString("utf8"));
  if (value.schemaVersion !== 1 || !Array.isArray(value.tasks)) throw new Error("Invalid development manifest");
  for (const row of value.tasks) {
    if (!row || typeof row.id !== "string" || typeof row.statement !== "string" || !Array.isArray(row.goldFiles) ||
        !row.goldFiles.every(path => typeof path === "string")) throw new Error("Invalid development task");
  }
  return { tasks: value.tasks, devsetSha256: sha256(bytes) };
}

async function startEvaluation(args: string[], ctx: ExtensionCommandContext, directories: SystemControlDirectories) {
  const { values } = parseArgs({ args, strict: true, options: { builder: { type: "string" }, variant: { type: "string" },
    jev: { type: "string" }, snapshot: { type: "string", multiple: true },
    maintain: { type: "string" }, release: { type: "string" } } });
  const builder = values.builder;
  const variant = values.variant ?? "plain";
  if (!builder || (variant !== "plain" && variant !== "criticality")) throw new Error("Use --builder provider/model|none and --variant plain|criticality");
  const manifest = await developmentTasks(join(directories.research, "devset.json"));
  const tasks = selectSources(manifest.tasks, values.snapshot);
  if (!tasks.length) throw new Error("No development tasks selected");
  const id = values.jev ?? "jev-latest";
  if (!ctx.model || !ctx.modelRegistry.findOfType("classifier", "typesafe", id))
    throw new Error("Select a Pi model and configure the requested TypeSafe classifier");
  const host = createPiSession(ctx.modelRegistry, ctx.model, ctx.thinkingLevel ?? "off");
  const modelSession = (name: string) => {
    const model = ctx.modelRegistry.find(...modelParts(name));
    if (!model) throw new Error(`Model ${name} is not in Pi's catalog`);
    return createPiSession(ctx.modelRegistry, model, clampThinkingLevel(model, ctx.thinkingLevel ?? "off"));
  };
  const maintainer = values.maintain ? modelSession(values.maintain) : undefined;
  const freshBuilder = maintainer && builder !== "none" ? modelSession(builder) : undefined;
  if (values.release && !maintainer) throw new Error("--release applies only to a maintenance evaluation");
  const release = values.release ? resolve(ctx.cwd, values.release) : join(homedir(), ".cache", "chungus", "benchmarks", "swe-rebench-07-2026");
  const frozenMaps = new Map<string, { sha256: string; categories: MapHeader["categories"] }>();
  async function load({ repository, baseCommit }: DevelopmentSource) {
    const path = mapPath(directories.maps, repository, baseCommit, builder!);
    const bytes = await readFile(path);
    const key = selector({ repository, baseCommit });
    const digest = sha256(bytes);
    const frozen = frozenMaps.get(key);
    if (frozen && digest !== frozen.sha256) throw new Error(`System Control map changed after confirmation: ${key}`);
    const map = parseMap(bytes.toString("utf8"));
    if (map.header.repository !== repository || map.header.commit !== baseCommit || map.header.builder !== builder)
      throw new Error(`Map does not match ${key} and ${builder}`);
    if (!frozen) frozenMaps.set(key, { sha256: digest, categories: map.header.categories });
    return map;
  }
  for (const task of new Map(tasks.map(task => [selector(task), task])).values()) await load(task);
  const patches = new Map<string, string>();
  let maintainedUsd = 0, freshUsd = 0;
  if (maintainer) {
    for (const task of tasks) {
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/.test(task.id)) throw new Error("Invalid reference task ID");
      const metadata = JSON.parse(await readFile(join(release, task.id, "tests", "config.json"), "utf8"));
      if (metadata.instance_id !== task.id || metadata.repo !== task.repository || metadata.base_commit !== task.baseCommit ||
          typeof metadata.patch !== "string" || !metadata.patch.trim()) throw new Error(`Reference patch does not match ${task.id}`);
      patches.set(task.id, metadata.patch);
      const categories = frozenMaps.get(selector(task))!.categories ?? fileCategories;
      const repo = cacheRepository(join(directories.research, "repos"), task.repository);
      await withReferenceSnapshot(repo, task.baseCommit, metadata.patch, async snapshot => {
        const changed = snapshot.changes.flatMap(({ path, content }) =>
          content && categories.includes(fileCategory(path)) && !content.subarray(0, 8000).includes(0) ? [content] : []);
        const input = Math.ceil(changed.reduce((sum, content) => sum + content.length, 0) / CHARS_PER_TOKEN);
        const price = maintainer.model.cost;
        maintainedUsd += (input * price.input + changed.length * outputTokensPerFile * price.output) / 1e6;
        if (freshBuilder) {
          const files = await trackedFiles(snapshot.repo, snapshot.commit);
          const cost = freshBuilder.model.cost;
          const size = await costReport([{ ...task, files }], { [builder]: cost });
          freshUsd += estimate(size.snapshots, categories, cost);
        }
      });
    }
  }
  const scope = `Compare ${builder} using the ${variant} variant on ${tasks.length} development tasks. This calls TypeSafe/${id}.`;
  const extra = maintainer ? `\nEstimated cost before cache reuse, excluding Jev: $${maintainedUsd.toFixed(2)} to maintain and ` +
    `$${freshUsd.toFixed(2)} to build ${tasks.length} fresh maps.` : "";
  if (!await ctx.ui.confirm(maintainer ? "Run the paid System Control maintenance comparison?" : "Run System Control localization with Jev?",
    scope + extra)) return;
  return startRun("pi-standard", parseConfig({ output: directories.runs }), { work: "system-control:evaluate", builder, variant }, async (run: RunContext) => {
    const rank = createDecisionRanker(host, run, { mode: "native-classifier", model: { provider: "typesafe", id }, threshold: 0.6 })!;
    const result = maintainer ? await evaluateMaintenance(rank, tasks, async task => {
      const base = await load(task);
      const repo = cacheRepository(join(directories.research, "repos"), task.repository);
      return withReferenceSnapshot(repo, task.baseCommit, patches.get(task.id)!, async snapshot => {
        const maintained = await maintainMap(maintainer, run, base, snapshot.changes, join(run.store.attempt, "maintenance-batches"));
        const options = { repo: snapshot.repo, repository: task.repository, commit: snapshot.commit,
          categories: base.header.categories, cache: join(directories.research, "builder-cache") };
        const fresh = freshBuilder ? await buildMap(freshBuilder, run, options) : await buildFloor(options, run.signal);
        return { maintained, fresh };
      });
    }, { variant }, run.signal) : await evaluateBuilder(rank, tasks, load, { variant }, run.signal);
    const latestPath = join(directories.research, "eval", builderKey(builder), variant +
      (values.maintain ? "-maintain-" + builderKey(values.maintain) : "") + ".json");
    const reportPath = join(run.store.attempt, "system-control-evaluation.json");
    const receipt = JSON.stringify({ builder, variant, jev: id, devsetSha256: manifest.devsetSha256,
      maps: Object.fromEntries(frozenMaps), scope: tasks.map(task => task.id),
      ...(values.maintain ? { maintainer: values.maintain, maintainedEstimateUsd: maintainedUsd, freshEstimateUsd: freshUsd,
        patches: Object.fromEntries([...patches].map(([task, patch]) => [task, sha256(patch)])) } : {}),
      ...result }, null, 2) + "\n";
    await atomicWrite(reportPath, receipt);
    await mkdir(dirname(latestPath), { recursive: true, mode: 0o700 });
    await atomicWrite(latestPath, receipt);
    return { reportPath, ...result.summary };
  });
}

export async function startMapCommand(args: string[], ctx: ExtensionCommandContext, directories = defaults) {
  if (!ctx.hasUI) throw new Error("Start System Control from interactive Pi");
  const [command, ...rest] = args;
  switch (command) {
    case "build": return startBuild(rest, ctx, directories, false);
    case "build-devset": return startBuild(rest, ctx, directories, true);
    case "evaluate": return startEvaluation(rest, ctx, directories);
    default: throw new Error("Use /chungus map build, build-devset, or evaluate");
  }
}
