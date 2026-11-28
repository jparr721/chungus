# Key-free context management pilot

**Status: completed exploratory experiment, not a DeepSeek or billed-token benchmark.**
The runner uses the implementation in `src/context.ts`. Actual Codex model sessions
performed the ranking, summarization, handoff generation and answering; a separate
exact-answer scorer evaluates all outputs. No provider API key or generated code
execution was required.

## Protocol

- Twelve synthetic repository-reading tasks, balanced across current handoff,
  older tool observations, archived facts and mixed dependencies (three each).
  Exact string or integer answers; original facts are intentionally arbitrary.
  Long old observations place decisive lines in their middle to stress masking.
- Terra (`gpt-6.1-terra`) is the solver in every condition. Fresh, blinded,
  independent model sessions receive only their condition's generated prompt batch.
  Luna (`gpt-6-luna`) supplies relevance scores and upstream handoffs; Terra
  supplies conventional question-aware summaries. All use their default effort.
- Actual `selectContext` and `compactObservations` perform the projections.
  Pure lexical selection, mask-only compaction, bounded decision-ranking at
  threshold 0.7, and archive retrieval are separable. Rank candidate IDs are
  mapped to short stable aliases for the pilot; the code still validates all
  scores and applies its own retention and budget policies.
- The conventional summarizer sees the old observations and question, retains
  pertinent facts, and has a 480-character cap per task. It does not see the
  handoff or archive; downstream selection and retrieval are the same as the
  decision-compaction arm.
- Two independent Luna sessions generate detailed versus <=100-character
  evidence handoffs from identical full records. Two further Terra sessions
  answer using those handoffs alone.
- 13 conditions × 12 exact answers = 156 graded solver outputs. Twenty-four
  logical ranking jobs, 12 summaries and 24 handoffs were produced in four
  auxiliary sessions (17 actual model sessions in total). Ranking results are
  reused across matching ablations, but their overhead is charged to each
  condition as if it had made all of the required logical ranking requests.
- Full + retrieval and lexical + retrieval are additional matched controls
  added after the initial projection ablations to avoid attributing the effect
  of archive access to ranking. All twelve fixture answers, threshold and
  matching policy are fixed in the runner.

## Results

The input/output columns are visible character payloads summed across all tasks,
including model-assisted context work. The solver text is counted directly,
auxiliary jobs and responses as compact JSON, and solver responses as compact
JSON. These are reproducible proxies, **not tokens or dollars**; system prompts,
tool wrappers, hidden model reasoning, provider caching and latency are not
measured. Each condition was run once, batched across its twelve items.

| Condition | Exact correct | Solver input | Auxiliary input | Total visible input | Total visible output |
|---|---:|---:|---:|---:|---:|
| Full, no retrieval | 7/12 | 52,748 | 0 | 52,748 | 363 |
| Full + retrieval | 12/12 | 53,566 | 0 | 53,566 | 352 |
| Lexical selection | 6/12 | 39,927 | 0 | 39,927 | 365 |
| Lexical selection + retrieval | 11/12 | 40,921 | 0 | 40,921 | 354 |
| Mask observations only | 3/12 | 23,474 | 0 | 23,474 | 373 |
| Lexical selection + mask | 2/12 | 10,653 | 0 | 10,653 | 375 |
| Lexical selection + mask + retrieval | 6/12 | 11,647 | 0 | 11,647 | 369 |
| Decision selection + mask + retrieval | 7/12 | 11,896 | 13,066 | 24,962 | 1,201 |
| Lexical selection + decision compaction + retrieval | 11/12 | 17,887 | 37,644 | 55,531 | 1,041 |
| Decision selection + decision compaction + retrieval | 12/12 | 18,136 | 50,709 | 68,845 | 1,872 |
| Lexical selection + Terra summary + retrieval | 11/12 | 6,336 | 37,596 | 43,932 | 2,088 |
| Detailed Luna handoff | 12/12 | 5,277 | 49,084 | 54,361 | 3,093 |
| Concise Luna handoff | 12/12 | 3,418 | 49,084 | 52,502 | 1,234 |

### What this establishes

- **RQ2.1 — Role-specific selection:** lexical selection reduces input by 24.3%
  without retrieval, but misses C03: a relevant locale table whose words do not
  match the specific wrapper name. Decision ranking restores C03 under the
  matched mask/retrieval arm; ranking adds 13,066 input characters. This shows
  why semantic ranking can matter, not that ranking is always economical.
- **RQ2.2 — Within-agent context:** blind observation masking reduces solver
  input by 55.5%, but loses four exact solutions. Decision-guided selective
  retention restores all five old-fact-dependent cases in its matched retrieval
  arm (C04/C05/C06/C10/C12), at the cost of reading candidates to score them.
  This is a request-level snapshot, not a measured multi-turn trajectory.
- **RQ2.3 — Decision versus summarization:** with identical lexical selection
  and retrieval, both approaches get 11/12. Summarization has 6,336 solver-input
  characters versus 17,887, and 43,932 versus 55,531 total visible input; it
  produces more output (2,088 versus 1,041 total). **No win over conventional
  summarization demonstrated** at equal character pricing. Actual model pricing,
  cache behavior and retention on larger tasks may change the comparison.
- **RQ2.4 — Retrieval:** full access with retrieval recovers 5/5 previously
  unanswerable cases at just 818 extra solver characters. The masked and
  lexical arm recovers four cases (C07/C08/C09/C11) at +994 chars; C12 still
  needs the masked implementation. Retrieval is a strong low-overhead mechanism
  on these traceable fixtures, but depends on the archive and search recall.
- **RQ2.5 — Combined context processing:** both decision stages + retrieval
  preserve 12/12 while reducing the solver's active input 66.1% relative to
  full + retrieval. Total visible input rises 28.5%, however, because the
  ranker itself reads 50,709 chars. At equal character prices the full arm
  wins. Ignoring output and tokenization, ranker input must be priced below
  ~70% of solver input for the decision arm to break even (35,430 saved /
  50,709 added), or the same projection/rank results must be reused across
  multiple requests. That is a sensitivity analysis, not a measured cost.
- **RQ2.6 — Context generation:** concise evidence-first handoffs total 593
  raw note characters vs 2,452 detailed (75.8% reduction); downstream input
  falls 35.2%, and total visible output falls 60.1%. Both score 12/12.
  Including the identical source-reading workload, total visible payload falls
  from 57,454 to 53,736 chars (6.5%). Handoff generation therefore matters on
  **both** sides of inference, but the one-hop end-to-end saving is smaller
  than the note reduction; reuse may amplify it.

### Follow-up: cost interpretation (28 November 2026)

In the 12/12 full + retrieval and combined decision arms, worker output is
identical (352 chars); the decision model additionally reads 50,709 chars
and produces 1,520 chars. The worker saves 35,430 input chars. In a simplified
common-tokenization character-price model, let `w_i` denote worker input price
and `d_i, d_o` decision-model input and output prices. Break-even requires:

```
50,709 × d_i + 1,520 × d_o < 35,430 × w_i
```

Ignoring the decision model's output, its input must be priced below 69.9%
of the worker's. If its input and output prices scale by the same fraction
of the respective worker rates and output costs four times input, that
threshold is about 62.4%. These are hypothetical sensitivities; hidden
reasoning, tokenization, caching and actual prices were not measured.

[GVS5H Table 2](https://arxiv.org/html/2608.26480v2#S3.SS2) reports DeepSeek's
manager-arm input as about 2.9% of total inference spend ($0.45 of $15.43).
At that cost mix, a 28.5% increase in input spend with unchanged output
would increase the total bill only 0.83%; a free ranker reducing input spend
by 66.1% would save about 1.93% overall if output is unchanged. Neither
calculation predicts Chungus's real costs. Reducing active context may also
improve quality or reduce reasoning/output consumption, which requires
separate experiments.

### Recommendation

Default to recoverable lexical selection/retrieval, preserve recent/raw useful
observations, and generate concise evidence handoffs. Compare query-aware
summarization and decision retention on harder traces before paying for a
ranker at every model request. Rank only ambiguous/high-impact contexts or
when the expected amortized saving justifies the classification cost.
The deliberately centered hidden facts make this a stress test, not an
estimate of how frequently production masking fails. Only one batched run
per condition limits stochastic confidence; real repositories, repeated
runs, token usage and per-model rates are required for claims.

## Reproduce the scoring

From the repository root with the project's Node version:

```sh
node --experimental-strip-types research/context-pilot.ts prepare
# Generated prompts are answer-free. Raw model responses are already retained.
node --experimental-strip-types research/context-pilot.ts project
node --experimental-strip-types research/context-pilot.ts score
```

The runner regenerates the model-visible prompts from its fixtures. Raw
ranking, summary, handoff and answer JSON files and per-item exact scores
are retained in [context-pilot/](context-pilot/). Generated prompt batches
and projection metrics are intentionally excluded from version control to
avoid duplicating source fixtures. The evaluation does not call a model when
replaying recorded outputs.
