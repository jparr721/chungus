// Prints the benchmark configurations as JSON for harbor_benchmark.py. No model calls.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { benchmarkConditions } from "./study.mjs";

async function main() {
  const settings = JSON.parse(process.argv[2] ?? "{}");
  const systemControl = settings.systemControl;
  if (systemControl && (!/^(?:none|openai\/[A-Za-z0-9_.-]+)$/.test(systemControl.builder)
      || !["plain", "criticality"].includes(systemControl.variant ?? "plain")))
    throw new Error("Use an OpenAI map builder or none and a supported map variant");
  if (settings.effortLevelsFor || systemControl) {
    const [ai, coding] = await Promise.all([import("@earendil-works/pi-ai"), import("@earendil-works/pi-coding-agent")]);
    const runtime = await coding.ModelRuntime.create({ credentials: new ai.InMemoryCredentialStore(), allowModelNetwork: false, refreshOnCreate: false });
    const registry = new coding.ModelRegistry(runtime);
    if (settings.effortLevelsFor) {
      const model = registry.find(settings.effortLevelsFor.provider, settings.effortLevelsFor.id);
      if (!model) throw new Error("Effort-level model is not in Pi's catalog");
      settings.effortLevels = ai.getSupportedThinkingLevels(model);
      delete settings.effortLevelsFor;
    }
    if (systemControl && systemControl.builder !== "none" && !registry.find("openai", systemControl.builder.slice("openai/".length)))
      throw new Error(`System Control builder ${systemControl.builder} is not in Pi's catalog`);
    const maintain = systemControl?.maintain;
    if (maintain) {
      if (maintain.provider !== "openai") throw new Error("Harbor map maintenance uses the trial's OpenAI provider");
      const model = registry.find(maintain.provider, maintain.id);
      if (!model) throw new Error(`System Control maintainer ${maintain.provider}/${maintain.id} is not in Pi's catalog`);
      if (maintain.thinkingLevel !== undefined && !ai.getSupportedThinkingLevels(model).includes(maintain.thinkingLevel))
        throw new Error("System Control maintainer does not support its configured thinking level");
    }
  }
  process.stdout.write(JSON.stringify(benchmarkConditions(settings)) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
