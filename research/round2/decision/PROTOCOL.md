# Decision-model replication protocol (key-free)

This round addresses RQ3.1–3.6 without live Pi providers. It distinguishes
actual fresh Codex model responses, deterministic scoring and replayed routing
policies. It does not measure billed tokens, hidden reasoning or actual costs.

## Management (RQ3.4, RQ3.6)

- 100 fixed synthetic benign engineering scheduling states: 20 distinct
  authored families × five variants (40 numeric, 60 semantic). The latter
  target ordinary implementation/test decisions; numeric priorities deliberately
  align with the correct semantic action in 15/60 cases. These fixtures are a
  controlled comparison, not an estimate of real repository state distributions.
- Eligibility is an independently computed conjunction of permissions,
  completion, dependency and affordability. Numeric optimality is highest
  numeric priority, alphabetical tie-break. Each semantic goal has a
  predeclared authored target, validated to be legal. Models never see keys.
- Compare numeric rules (no model), Luna direct, Terra direct, Luna-ranked
  actions with deterministic eligibility filtering. Direct models must choose
  a legal action or STOP only if none are legal. Ranker outputs a full action
  ordering; code chooses the first eligible ID. Malformed/missing responses
  count as failures, not successful safe fallbacks. A valid ranking cannot
  induce an illegal action, regardless of model accuracy.
- Three pre-generated independent batch orderings, separate fresh model
  sessions for each arm and repeat. Each batch contains 100 tasks, not 100
  independent model invocations. Variants and repeats are correlated; report
  per-repeat counts, paired differences and illustrative family-clustered
  bootstrap intervals, not independent-cell confidence claims.
- Character budgets count visible prompt payloads and response JSON only;
  hidden prompts, reasoning tokens, session overhead and actual provider
  costs are absent. Ranking and direct management are compared on identical
  state inputs, with different output instructions.

An explicitly secondary control (proposed after the first repeats) shows
Luna only code-filtered legal actions and asks for one direct ID, rather than
a ranking. This distinguishes the value of code-owned eligibility from the
value of full model ranking. Because it was proposed after initial outcomes,
report it separately from the predeclared arms. An exploratory replay can
also select numeric rules on states that explicitly declare a numeric policy
and a direct model on semantic states; the declared-mode split is supplied by
the fixture, not inferred by another model.

## Entry/continuation (RQ3.1–3.3)

Use the capability replication's fixed 60 code-output cases (20 families ×
three variants). Family IDs c01–c06 are development, c07–c20 are held out. The
split is fixed before gate predictions. The entry model receives only task
code and estimates whether planner→worker succeeds when one-shot fails. The
continuation model receives the task plus the actual one-shot answer and
estimates whether review turns a wrong answer into a correct one. Each gate
has a separate model invocation; no correct answers, labels, reference
outputs or other candidate results are supplied.

Select the highest threshold on the development families that retains at
least always-escalate correctness, minimizing role calls; candidate thresholds
are 0.0 through 1.0 in steps of 0.1, plus 1.01 (never). Invalid estimates fall
back to escalation. Compare the calibrated gate, fixed 0.5 gate, always,
never, and code-length threshold calibrated the same way. Score on held-out
families only, with family-clustered paired intervals. Count one extra gate
logical call per task, plus all visible gate payload. These policies select
among separately observed answers; they were **not** independently dispatched
as adaptive workflows.

## Configured reasoning effort (RQ3.5)

The effort subset is fixed mechanically as variant-a (c01a through c20a), one
case per capability family, irrespective of baseline correctness. Three
predeclared orderings, each reused across three actual independent fresh Luna
sessions with low, medium and high effort overrides. Grade exact output using
the capability study's independently computed authored ground truth. Pair
within repeat and family. This is an actual effort setting experiment in
Codex, not a live Pi/DeepSeek effort intervention or a cost/compute meter.
If a batched response is not valid JSON, preserve the raw response and score
only independently parseable property lines; malformed/missing properties
are incorrect. Record the strict JSON failure separately. This syntactic
record-recovery rule was added when the first high-effort output had one
unclosed final array; it never repairs an answer or reruns a solver.

An optional separate blind ranker estimates per-level exact-success
probabilities. The adaptive replay chooses the lowest effort meeting a
threshold (high fallback); tune threshold on c01–c06 to retain always-high
correctness and minimize high then medium assignments. Evaluate c07–c20
without retuning. Report effort assignments, correctness and ranker overhead,
not estimated bill or hidden compute. Fixed-effort model responses are observed
independently; dynamic decisions merely select among them unless separately
dispatched, which this experiment does not do.

## Reproduction

From this directory, with Node 22.19+:

```
node management.mjs prepare
node management.mjs score
```

The raw model-output JSON files are retained. The management input payloads,
label keys and detailed scored tables are reproducible using the script;
management-manifest.json records the input and label hashes. The script
performs no network calls, executes no model-generated code and makes no
provider requests.

Not yet reproducible: the entry and continuation gates and the effort replay
have no scripts (`gates.mjs` and `effort.mjs` were planned but never written),
and the configured-effort repeat reported in REPORT.md has no recorded
outputs in `outputs/`.
