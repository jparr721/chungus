"""Per-trial tokens and cost from the agents' own records; no price is built in."""
import json
import unittest

from benchmark_usage import chungus_calls, pi_calls, trial_usage

PRICE = {"input": 1.0, "output": 2.0, "cacheRead": 0.5, "cacheWrite": 1.0}


def pi_message(provider, model, cost, total_from_provider=False, **tokens):
    usage = {"input": 100, "output": 10, "cacheRead": 50, "cacheWrite": 0, **tokens,
             "cost": {"total": cost, **({"totalFromProvider": True} if total_from_provider else {})}}
    return json.dumps({"type": "message_end", "message": {"role": "assistant", "provider": provider, "model": model, "usage": usage}})


def chungus_events(*calls, pending=0):
    events = [{"type": "run_start"}]
    for index, (provider, model, usage) in enumerate(calls):
        events += [{"type": "inference_start", "id": str(index), "role": "worker"},
                   {"type": "inference_end", "id": str(index), "provider": provider, "model": model, "usage": usage}]
    events += [{"type": "inference_start", "id": f"p{i}", "role": "worker"} for i in range(pending)]
    return "\n".join(json.dumps(event) for event in events) + "\n"


class UsageTest(unittest.TestCase):
    def test_standalone_pi_tokens_and_catalog_cost(self):
        text = "\n".join(["installer noise", pi_message("acme", "big", 0.25), pi_message("acme", "big", 0.5),
                          json.dumps({"type": "message_end", "message": {"role": "user"}})])
        usage = trial_usage(pi_calls(text), {})
        self.assertEqual((usage["calls"], usage["inputTokens"], usage["outputTokens"], usage["cacheReadTokens"]), (2, 300, 20, 100))
        self.assertEqual((usage["costUsd"], usage["costComplete"], usage["costSources"]), (0.75, True, ["catalog"]))

    def test_a_zero_or_missing_catalog_price_leaves_the_tokens_and_marks_the_cost_unpriced(self):
        text = "\n".join([pi_message("acme", "big", 0.25), pi_message("acme", "free", 0)])
        usage = trial_usage(pi_calls(text), {})
        self.assertEqual((usage["costUsd"], usage["costComplete"], usage["unpricedCalls"]), (0.25, False, 1))
        self.assertEqual(usage["costSources"], ["catalog", "unpriced"])
        self.assertEqual(usage["byModel"]["acme/free"]["inputTokens"], 150)
        self.assertIsNone(usage["byModel"]["acme/free"]["costUsd"])

    def test_a_price_override_from_the_settings_prices_unpriced_and_catalog_calls_but_not_billed_ones(self):
        text = "\n".join([pi_message("acme", "free", 0), pi_message("acme", "big", 9.0),
                          pi_message("acme", "big", 3.0, total_from_provider=True)])
        usage = trial_usage(pi_calls(text), {"acme/free": PRICE, "acme/big": PRICE})
        # 100 input + 10 output + 50 cache read at the override = (100*1 + 10*2 + 50*0.5) / 1e6
        self.assertAlmostEqual(usage["byModel"]["acme/free"]["costUsd"], 145e-6)
        self.assertAlmostEqual(usage["byModel"]["acme/big"]["costUsd"], 145e-6 + 3.0)
        self.assertEqual(usage["costSources"], ["billed", "override"])
        self.assertTrue(usage["costComplete"])

    def test_chungus_receipts_and_unfinished_calls(self):
        tokens = {"inputTokens": 100, "outputTokens": 10, "cacheReadTokens": 50, "cacheWriteTokens": 5}
        text = chungus_events(("acme", "big", {**tokens, "billedUsd": None, "estimatedUsd": 0.2}),
                              ("ranker", "small", {**tokens, "billedUsd": None, "estimatedUsd": None}),
                              ("ranker", "small", {"billedUsd": None, "estimatedUsd": None}), pending=1)
        usage = trial_usage(chungus_calls(text), {})
        self.assertEqual((usage["calls"], usage["unsettledCalls"], usage["unpricedCalls"]), (3, 1, 2))
        self.assertEqual(usage["costUsd"], 0.2)
        self.assertFalse(usage["costComplete"])
        self.assertIsNone(usage["inputTokens"], "a call that reported no tokens makes the total unknown, never zero")
        self.assertEqual(usage["byModel"]["acme/big"]["inputTokens"], 155)
        priced = trial_usage(chungus_calls(text), {"ranker/small": PRICE})
        self.assertEqual(priced["unpricedCalls"], 1, "an override needs the call's tokens")

    def test_no_record_means_unknown(self):
        usage = trial_usage(None, {})
        self.assertEqual((usage["calls"], usage["costUsd"], usage["costComplete"], usage["costSources"]), (None, None, False, []))


if __name__ == "__main__":
    unittest.main()
