# Context replication (round 2)

**Scope:** 100 new synthetic repository-reading cases, 25 distinct operation
families with four independent numeric/string instances per family. The
required evidence lies in current handoffs, older tool observations, archived
records or split across them. Rejected historical values and plausible
unrelated code/logs are included. These are request-level snapshots, not
traces captured from live Pi; they do not establish performance over a
multi-turn agent conversation. See [PROTOCOL.md](PROTOCOL.md).

## Reproduce

From the repository root, with the project's Node version:

```sh
node --experimental-strip-types research/round2/context/run.ts prepare
# Optional: reproduce the derived repeat-3 rank file from its two raw halves.
node --experimental-strip-types research/round2/context/run.ts merge-rank3
node --experimental-strip-types research/round2/context/run.ts project 1
node --experimental-strip-types research/round2/context/run.ts project 2
node --experimental-strip-types research/round2/context/run.ts project 3
node --experimental-strip-types research/round2/context/run.ts score
```

The deterministic author-written fixtures and grader are in
`fixtures.ts` and `run.ts`. Regenerated answer-free inputs in `generated/`
are ignored by Git; exact original model outputs are in `raw/`.
Each answer file is one fresh model batch, not 100 independent API calls.
Each rank or summary file is another batch. Cost proxies count visible
payload characters, including auxiliary jobs and outputs; they are not
tokens, hidden reasoning consumption, latency or dollar costs.

## Results

The generated `results.json` reports all completed model arms and repeats,
per-mode accuracy, visible character counts, paired differences and descriptive
family-cluster bootstrap intervals. No incomplete or missing arm should be
treated as a replication. The research lead will finalize the analysis after
the model batches complete.

### Primary combined-context comparison, completed

All 100 cases were solved by three independent Terra batches per arm. The
decision arm also used three independent Luna rank outcomes per case (the
third rank repeat required two disjoint fresh batches after an incomplete
attempt; see protocol).

| Arm | Correct r1 | Correct r2 | Correct r3 | Pooled correct / 300 | Mean worker input chars | Mean auxiliary input chars | Mean total input chars | Mean total output chars |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Full + retrieval | 100 | 100 | 100 | 300 | 306,319 | 0 | 306,319 | 1,625 |
| Decision selection + decision retention + retrieval | 99 | 100 | 91 | 290 | 125,679 | 271,886 | 397,565 | 5,926 |

The worker sees **59.0% less input**; total visible input rises **29.8%**
after including rank payload. The paired mean accuracy difference is
−3.33 percentage points. Descriptive 95% family-cluster bootstrap interval:
[−5.33, −1.67] points; this resamples 25 task families conditional on only
three observed repeat batches, not the model-session distribution. The
per-repeat difference (−1, 0, −9 points) is especially important: one
pilot was not sufficient to detect the variability.

R1 failure `F22-4`: rank retained active format settings but dropped the
source implementation needed to evaluate the document-title function.
R3 omitted seven semantic-alias current settings plus two split facts.
The 99/100, 100/100, 91/100 literal evidence retentions match actual solver
accuracy, providing a concrete failure mechanism rather than a model-only
correlation. Exact active-context reduction is robust here, but no-loss
accuracy is not. At equal character prices, neither total input nor output
is lower. Approximate rank input-only rate break-even is 66.4% of the
worker rate; counting auxiliary output and actual hidden reasoning may lower
it. No billed cost claim is made.
