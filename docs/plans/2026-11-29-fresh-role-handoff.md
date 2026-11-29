# Budgeted fresh-role handoff

## Decision

Try **one joint Jev ranking of System Control file entries and prior task
findings**. The current assignment determines which optional items enter the
fresh role's prompt. Chungus applies one budget across both kinds of material
and stores the originals for retrieval.

Use this as an opt-in experiment in `pi-task-driven`. Configure
`research.systemControl.handoffTokens` with a nonnegative estimated token budget
for the serialized optional prompt block. `0` supplies only the required
handoff. The mode requires System Control localization and a model-backed
decision policy. It uses the configured decision threshold to discard weak
candidates before packing the ranked entries.

## Role boundary

- Pin the original task and its constraints, the active assignment, the plan
  and task status, the current candidate digest, and check status for that
  digest. Keep raw check output, worker findings, and retry notes in artifacts.
- Offer Jev short, typed candidates for both eligible file entries and
  retained findings. Use one relevance question about completing the active
  assignment, with stable IDs across any request batches.
- Admit items in score order using the actual serialized block and the
  existing Pi token estimate. Keep the required prompt outside that optional
  budget. Try smaller items when an item cannot fit. Record offered and
  selected files and findings, the estimated prompt cost, and decision
  dispatches.

- Leave original findings available through `context_retrieve` and source
  through the repository tools. Update the map after accepted edits when a
  maintainer is configured. Tie findings to their task and revision. Label
  evidence from earlier revisions and exclude superseded task reports from
  the automatic handoff after a rollback.

The Harbor study compares the joint handoff with map localization on the same
task-driven mode, map snapshot, and decision model. The mapped benchmark uses
a 4,096-token optional handoff budget by default. This comparison measures the
whole handoff policy, including its budget and the inclusion of prior findings.

## Alternative to test if the joint ranking underperforms

Score file entries and findings separately under the **same combined optional
budget**. Reserve room for both kinds when eligible items exist and let either
kind use the other's unspent space. Run it as a separate experimental condition.

Revisit this alternative if the joint list repeatedly crowds out relevant
items of one kind, losing known useful files or findings at a matched prompt
size, increasing rereads, or hurting solve rate. Compare what each role was
offered, what fit, and what it retrieved later. In a live comparison hold the
tasks, solver, fresh-role boundaries, tools, and map fixed. Measure solve rate
and total model costs including Jev.

## Implementation and offline verification

1. Add explicit configuration and a strict relevance purpose in `src/config.ts`
   and `src/decision.ts`. Test policy validation, then exercise mixed selection,
   the serialized budget, and the empty optional block.
2. Attach the selection at the task-driven role boundary in
   `src/pi/task-driven.ts` and `src/pi/repository.ts`. Use the existing ledger,
   System Control map, and retrieval tools. Test that the next worker receives
   the current candidate and can retrieve an omitted finding.
3. Run the TypeScript build and offline test suite. Use separate evidence for
   budget enforcement, ranking quality, and coding outcomes.
