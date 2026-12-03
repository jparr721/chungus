"""How a trial ended, from Harbor's receipt and the agent's own records. No Docker, no model."""
import json
from types import SimpleNamespace
import unittest

from outcomes import control_reward, outcome, pi_provider_failure, pi_reply_failed, provider_failed


def receipt(reward=None, error=None, state=None):
    return {"exception_info": None if error is None else {"exception_type": error},
            "verifier_result": None if reward is None else {"rewards": {"reward": reward}},
            "agent_result": {"metadata": {} if state is None else {"chungus": {"state": state}}}}


def pi_log(*events):
    return "\n".join(["installer noise", *(json.dumps(event) for event in events)])


START = {"type": "auto_retry_start", "attempt": 1, "maxAttempts": 3, "delayMs": 2000, "errorMessage": "429"}
ERROR = {"type": "message_end", "message": {"role": "assistant", "stopReason": "error", "errorMessage": "429"}}
REPLY = {"type": "message_end", "message": {"role": "assistant", "stopReason": "stop"}}


def exhausted(attempt=3, final="429 rate limit"):
    return {"type": "auto_retry_end", "success": False, "attempt": attempt, "finalError": final}


class ChungusOutcomeTest(unittest.TestCase):
    def test_the_recorded_state_decides_and_harbor_s_exit_class_does_not(self):
        cases = [
            (receipt(1, "NonZeroAgentExitCodeError", "budget_exhausted"), "solved"),
            (receipt(0, None, "completed"), "model failure"),
            (receipt(0, "NonZeroAgentExitCodeError", "budget_exhausted"), "model failure"),
            (receipt(0, "ApiRateLimitError", "provider_error"), "provider failure"),
            (receipt(None, "AgentAuthenticationError", "provider_error"), "provider failure"),
            (receipt(0, "NonZeroAgentExitCodeError", "infra_error"), "harness failure"),
            (receipt(0, "NonZeroAgentExitCodeError", "unsupported"), "harness failure"),
            (receipt(0, None, None), "harness failure"),  # no status.json at all
            (receipt(None, "VerifierTimeoutError", "completed"), "harness failure"),
        ]
        for saved, expected in cases:
            with self.subTest(saved=saved):
                self.assertEqual(outcome(saved, "chungus"), expected)


class PiOutcomeTest(unittest.TestCase):
    def test_retries_spent_on_the_last_reply_is_a_provider_failure(self):
        self.assertTrue(pi_provider_failure(pi_log(START, ERROR, exhausted())))
        self.assertEqual(outcome(receipt(0), "pi", pi_log(START, ERROR, exhausted())), "provider failure")

    def test_recovered_cancelled_or_unretried_errors_are_not_provider_failures(self):
        recovered = pi_log(START, ERROR, {"type": "auto_retry_end", "success": True, "attempt": 1}, REPLY)
        cancelled = pi_log(START, ERROR, exhausted(1, "Retry cancelled"))
        early = pi_log(START, ERROR, exhausted(1))  # a non-retryable error after one retry
        later = pi_log(START, ERROR, exhausted(), REPLY)
        for log in (recovered, cancelled, early, later, None, ""):
            with self.subTest(log=log):
                self.assertFalse(pi_provider_failure(log))

    def test_standalone_pi_outcomes(self):
        self.assertEqual(outcome(receipt(1), "pi", None), "solved")
        self.assertEqual(outcome(receipt(0), "pi", pi_log(REPLY)), "model failure")
        self.assertEqual(outcome(receipt(0, "AgentTimeoutError"), "pi", pi_log(REPLY)), "harness failure")
        self.assertEqual(outcome(receipt(None), "pi", pi_log(REPLY)), "harness failure")

    def test_a_failed_last_reply_is_a_harness_failure_although_pi_exited_0(self):
        # Pi in JSON mode exits 0 after an error reply, so Harbor records no error (Fact 4). A 401, a 400, a context
        # overflow, or an error whose retries stopped early is a harness failure, as it is for Chungus (infra_error).
        early = pi_log(START, ERROR, exhausted(1))
        aborted = pi_log(REPLY, {"type": "message_end", "message": {"role": "assistant", "stopReason": "aborted"}})
        for log in (pi_log(ERROR), early, aborted, pi_log("installer noise only"), "", None):
            with self.subTest(log=log):
                self.assertTrue(pi_reply_failed(log))
                self.assertEqual(outcome(receipt(0), "pi", log), "harness failure")
        self.assertFalse(pi_reply_failed(pi_log(START, ERROR, {"type": "auto_retry_end", "success": True, "attempt": 1}, REPLY)))

    def test_controls_are_never_provider_failures(self):
        self.assertFalse(provider_failed(receipt(0, None, "provider_error"), "nop", None))


class ControlRewardTest(unittest.TestCase):
    # Moved from test_harbor_benchmark.py (DerivedPackageTest), with reward renamed control_reward.
    def test_a_control_grade_requires_a_clean_verifier_result(self):
        result = SimpleNamespace(reward_valid=True, exception_info=None, verifier_result=SimpleNamespace(rewards={"reward": 0}))
        self.assertEqual(control_reward(result), 0)
        result.exception_info = object()
        self.assertIsNone(control_reward(result))
        self.assertIsNone(control_reward(None))
