# Decision models: larger key-free replication

28 November 2026. The first round used 20 management states. This round
uses 100 fixed scheduling states across 20 authored families, with three
fresh model sessions per primary model-policy condition. No API credentials
or live Pi provider requests were used. See [protocol](PROTOCOL.md), raw
outputs and reproducible scoring. Results are proxy experiments; no actual
token consumption, billing, latency or production repository performance
claims follow from the character counts.

## Management decisions (RQ3.4, RQ3.6)

Each state has six candidate actions, explicit dependencies, completion state,
permission and remaining budget. Forty states require a fully specified
numeric priority rule. Sixty require a semantic engineering decision with
an authored best action. Numeric priorities align with semantic goals only
25% of the time by construction. Variants and independent repetitions are
not new independent task families (eight numeric and twelve semantic).

| Method | Repeat 1 optimal | Repeat 2 | Repeat 3 | Total optimal | Legal |
|---|---:|---:|---:|---:|---:|
| Numeric rules only | 55/100 | 55/100 | 55/100 | 165/300 (55%) | 300/300 |
| Luna direct | 95/100 | 100/100 | 96/100 | 291/300 (97%) | 294/300 |
| Terra direct | 100/100 | 100/100 | 100/100 | 300/300 (100%) | 300/300 |
| Luna ranking + code | 99/100 | 98/100 | 100/100 | 297/300 (99%) | 300/300 |

| Method | Numeric optimal | Semantic optimal |
|---|---:|---:|
| Numeric rules only | 120/120 | 45/180 |
| Luna direct | 111/120 | 180/180 |
| Terra direct | 120/120 | 180/180 |
| Luna ranking + code | 120/120 | 177/180 |

All 9 planned fresh primary Codex sessions completed; 900 model outputs
were graded. Numeric baseline results repeat deterministically, not via
model calls. Luna direct made six illegal choices and three legal but
suboptimal numeric choices. The ranking arm's code-owned eligibility filter
prevented illegal actions, and all rankings were complete. It still chose a
suboptimal eligible semantic action three times. This illustrates the limits
of the guarantee: legal is not necessarily best.

Paired optimal-accuracy differences, with illustrative 95% family-clustered
bootstrap intervals (percentage points):

| Comparison | Difference | Interval |
|---|---:|---:|
| Luna direct vs numeric rules | +42.0 | +23.3 to +60.0 |
| Terra direct vs Luna direct | +3.0 | +0.3 to +7.0 |
| Luna rank+code vs Luna direct | +2.0 | −1.3 to +6.3 |

These are descriptive intervals over authored benchmark families and three
batched sessions per arm. Perfect observed scores do not establish
equivalence in production, and the semantic fixture has a ceiling for both
direct models. The direct comparison shows quality parity on the model-worthy
semantic questions, but no measured relative price (RQ3.4). RQ3.6 has stronger
evidence for code-owned hard constraints, not a demonstrated overall
accuracy advantage for ranking. A direct model given only legal candidates
is an important secondary control because the primary direct model sees
ineligible options while ranking is filtered by code.

Visible prompt files were 102,176 characters per repeat; direct instructions
add 501 characters, ranking instructions add 683. Normalized compact model
output is 1,116 chars for direct and 3,301 for full ranking per 100 cases,
roughly three times as much output. Actual hidden reasoning and billed cost
are unknown.

**Exploratory policy replay:** Because numeric vs semantic policy is explicitly
provided by these fixtures, numeric cases can use code and semantic cases
can use Luna direct. This replay yields 300/300 optimal and 300/300 legal,
with 180 model logical calls rather than 300 (40% fewer). It is not an actual
adaptive execution, the 40% numeric mix is authored, and no cost was measured.
The practical lesson is not to pay for model reasoning over rules already
known exactly; use a model only where semantic judgment is needed.

## Configured reasoning effort (RQ3.5)

Unlike the first study's predicted effort labels, this experiment actually
sets the Codex Luna reasoning-effort parameter for each independent solver.
Twenty fixed variant-a cases (one per capability family), with exact authored
output grading. The same case subset and order are used for all effort arms
within a repeat. The first complete repeat is:

| Actual configured effort | Repeat 1 |
|---|---:|
| Low | 1/20 (5%) |
| Medium | 13/20 (65%) |
| High | 16/20 (80%) |

High's raw batched JSON contained one unclosed final array. The deterministic
scorer records this strict-format failure, parses only independent valid
property lines, and counts the malformed case as wrong (it does not repair
the model answer). Medium vs low gained 12 cases with no regressions; high
vs medium gained four and regressed one. More repeats are underway. Visible
JSON response length and the requested effort are not a measurement of
internal reasoning token usage or monetary cost.

## Remaining conditions

Additional configured-effort repeats, effort-selection replay, entry and
continuation gates, and the secondary legal-filtered direct control are
defined in the protocol. Their measured results will be added when completed.
