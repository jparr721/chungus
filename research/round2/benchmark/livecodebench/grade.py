"""Grade /workspace/solution.py against every official test of one LiveCodeBench problem, as the paper graded it.

Runs in the task's separate verifier image, which holds the evaluator files pinned in reference/manifest.json (the
official LiveCodeBench evaluator and the paper's patched_grader/) and this problem's full official tests
(/tests/hidden.json). The official evaluator grades first. A stdin problem it failed is graded again with the paper's
corrected grader exactly when patched_grader/rescore.py regrades one. Writes Harbor's reward: 1 when the problem
passes, else 0. An ambiguous evaluator result raises, so Harbor records no reward and the trial is a harness failure.
"""
import contextlib
import json
import sys
from pathlib import Path

from patched_grader.rescore import MISJUDGED, regrade


def passes(problem, code):
    sample = problem["sample"]
    tests = json.loads(sample["input_output"])
    if not tests["inputs"] or len(tests["inputs"]) != len(tests["outputs"]):
        raise ValueError("Invalid official tests")
    # Route evaluator diagnostics away from the verifier's own output.
    with contextlib.redirect_stdout(sys.stderr):
        from lcb_runner.evaluation.compute_code_generation_metrics import evaluate_generations_by_problem

        outcomes, metadata = evaluate_generations_by_problem(([code], sample, False, problem["timeoutSec"]))
    if len(outcomes) != 1 or len(metadata) != 1:
        raise RuntimeError("Incomplete evaluator result")
    if metadata[0].get("error_message") == "TestRunnerError":
        raise RuntimeError("The evaluator reported an ambiguous runner error")
    # The official pass@1 rule: an empty or incomplete result is not a pass.
    checks = outcomes[0]
    if len(checks) == len(tests["inputs"]) and all(check > 0 for check in checks):
        return True
    # rescore.py regrades a failed problem without starter code when the official grader misjudges it, or when the
    # program reads or writes through sys.stdin.buffer or sys.stdout.buffer; it calls regrade(qid, code, tests).
    regraded = problem["questionId"] in MISJUDGED or "stdin.buffer" in code or "stdout.buffer" in code
    if problem["starterCode"] or not regraded:
        return False
    passed, _ = regrade(problem["questionId"], code, list(zip(tests["inputs"], tests["outputs"])))
    return passed


def main():
    problem = json.loads(Path("/tests/hidden.json").read_text())
    solution = Path("/workspace/solution.py")
    code = solution.read_text() if solution.is_file() else ""
    Path("/logs/verifier/reward.txt").write_text("1" if passes(problem, code) else "0")


if __name__ == "__main__":
    main()
