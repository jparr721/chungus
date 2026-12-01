# Chungus Research Questions

Chungus investigates whether a new inference-time orchestration architecture inspired by GVS5H can improve DeepSeek's coding capabilities, and whether decision-model-assisted execution and context management can make those improvements substantially more cost-efficient.

These questions guide the research. The current implementation is a Pi extension. The repository benchmark compares it with Harbor's standalone Pi agent on the same bugs.

Track answers, confidence and remaining experiments in [research/STATUS.md](research/STATUS.md). The initial key-free Luna/Terra experiments are recorded in [research/KEYFREE_RESEARCH.md](research/KEYFREE_RESEARCH.md).

## RQ1 — Capability improvement

- **RQ1.1:** Can a GVS5H-inspired orchestration architecture make DeepSeek demonstrably better at coding than a single-agent baseline?
- **RQ1.2:** Can the redesigned orchestration improve DeepSeek's repository-level engineering performance relative to standard Pi?
- **RQ1.3:** Does the improvement persist under equivalent inference budgets?
- **RQ1.4:** Which changes to orchestration design—including role decomposition, sequencing, agent handoffs, shared state, prompt structure, and verification—improve performance relative to the original GVS5H design?

The [GVS5H paper](https://arxiv.org/html/2608.26480v2) already reports that its v2 architecture improved DeepSeek V4.1 Flash from 88.4% to 92.0% pass@1 on 100 hard LiveCodeBench problems, at a cost of $3.46 versus $15.43 per pass (Tables 1–2). This is the motivation and a reference baseline for Chungus, not an unanswered research question. Reproducing the original architecture may be useful as a control; the objective is to explore and improve the orchestration design itself, not merely replicate the published result.

## RQ2 — Context management

- **RQ2.1:** Can role-specific context selection reduce the information passed between agents?
- **RQ2.2:** Can dynamic context selection reduce context consumption within an individual agent's execution?
- **RQ2.3:** Can decision-model-assisted compaction outperform traditional LLM summarization?
- **RQ2.4:** Can selectively retrieving previously excluded context improve performance and information retention?
- **RQ2.5:** What efficiency and performance improvements are achievable by combining context selection and compaction?
- **RQ2.6:** Can controlling what and how much information agents generate for subsequent context reduce total inference cost while preserving task performance?

Context selection determines which information an agent needs. Context compaction determines how much detail that information needs to retain. Context generation determines what information is produced in the first place, incurring output-token costs as well as downstream input-token costs when reused. Original information should remain recoverable outside the active context.

## RQ3 — Inference optimization

- **RQ3.1:** Can a decision model determine when orchestration is necessary?
- **RQ3.2:** Can a decision model reduce unnecessary agent invocations?
- **RQ3.3:** Can a decision model identify when additional reasoning is unlikely to improve the solution?
- **RQ3.4:** Can we replace or assist expensive management decisions using substantially cheaper models?
- **RQ3.5:** Can reasoning effort be allocated dynamically across different roles and tasks?
- **RQ3.6:** Can model-guided deterministic decision logic outperform decisions made entirely by an LLM?

An important hypothesis is that decision models can provide structured estimates, rankings, or references to predefined code paths rather than directly controlling execution. The harness can then apply explicit rules, budgets, and verification requirements to determine the final action. For example, a model might score the usefulness of context fragments while deterministic logic controls retention, compaction, and retrieval.

## RQ4 — Combined system

- **RQ4.1:** Can we combine these optimizations to substantially reduce total inference cost while retaining the original capability improvement?
- **RQ4.2:** Can Chungus achieve a better cost–performance frontier than standard Pi?

## Initial experimental principles

- Begin with existing lightweight decision models; training a new model is not a prerequisite.
- Establish reproducible baselines for the selected DeepSeek checkpoint, including the original GVS5H approach where applicable, before attributing gains to Chungus's own innovations.
- Include a single-agent continuation/repair control under the same total inference budget and public verification opportunities, to distinguish the value of orchestration from simply spending more compute.
- Evaluate context selection and compaction independently and together.
- Compare model-assisted decisions against deterministic heuristics where applicable.
- Measure task success, total inference cost, input and output token consumption, and execution latency. Include decision-model overhead and any additional work caused by poor decisions.
- Keep each experimental intervention separable so its contribution can be measured independently.

The primary efficiency metric is total cost per successfully completed task, considered alongside task success rate and equivalent-budget comparisons.
