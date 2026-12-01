// Prints the benchmark configurations as JSON for harbor_benchmark.py. No model calls.
// `effortLevelsFor: { provider, id }` takes the adaptive-effort levels from that model's
// supported reasoning levels in Pi's catalog instead of a hand-written list.
import { benchmarkConditions } from "./study.mjs";

const settings = JSON.parse(process.argv[2] ?? "{}");
if (settings.effortLevelsFor) {
  const [ai, coding] = await Promise.all([import("@earendil-works/pi-ai"), import("@earendil-works/pi-coding-agent")]);
  const runtime = await coding.ModelRuntime.create({ credentials: new ai.InMemoryCredentialStore(), allowModelNetwork: false, refreshOnCreate: false });
  const model = new coding.ModelRegistry(runtime).find(settings.effortLevelsFor.provider, settings.effortLevelsFor.id);
  if (!model) throw new Error("Effort-level model is not in Pi's catalog");
  settings.effortLevels = ai.getSupportedThinkingLevels(model);
  delete settings.effortLevelsFor;
}
process.stdout.write(JSON.stringify(benchmarkConditions(settings)) + "\n");
