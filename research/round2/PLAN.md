# Research round 2

Goal: move beyond the initial 12–20-case studies, then test the same ideas
with real Pi/DeepSeek runs and actual inference costs. Keep results separate
from the implementation PR.

| Phase | Questions | Proposed live evaluation |
|---|---|---|
| Capability | RQ1.1–1.4 | 100 LiveCodeBench tasks × 5 repeats; 50 repository tasks × 3 repeats; single, budgeted review, GVS5H and task-driven controls. |
| Context | RQ2.1–2.6 | About 100 context cases × 3 repeats, then complete multi-turn repository tasks. Isolate selection, compaction, retrieval and generation. |
| Decision models | RQ3.1–3.6 | About 100 management cases × 3 repeats, then fresh adaptive executions. Compare inexpensive models and deterministic policies. |
| Combined | RQ4.1–4.2 | Standard Pi, original orchestration, unoptimized and optimized Chungus at several equal budgets. |

## Execution order

1. Validate authenticated Pi, a real model, usage receipts and an isolated
   independent grader on a small benign smoke test.
2. Freeze the task splits, controls, actual budgets and grader identities
   before running the full capability comparisons.
3. Use their traces for the context and decision experiments. Evaluate
   decision policies on held-out tasks, including their own overhead.
4. Combine the best supported changes and compare the systems at equivalent
   cost and equivalent task quality.

For this round, key-free Luna/Terra replications use authored benign tasks
and independent exact grading. They are not replacements for authenticated
Pi runs or the official benchmark. Record per-task paired results,
independent repeats, uncertainty, input and output separately, and actual
cost only when provider receipts exist. Count all auxiliary calls, retries
and failures. A negative or inconclusive result is legitimate evidence.

See [STATUS.md](../STATUS.md) for the question-by-question ledger.
