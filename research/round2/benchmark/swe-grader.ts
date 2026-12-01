import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { sha256 } from "../../../src/storage/runs.ts";
import type { IndependentGrader } from "./run.ts";

const exec = promisify(execFile);

/**
 * Adapter for a separately prepared, pinned official SWE-bench environment.
 * The official harness, not this script, applies and tests patches in its
 * isolated containers. Operator must validate the evaluator and task images.
 */
export async function createSweGrader(options: {
  graderId: string; datasetRevision: string; datasetFile: string; datasetSha256: string;
  python: string; evaluationDirectory: string; timeoutSeconds: number;
}): Promise<IndependentGrader> {
  if (!isAbsolute(options.python) || !Number.isSafeInteger(options.timeoutSeconds) ||
      options.timeoutSeconds < 1 || options.timeoutSeconds > 86400)
    throw new Error("Use a trusted absolute Python interpreter and explicit evaluator timeout");
  const datasetFile = resolve(options.datasetFile);
  const evaluationDirectory = resolve(options.evaluationDirectory);
  const verifyDataset = async () => {
    if (sha256(await readFile(datasetFile)) !== options.datasetSha256)
      throw new Error("Independent SWE-bench dataset digest mismatch");
  };
  await verifyDataset();
  // Ordinary evaluator/runtime configuration only, not model provider secrets.
  const env: NodeJS.ProcessEnv = { HF_HUB_OFFLINE: "1", HF_DATASETS_OFFLINE: "1" };
  for (const key of ["PATH", "HOME", "USERPROFILE", "LANG", "LC_ALL", "DOCKER_CONFIG", "DOCKER_CONTEXT",
    "DOCKER_HOST", "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY"])
    if (process.env[key] !== undefined) env[key] = process.env[key];
  return {
    graderId: options.graderId,
    async grade(request, signal) {
      if (request.kind !== "swe" || request.datasetRevision !== options.datasetRevision ||
          !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(request.vendorId))
        throw new Error("SWE-bench evaluator dataset or instance identity mismatch");
      await verifyDataset();
      const directory = await mkdtemp(join(evaluationDirectory, "chungus-swe-"));
      const predictions = join(directory, "predictions.json");
      await writeFile(predictions, JSON.stringify([{ instance_id: request.vendorId,
        model_name_or_path: "chungus", model_patch: await readFile(request.candidate.path, "utf8") }]),
        { flag: "wx", mode: 0o600 });
      await exec(options.python, ["-m", "swebench.harness.run_evaluation",
        "--dataset_name", datasetFile, "--split", "test", "--instance_ids", request.vendorId,
        "--predictions_path", predictions, "--max_workers", "1",
        "--timeout", String(options.timeoutSeconds), "--run_id", "candidate"],
        { cwd: directory, env, signal, maxBuffer: 16 * 1024 * 1024, timeout: (options.timeoutSeconds + 300) * 1000 });
      const path = join(directory, "logs", "evaluation", "candidate", "chungus", request.vendorId, "report.json");
      const report = JSON.parse(await readFile(path, "utf8")) as Record<string, { resolved?: unknown }>;
      const resolved = report[request.vendorId]?.resolved;
      if (typeof resolved !== "boolean") throw new Error("Official evaluator did not return an instance grade");
      // Preserve official report, logs and prediction for independent audit.
      return resolved ? "pass" : "fail";
    },
  };
}
