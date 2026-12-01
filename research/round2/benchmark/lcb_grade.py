"""Entry point for a reviewed, pinned, network-isolated LCB evaluator image.

The image contains the corrected official evaluator and an evaluator-private
JSON mapping of question IDs to official input_output samples. No pickle
loading, remote downloads, or model API calls occur here.
"""
import contextlib
import json
import sys
from pathlib import Path


def main():
    request = json.load(sys.stdin)
    data = json.loads(Path("/grader/lcb-samples.json").read_text())
    if request["datasetRevision"] != data["datasetRevision"]:
        raise ValueError("Evaluator dataset revision mismatch")
    sample = data["samples"][request["vendorId"]]
    tests = json.loads(sample["input_output"])
    if not tests["inputs"] or len(tests["inputs"]) != len(tests["outputs"]):
        raise ValueError("Invalid independently prepared evaluator sample")
    # Route evaluator diagnostics away from the result protocol.
    with contextlib.redirect_stdout(sys.stderr):
        from lcb_runner.evaluation.compute_code_generation_metrics import (
            evaluate_generations_by_problem,
        )

        outcomes, metadata = evaluate_generations_by_problem(
            ([request["code"]], sample, False, 6)
        )
    if len(outcomes) != 1 or len(metadata) != 1:
        raise RuntimeError("Incomplete independent grader result")
    if metadata[0].get("error_message") == "TestRunnerError":
        raise RuntimeError("Official grader reported an ambiguous runner error")
    # Same pass rule as the official pass@1 evaluator; do not turn an empty
    # or incomplete result into a pass.
    checks = outcomes[0]
    passed = len(checks) == len(tests["inputs"]) and all(check > 0 for check in checks)
    print(json.dumps({"grade": "pass" if passed else "fail"}))


if __name__ == "__main__":
    main()
