# Key-free orchestration and decision-model pilot

**Scope:** exploratory, provider-free experiment after the PR's implementation/CI verification. Ten fresh Codex agent invocations used `gpt-6-luna` (nine) and `gpt-6.1-terra` (one); no provider credentials, external APIs, or token billing data. These are actual models' returned answers, not simulated language-model predictions. The scheduler experiment below is separately labeled scripted. This is not a DeepSeek or repository benchmark.

## 1. Matched reasoning conditions (RQ1.1–1.4)

Twelve hand-authored JS function bodies test stateful array iteration, sort/aliasing, closures, dependency scheduling, interval merging, retry queues, maps, microtasks, DFS, LRU, and partitioning. These are short exact-output coding reasoning tasks, not repository patches. Cases were fixed before the model runs; solvers saw only task text and their designated handoffs. The grader computes exact answers from the author-written fixture bodies; **no model-generated code is executed**. A response only passes if its complete JSON-compatible value matches independent ground truth.

One fresh Luna batch per stage, all twelve tasks in fixed order; the one-shot batch was shared with the review arm. The planner read the same task text, wrote per-task guidance (not final answers), and an independent worker used that guidance. The reviewer saw only the same task and previous one-shot answer; no labels, tests or feedback. This isolates a small role decomposition/handoff experiment. It does not reproduce the full GVS5H pipeline.

| Condition | Correct | Logical calls per 12 independent cases | Actual batch calls | Visible prompt-file chars | Visible output-file chars |
|---|---:|---:|---:|---:|---:|
| One-shot | 5/12 | 12 | 1 | 5,882 | 1,059 |
| Same-role review | 7/12 | 24 | 2 | 15,400 | 2,134 |
| Planner → worker | 8/12 | 24 | 2 | 14,810 | 3,752 |

Review corrected two one-shot failures with no regressions. Planner→worker corrected four and regressed one. The two-call arms disagree on seven tasks (four unique planner wins, three unique review wins), with only a one-task net advantage. Their combined visible file-character budgets differ (17,534 vs 18,562); the logical dispatch budget is equal but actual inference/hidden-reasoning budgets are not known. All three answers missed the longest partition trace.

**Interpretation:** additional inference helped in this run, with a small signal for a role-specific handoff relative to reviewing at the same invocation count. It is not enough to establish role decomposition superiority, fixed-token gains, or DeepSeek/repository transfer. Larger paired tasks and multiple repetitions with matched measured input/output/reasoning tokens and public verification are required. Do not replace a simple repair/review baseline based on these results alone.

## 2. Routing and continuation (RQ3.1–3.3)

Two additional independent Luna batches predicted marginal benefit on all tasks. Entry received only the task and estimated whether planner→worker would succeed **when one-shot failed**. Continuation received task and prior answer and estimated whether independent review would correct it. The gate threshold was 0.5, set before gate outputs; the simple control escalates when the function body is at least 430 characters. Gate predictions were scored against actual paired model outcomes, not expected task answers provided to the gate. The table replays which observed arm would be selected; it does **not** represent separately dispatched adaptive model runs.

| Gate policy | Correct | Role calls | Gate calls | Total logical calls | Escalated cases | Correctly identified improvement / possible |
|---|---:|---:|---:|---:|---:|---:|
| Entry: always one-shot | 5/12 | 12 | 0 | 12 | 0 | 0/4 |
| Entry: always planner→worker | 8/12 | 24 | 0 | 24 | 12 | 4/4 |
| Entry: static length heuristic | 5/12 | 14 | 0 | 14 | 2 | 0/4 |
| Entry: Luna decision | 6/12 | 20 | 12 | 32 | 8 | 2/4 |
| Entry: hindsight oracle (upper bound only) | 9/12 | 16 | 0 | 16 | 4 | 4/4 |
| Continue: never review | 5/12 | 12 | 0 | 12 | 0 | 0/2 |
| Continue: always review | 7/12 | 24 | 0 | 24 | 12 | 2/2 |
| Continue: static length heuristic | 6/12 | 14 | 0 | 14 | 2 | 1/2 |
| Continue: Luna decision | 7/12 | 18 | 12 | 30 | 6 | 2/2 |
| Continue: hindsight oracle (upper bound only) | 7/12 | 14 | 0 | 14 | 2 | 2/2 |

Entry identified only two of four improvements (six false positives including a regression); it lost two successes compared with always orchestrating. Continuation identified both actual improvements and avoided six of twelve review invocations without reducing success in this small suite. This is a useful potential control point, but not a demonstrated total cost reduction: decision inference must be sufficiently cheap.

For comparable replay payloads, compact per-item JSON lengths count the retained role input/output plus decision input/output. Entry decision consumed 20,202 visible characters versus 17,950 for always orchestrating (+13%); continuation decision consumed 16,926 versus 13,891 for always reviewing (+22%). Continuation reduced **role-only** characters from 13,891 to 10,217 (−26%), but its own overhead reversed the saving. Invocation-count break-even assumes each skipped role call has equal average cost: an entry gate must cost less than 4/12 of an avoided role call (and still loses quality); continuation gate must cost less than 6/12. These are break-even models, not measured billing. Native small classifiers or deterministic checks followed by a classifier only when ambiguous merit testing. The production early-stop policy has additional public-valid guards; this pilot's prior-answer-only continuation is a proxy, not that exact policy.

## 3. Management and model-guided deterministic action logic (RQ3.4, RQ3.6)

Twenty additional fixed states: twelve with fully specified numeric priority, eight with a concrete semantic engineering goal. Hard legality is independently defined: budget remaining, permitted task, not done, satisfied dependencies. A numeric policy is exact for the first twelve; the semantic fixtures include a single predeclared goal-directed best action (labels held back from model inputs). Independent Luna and Terra direct managers received identical instructions and returned a final task ID or `STOP`. A third Luna batch ranked all actions (0–1); code filtered legality and picked the highest score. All models saw the same 8,893-character input file.

| Condition | Legal (of 20) | Optimal numeric (of 12) | Optimal semantic (of 8) | Output-file chars | Actual batches |
|---|---:|---:|---:|---:|---:|
| Numeric priority + hard rules, no model | 20 | 12 | 1 | 0 | 0 |
| Luna direct | 20 | 12 | 8 | 295 | 1 |
| Terra direct | 20 | 12 | 8 | 295 | 1 |
| Luna ranks + deterministic legality | 20 | 12 | 8 | 861 | 1 |

Each model batch represents 20 per-state logical calls. All model conditions tie on this deliberately small, clear dataset. Numeric rules are sufficient in the fully specified cases; semantic model guidance helped when numeric priority was intentionally insufficient. Luna can match Terra's task-selection quality on these fixtures; there is no evidence here about relative actual inference prices. Rank+code does not improve observed quality over direct Luna and sends more structured output. Its advantage is an enforceable invariant, not a measured accuracy gain: authorization, dependencies, budget and stop constraints cannot be overridden by a model rank. Keep that code-owned; invoke a model for genuinely semantic ambiguity, not known arithmetic priorities.

## 4. Actual implementation structural measurements (RQ3.2, RQ3.6)

`orchestration-pilot.mjs` invokes the actual `runTaskDriven` implementation from `src/pi/task-driven.ts` with authored scripted role responses and check outcomes. This is not a language-model quality experiment. For each fixture, the comparator is an explicitly illustrative fixed schedule of planner, brainstormer, manager per observed worker, worker, plus one terminal manager/finalizer (`3 + 2 × workers`); it preserves the observed worker count, not the exact GVS implementation or equal quality proof.

| Scenario | Actual task-driven calls | Illustrative fixed calls | Skipped | Termination |
|---|---:|---:|---:|---|
| Three ordered tasks, pass | 4 | 9 | 5 | tasks_done |
| One blocker, manager retry succeeds | 6 | 11 | 5 | tasks_done |
| Last worker check fails, finalizer repairs | 5 | 9 | 4 | tasks_done |
| Two-round ceiling | 3 | 7 | 4 | round_limit |

The actual scheduler called the manager only on the blocker, the finalizer only on failed final checks, and never exceeded the prescribed round ceiling. In a separate actual `runTaskDriven` guard test, tasks `a` and `c` were ready, `b` depended on `a`. A scripted ranker returned scores `b=100, c=10, a=1` (even the unavailable ID). The scheduler offered only `[a,c]`; execution order was `c,a,b`. That is a structural eligibility guarantee irrespective of model quality. The comparator counts should not be described as measured GVS speedups.

## 5. Dynamic reasoning effort feasibility (RQ3.5)

One additional blind Luna batch ranked low/medium/high per task and per role (planner, worker, reviewer; 36 logical role decisions). Applying the production-style unique winner ≥0.5 with medium fallback yielded:

| Role | Low | Medium | High |
|---|---:|---:|---:|
| Planner | 1 | 2 | 9 |
| Worker | 0 | 2 | 10 |
| Reviewer | 0 | 2 | 10 |

The one-shot worker succeeded on 1/2 medium-ranked tasks and 4/10 high-ranked tasks. This is a small classification-only observation, not an intervention. The decision is conservative; mostly choosing high likely limits savings, and the small sample does not establish appropriate calibration. The actual plugin already supports configured model-supported effort levels, threshold/fallback and role-level dispatch (`src/pi/repository.ts`, `src/run-raw.ts`); configuration and ranker tests cover these interfaces. No model reasoning-effort setting was changed in this key-free study. Actual effort/quality/cost tradeoffs remain unmeasured.

## 6. Research status

| Question | Key-free evidence | Status |
|---|---|---|
| RQ1.1: orchestration improves DeepSeek | Luna 5→8 exact answers | Proxy signal only; DeepSeek open |
| RQ1.2: repository engineering vs Pi | No actual repository model trial | Open (requires provider or integrated model runner) |
| RQ1.3: equivalent inference budgets | Same 2 calls: 7 vs 8, different visible chars | Partial; true token-budget comparison open |
| RQ1.4: orchestration modifications | Planner handoff, review, conditional scheduler | Partial; direct GVS and repo ablation open |
| RQ3.1: entry routing | 6 vs 8, expensive and missed improvements | Negative in this pilot |
| RQ3.2: unnecessary calls | Conditional roles; gate removed 6 review calls | Supported structurally, cost conditional |
| RQ3.3: marginal reasoning value | Blind gate preserved 7/12, captured 2/2 improvements | Promising proxy, needs calibration/cost trial |
| RQ3.4: cheaper management | Luna/Terra tie 20/20, semantic gains vs numeric rules | Quality parity proxy; price unmeasured |
| RQ3.5: dynamic effort | Adaptive ranking works, heavily high-biased | Feasibility only, cost/quality open |
| RQ3.6: model-guided deterministic logic | Same observed accuracy, hard eligibility invariant | Structural benefit; performance superiority not established |

## Reproduction and limitations

From the project root (Node with TypeScript stripping, e.g. v26):

```sh
node research/orchestration-pilot.mjs prepare
# Model stages create one-shot/plan, independently.
node research/orchestration-pilot.mjs handoffs
# Model stages create worker/review and independent decisions.
node research/orchestration-pilot.mjs score
```

The committed `orchestration-*.json` files retain actual prompt task payloads/handoffs and raw model outputs. `orchestration-fixtures.mjs` defines the independent labels and trusted task bodies; `orchestration-results.json` contains per-task correctness, routing coverage/false positives/negatives, management actions, effort choices, actual scheduler traces, and visible character counts. `prepare` and `handoffs` reconstruct inputs; `score` reproduces the existing grading without rerunning models or requiring any credentials. Keep expected labels and result files unavailable to future solver agents. Stage instructions:

- One-shot Luna: predict exact JSON-compatible return values manually; output task ID → answer. Planner Luna: concise tailored guidance/invariants/pitfalls (maximum 350 chars per task), no final returned value; output ID → text. Review Luna: manually recompute/check prior answer, retain or correct; output ID → answer. Worker Luna: solve using supplied guidance, assess it critically; output ID → answer.
- Entry Luna: estimate probability independent planner→worker produces correct answer when one-shot would fail. Continuation Luna: estimate probability prior answer is wrong and independent review would correct it. Both return ID → probability 0–1, no answers; no task execution or access to other files.
- Direct managers Luna/Terra: task tuple `[id, numericPriority, dependencyIDs, permitted, optionalDescription]`; enforce legality; numeric states maximize priority, ties by ASCII ID; semantic states most directly advance goal, then numeric/ID ties; `STOP` only when no legal option. Rank Luna: return all task IDs and 0–1 utility ranking, let code enforce legality, choose by rank then numeric/ID. Effort Luna: per planner/worker/reviewer score low/medium/high utility 0–1 considering complexity and marginal gains versus reasoning cost.

This was one batch per stage, fresh agent context per stage, and only one sampled response per case/condition. Within a batch, other tasks are visible, so the logical cases are not 12 independently dispatched API calls. Raw outcomes are not independent repeated trials; no confidence interval or significance claim. Character counts include visible JSON-file formatting for fixed arms and compact per-item JSON for policy replays; they omit agent system/tool prompts, hidden reasoning, cached tokens and transport overhead. No actual API latency, token billing, or monetary costs were measured. The synthetic tasks and hand-authored semantic labels are narrower/easier than real repository work. The next experiment should freeze a bigger corpus of held-out repository tasks, repeat matched-seed conditions, meter input/output/reasoning/cached usage, include actual decision-model overhead, and compare against standard Pi plus same-model budgeted review and full GVS5H.
