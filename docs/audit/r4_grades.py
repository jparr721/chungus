"""Recount the published six-setup SWE-rebench run (R4) from Harbor's own grades.

Reads only R4's saved trial results. Every trial is counted with the reward Harbor
recorded in its result.json, errored trials included. Retries are never read.
Trial folders whose name ends in ".interrupted-<id>" are runs that were stopped and
restarted by the runner before they finished; they have no result.json and are skipped.

Harbor also records `reward_valid`. Its error policy marks the reward of a trial that
stopped on an API error (such as UnknownApiError) as not valid, even though the verifier
ran and recorded a reward. Those trials are still counted here with their recorded reward,
and are listed in the "reward-invalid" column.

Usage: python3 -I docs/audit/r4_grades.py [R4 trials folder]
"""

import json
import sys
from pathlib import Path

DEFAULT = (
    Path.home()
    / ".cache/chungus/benchmarks/swe-rebench-july-2026/benchmarks"
    / "chungus-2026-11-30T03-04-45-448Z-77531bd2/trials"
)
SETUPS = [
    "native-pi",
    "pi-standard",
    "pi-standard-map",
    "pi-task-driven",
    "pi-task-driven-map",
    "pi-task-driven-map-handoff",
]


def main() -> int:
    root = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT
    grades: dict[tuple[str, str], tuple[float | None, str | None, str | None]] = {}
    invalid: set[tuple[str, str]] = set()
    for result in sorted(root.glob("*/*/result.json")):
        folder = result.parent
        if folder.parent.name == "controls" or ".interrupted-" in folder.name:
            continue
        task, setup_attempt, _namespace = folder.name.rsplit("__", 2)
        setup = setup_attempt.rsplit("-", 1)[0]
        data = json.loads(result.read_text())
        reward = ((data.get("verifier_result") or {}).get("rewards") or {}).get("reward")
        exception = (data.get("exception_info") or {}).get("exception_type")
        chungus = ((data.get("agent_result") or {}).get("metadata") or {}).get("chungus") or {}
        key = (task, setup)
        if key in grades:
            raise SystemExit(f"two graded trials for {key}")
        grades[key] = (reward, exception, chungus.get("reason"))
        if data.get("reward_valid") is not True:
            invalid.add(key)

    found = {setup for _, setup in grades}
    if found != set(SETUPS):
        raise SystemExit(f"setups found {sorted(found)} differ from the expected {SETUPS}")
    tasks = sorted({task for task, _ in grades})
    missing = [(t, s) for t in tasks for s in SETUPS if (t, s) not in grades]
    print(f"tasks: {len(tasks)}  graded trials: {len(grades)}  missing: {missing or 'none'}")
    print()
    print(f"{'setup':28} solved  errored  errored-and-graded-0  ungraded  reward-invalid")
    for setup in SETUPS:
        rows = [grades[(t, setup)] for t in tasks if (t, setup) in grades]
        solved = sum(1 for reward, _, _ in rows if reward == 1.0)
        errored = [r for r in rows if r[1]]
        errored_zero = sum(1 for reward, _, _ in errored if reward == 0.0)
        ungraded = sum(1 for reward, _, _ in rows if reward is None)
        not_valid = sum(1 for t in tasks if (t, setup) in invalid)
        print(f"{setup:28} {solved:2}/{len(rows)}  {len(errored):7}  {errored_zero:20}  {ungraded:8}  {not_valid:14}")
    print()
    print("errored trials (Harbor's recorded grade):")
    for (task, setup), (reward, exception, reason) in sorted(grades.items()):
        if exception:
            valid = "invalid" if (task, setup) in invalid else "valid"
            print(f"  {task:38} {setup:28} reward={reward} ({valid})  {exception}: {reason}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
