import { readFile } from "node:fs/promises";
import { runOci } from "../../../src/verification/oci.ts";
import type { OciOptions } from "../../../src/verification/oci.ts";
import type { IndependentGrader } from "./run.ts";

/** A prebuilt, reviewed evaluator image; never execute a candidate on the host. */
export function createLcbGrader(options: OciOptions & { graderId: string; datasetRevision: string; timeoutMs: number }): IndependentGrader {
  return {
    graderId: options.graderId,
    async grade(request, signal) {
      if (request.kind !== "lcb" || request.datasetRevision !== options.datasetRevision)
        throw new Error("LCB evaluator dataset identity mismatch");
      const result = await runOci(options, {
        entrypoint: "python3",
        args: ["-I", "-B", "/grader/lcb_grade.py"],
        stdin: JSON.stringify({ vendorId: request.vendorId, datasetRevision: request.datasetRevision,
          code: await readFile(request.candidate.path, "utf8") }),
        timeoutMs: options.timeoutMs,
      }, signal);
      if (result.status !== "exit" || result.exitCode !== 0) throw new Error("Independent LCB evaluator did not complete");
      const answer = JSON.parse(result.stdout.toString("utf8")) as { grade?: unknown };
      if (answer.grade !== "pass" && answer.grade !== "fail") throw new Error("Invalid independent LCB grade");
      return answer.grade;
    },
  };
}
