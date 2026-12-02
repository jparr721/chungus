"""How a benchmark trial ended. The runner reads only Harbor's receipt and the agent's own records.

- solved: Harbor's verifier gave reward 1.
- provider failure: the model provider kept failing until the agent's retries ran out. Chungus records this as its
  run state `provider_error`; standalone Pi writes it to its JSON event stream (`pi.txt`). Resume runs these again.
- model failure: the agent ended normally and Harbor graded the result 0. For Chungus this is the run state
  `completed` or `budget_exhausted`, whatever error Harbor recorded; for standalone Pi, Harbor recorded no error and
  Pi's last reply ended normally.
- harness failure: everything else, so that every trial counts. Harbor gave no grade; Chungus ended `infra_error`,
  `unsupported` or `cancelled`, or left no state; or, for standalone Pi, Harbor recorded an error, or Pi's last reply
  ended in an error (a 401, a 400, a context overflow, retries that stopped early) or was aborted, or Pi recorded no reply.
"""
from benchmark_usage import json_lines

OUTCOMES = ("solved", "model failure", "harness failure", "provider failure")
FINISHED_STATES = ("completed", "budget_exhausted")
PROVIDER_STATE = "provider_error"
# Pi's finalError when the user stops a retry series (pi-coding-agent core/agent-session.js, _finishCancelledRetry).
RETRY_CANCELLED = "Retry cancelled"
# Stop reasons of a Pi reply that did not end normally.
FAILED_REPLY = ("error", "aborted")


def harbor_grade(saved):
    """Harbor's grade for a trial, including one whose agent errored: Harbor grades the checkout it left."""
    rewards = ((saved or {}).get("verifier_result") or {}).get("rewards") or {}
    value = rewards.get("reward")
    return int(value) if set(rewards) == {"reward"} and value in (0, 1) else None


def control_reward(result):
    """A control's grade: only a clean verifier result counts."""
    if result is None or not result.reward_valid or result.exception_info is not None:
        return None
    values = result.verifier_result.rewards
    return values["reward"] if values and set(values) == {"reward"} and values["reward"] in (0, 1) else None


def chungus_state(saved):
    return (((saved.get("agent_result") or {}).get("metadata") or {}).get("chungus") or {}).get("state")


def pi_provider_failure(log):
    """True when standalone Pi's last reply was a provider error and its retries for it were all spent. A
    non-retryable error on the last allowed retry looks the same in Pi's events (the plan's Risks, item 12)."""
    spent = failed = False
    limit = None
    for event in json_lines(log):
        kind = event.get("type")
        if kind == "auto_retry_start":
            limit, spent = event.get("maxAttempts"), False
        elif kind == "auto_retry_end":
            spent = (event.get("success") is False and event.get("finalError") != RETRY_CANCELLED
                     and limit is not None and event.get("attempt") == limit)
        elif kind == "message_end" and (event.get("message") or {}).get("role") == "assistant":
            failed = event["message"].get("stopReason") == "error"
            if not failed:
                spent = False
    return spent and failed


def pi_reply_failed(log):
    """True when standalone Pi recorded no reply, or its last reply ended in an error or was aborted. Pi in JSON mode
    exits 0 either way, so Harbor's receipt cannot tell."""
    last = None
    for event in json_lines(log):
        if event.get("type") == "message_end" and (event.get("message") or {}).get("role") == "assistant":
            last = event["message"]
    return last is None or last.get("stopReason") in FAILED_REPLY


def provider_failed(saved, agent, pi_log=None):
    if agent == "chungus":
        return chungus_state(saved) == PROVIDER_STATE
    if agent == "pi":
        return pi_provider_failure(pi_log)
    return False  # nop and oracle controls make no model calls


def outcome(saved, agent, pi_log=None):
    grade = harbor_grade(saved)
    if grade == 1:
        return "solved"
    if provider_failed(saved, agent, pi_log):
        return "provider failure"
    if grade is None:
        return "harness failure"
    if agent == "chungus":
        return "model failure" if chungus_state(saved) in FINISHED_STATES else "harness failure"
    if agent == "pi" and pi_reply_failed(pi_log):
        return "harness failure"
    return "harness failure" if saved.get("exception_info") else "model failure"
