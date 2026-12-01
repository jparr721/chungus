# Context replication, round 2 (predeclared)

## Scope

100 new exact-answer benign repository-reading snapshots: 25 independently
authored operation families × four value/placement variants. These are synthetic
repository records, not observed multi-turn agent trajectories. The four modes
place the needed facts in current handoffs, older tool observations, archived
records, or split across them. Every case includes plausible rejected/stale
or unrelated records. Query, answer, source, modes and value generation are
fixed by `fixtures.ts`. The answer is computed by author-written arithmetic
and string expressions, never model execution.

## Comparisons and repeat policy

Three fresh independent Terra sessions per primary solver condition, each
reading only answer-free cases for one arm, with the same 100 case IDs and
question. Fresh Luna runs generate the relevance and compaction scores for
each replicate, and fresh Terra runs produce conventional summaries. A batch
is one session, not 100 independent invocations. No API key or provider usage
meter is available; counts are visible JSON/prompt character payloads, never
actual token counts, latency or cost.

| Priority | Arm | Purpose |
|---|---|---|
| Primary | full | all current context, no archive retrieval |
| Primary | full-retrieval | matches full, archive retrieval on |
| Primary | lexical | heuristic selection, no compaction, archive retrieval |
| Primary | masked | heuristic selection, blind observation masking, archive retrieval |
| Primary | decision | model relevance + decision retention, archive retrieval |
| Primary | summary | heuristic selection, conventional question-aware summary, archive retrieval |
| Secondary | decision-selection | compare against lexical with no compaction |
| Secondary | decision-compaction | compare against masked and summary with same lexical selection |
| Secondary | notes-verbose / notes-concise | two independent Luna handoff styles; Terra downstream |

Try all arms×3 repeats if feasible. Primary ordering and matched repeat policy
are fixed before model response. If wall-clock constraints prevent the full
design, report completed repeats and do not count incomplete comparisons as
replicated. For RQ2.3, summary must be compared to **decision-compaction**, not
the combined arm. For RQ2.6, both note arms must have equal source access.
The runner also projects secondary arms without solving; this is context
structure measurement, not accuracy evidence.

Scope adjustment before any secondary arm output: given the 300k-character
rank batches and three independent research leads sharing slots, retain all
100 cases ×3 for the core full+retrieval vs combined-decision comparison.
For every other model condition use the same fixed 50-case subset: family
zero-based index modulo 4 and that mode plus 2 modulo 4 (two variants per
family). This includes all 25 families and approximately equal evidence
placements. The selection is a fixed index rule, not based on correctness.
Three repeats remain required; rank/production projections cover all 100.
Compare the subset against the identical IDs in the core full condition.
The fixed parity rule incidentally selects only archive-dependent split
variants in this subset; split-old variants remain represented in the full
100-case core. Preserve this limitation rather than change the subset after
seeing solver outcomes.

Rank repeat 3 execution deviation: the first fresh Luna batch declined to
score all 200 jobs within its turn and wrote no artifact. Discard that
incomplete attempt (no usable scores) and restart in deterministic disjoint
halves, 0–99 and 100–199 in the fixed generated rank-job order, using two
fresh Luna sessions. Preserve each raw part and merge mechanically. The
batch/session count differs for repeat 3; no per-case rank outcome is reused.
The failed session is noted but its actual usage is unknown.

Threshold 0.7, max handoff 20,000 chars, 240 chars per masked observation,
one recent observation protected, two historical retrieval slots. Exactly
the production `selectContext` and `compactObservations` functions are used.
Required task prompt and latest observation always survive. Rank job aliases
are mapped back to original hashes by the runner; each score must be finite
in [0,1] and the number of scores must match. Conventional summaries receive
question and the same old observations, a maximum of 480 chars per case; the
latest observation is protected identically. Source and archived records are
provided to both handoff generators; verbose and concise styles have identical
access, but concise requested maximum 100 chars. Breaches are recorded.

The primary comparisons are paired per case. Report correct/100 per repeat,
mean difference and descriptive family-cluster bootstrap 95% uncertainty
(resample 25 families; report batch variability separately). No test-time
threshold tuning or exclusion of wrong/missing answers. Actual inference
cost, DeepSeek transfer and real multi-turn performance remain unresolved.
