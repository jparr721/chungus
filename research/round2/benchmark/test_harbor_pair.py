"""Harbor configuration checks only; no trial or provider calls."""
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest

from harbor_pair import trial_config, reward, MODEL, PI_VERSION


class HarborPairTest(unittest.TestCase):
    def test_same_task_model_pi_version_effort_and_turn_budget(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "task").mkdir()
            plan = {"budgetCalls": 20, "version": "fixture"}
            pi = trial_config(root, plan, "pi")
            chungus = trial_config(root, plan, "chungus")
            self.assertEqual(pi.task, chungus.task)
            self.assertEqual(pi.agent.model_name, MODEL)
            self.assertEqual(chungus.agent.model_name, MODEL)
            for key, expected in (("version", PI_VERSION), ("reasoning_effort", "medium"), ("max_turns", 20)):
                self.assertEqual(pi.agent.kwargs[key], expected)
                self.assertEqual(chungus.agent.kwargs[key], expected)
            self.assertEqual(chungus.agent.import_path, "harbor_agent:ChungusPi")
            # Neither model arm inherits the task's 3000 s agent deadline.
            self.assertEqual(pi.agent.override_timeout_sec, chungus.agent.override_timeout_sec)
            self.assertGreaterEqual(pi.agent.override_timeout_sec, 7 * 24 * 3600)
            self.assertEqual(trial_config(root, plan, "nop").agent.name, "nop")
            self.assertEqual(trial_config(root, plan, "oracle").agent.name, "oracle")
            with self.assertRaises(ValueError):
                trial_config(root, plan, "other")

    def test_invalid_native_grades_are_unknown(self):
        result = SimpleNamespace(reward_valid=True, exception_info=None,
                                 verifier_result=SimpleNamespace(rewards={"reward": 0}))
        self.assertEqual(reward(result), 0)
        result.exception_info = object()
        self.assertIsNone(reward(result))
        self.assertIsNone(reward(None))


if __name__ == "__main__":
    unittest.main()
