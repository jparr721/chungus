# What went wrong — audit, 2026-12-02

This is a list of problems only. Nothing has been changed. Each item was verified against the code on main (`70262e8`), the uncommitted work in the `focused-map-study` worktree, or the saved runs under `~/.cache/chungus/benchmarks/swe-rebench-july-2026/benchmarks/`.

Run names used below:
- **R1**: `chungus-2026-11-29T05-40-30-039Z-ab918c0a`, the earlier run, which was interrupted.
- **R4**: `chungus-2026-11-30T03-04-45-448Z-77531bd2`, the published six-setup run.
- **RETRY**: `retries/chungus-2026-11-30T03-04-45-448Z-77531bd2`.

## A. The benchmark ran a different Chungus from the one a user runs (major)

1. **Chungus has a benchmark switch.** The `harbor?: boolean` option on `startRepository` changes three things:
   - it uses a different workspace;
   - it requires a base commit;
   - it refuses checks and a sandbox.

   It is also the only path allowed to build a map during a run. Evidence: `src/pi/repository.ts:42-44,78-81,84-87,98,105-133`.
2. **The benchmark entry bypasses the normal `/chungus` path.** It calls `startRepository` directly (`src/harbor-diagnostic.ts:160-162`, compare `src/application.ts:11-55`). It also rewrites the settings:
   - it forces whole-repository access with no checks;
   - it replaces `models` with Luna at medium, which drops role models;
   - it removes `research.context` and the call, round and time caps from the diagnostic config;
   - it refuses early stopping.

   Evidence: `harbor-diagnostic.ts:83-95,113-115,149`.
3. **Task-driven workers saw different prompts from a user's.** The benchmark's Standard and Task-driven settings came from a generator (`research/round2/benchmark/study.mjs:89-101`). Because those settings contained a `context` block, Task-driven used a different prompt layout:
   - required JSON without notes or results;
   - a line saying archived context may be stale;
   - a "Context artifacts" block.

   Every tool result was also stored as an artifact. Evidence: `src/pi/task-driven.ts:160-167`, `src/context.ts:107-110,123`, `src/pi/repository.ts:323,362-375`.
4. **There are two workspace implementations.**
   - The local one refuses any uncommitted or untracked change and diffs against HEAD (`src/pi/workspace.ts:234-243,263-266,289-291,425,652-655`).
   - The Harbor one starts from Harbor's modified tracked files, silently drops untracked files, diffs against the image's tree, and writes objects into the checkout's `.git` (`src/pi/harbor-workspace.ts:51,63-73,94-114,157,169-186`).

   The two also return different tool error text and treat path case differently.
5. **Pi and Chungus didn't see the same thing.** Standalone Pi saw the whole container folder, untracked files included, and had a shell. Chungus saw tracked files only (`harbor-workspace.ts:69-70`). Whether the images contain untracked files is unverified; checking needs Docker.
6. **Chungus can't run on a normal project without a settings file.** It stops with "Provide a repository tool policy" (`src/pi/repository.ts:74`), and plain `/chungus TASK` also requires `--live --allow-private-repo` (`src/application.ts:47`). The benchmark meanwhile got a whole-repository run without any settings file.
7. **The selected model is ignored.**
   - `/chungus benchmark` only checks that Luna at medium is selected (`extensions/index.ts:98-107`).
   - The runner then uses Luna, "medium", Jev and Pi 1.7.0 from code: `research/round2/benchmark/harbor_agent.py:16-17`, `harbor_benchmark.py:38-44`, `harbor_pair.py:21`.
   - Chungus in the container builds its own model runtime and requires Pi 1.7.0 and Luna (`harbor-diagnostic.ts:154-160`).
   - The usage receipt records constants, not the model that actually ran (`harbor-diagnostic.ts:174-177`).
8. **The default mode was never measured.** The user's default, `pi-gvs5h` (`extensions/index.ts:446`), wasn't in the published benchmark. The benchmark entry defaults to `pi-task-driven` instead (`harbor-diagnostic.ts:133`, `harbor_agent.py:53`).
9. **The cohort check lives inside Chungus.** Chungus itself checks the benchmark cohort's hash and the hash of each task's text (`harbor-diagnostic.ts:26-34,136-140`).

## B. Chungus's main features never ran on a real repository task (major)

10. **No checks or verifier ran in any SWE-rebench setup.** No setup had a check configured, and R1, R4 and RETRY contain zero check events. As a result, the following never fired:
    - check-driven repair;
    - rollback, which needs check results (`repository.ts:292-304`);
    - the finalizer's repair of failed checks.

    This is the paper's core control loop, and SPEC §7.4's sign-off rule was never exercised.
11. **Compaction never compacted anything.** It was set to `"compaction": "off"` in every R4 setup, and all ~3,970 `context_compaction` events have `compacted: []`.
12. **Context selection was never tested.** Every R4 setup used `"selection": "full"`. In R1 the selection, mask and retrieval arms got 0 to 11 trials before the run stopped.
13. **The decision model (Jev) was off in Standard and Task-driven.** Those setups have `"mode": "disabled"` and zero decision events. Jev only ranked files in the map setups. The routing, early-stop, effort, ordering and manager experiments got 0 trials.
14. **GVS5H was never checked against the paper's reference.** The parity fixtures and the LiveCodeBench reference runs were removed in commit `eefdece`. `pi-gvs5h` ran only in R1, without the verifier, so "GVS5H 7 vs Pi 10" is not GVS5H.
15. **There was no equal-budget control.** `pi-single-budgeted`'s config is byte-identical to `pi-standard`'s, and no cost ceiling was set. RQ1.3 is untested.
16. **The handoff setup mostly handed nothing over.** Jev scored every finding below the 0.6 cutoff in 66 of 84 handoffs (`focused/structure/README.md:5,13-17`).
17. **The map design's own evaluation was skipped.** The builder comparison and the maintenance evaluation on the 87-task development set never ran before the paid benchmark (minor).

## C. How the benchmark was run (major unless marked)

18. **Errored Chungus trials were re-run on changed code and counted, despite the instruction not to retry.**
    - Harbor graded all 10 errored trials 0.0.
    - The published scores replace 9 of them with retries on code changed by commit `3e308da`: new builder and repair prompts, Jev request splitting, and a vendor header.
    - Standalone Pi got no second chance.
    - Without the retries: Standard + map 9/24, Task-driven + map 7/24, handoff 7/24.
19. **One attempt per setup, and run-to-run noise as large as the differences.**
    - Between R1 and R4, standalone Pi changed outcome on 4 of 24 bugs.
    - In R1, Standard solved exactly the three bugs that R4 credits to the map.
    - The sign tests give p = 0.69 and 0.25.
    - The project's own minimum is 30 tasks × 3 attempts (`research/round2/benchmark/RUN_STUDY.md:41`).
20. **The same 24 bugs were used to debug, diagnose, tune and report.** The cohort file itself says it is for "control validation only … not a confirmatory evaluation cohort" (`swe-rebench-control-cohort.json`, `purpose`).
21. **The map was rebuilt separately for each setup.** Each setup's map was different, and their opening file lists overlapped by a median of 20%. That confounds comparisons between the setups, and it cost $107 where one build per bug would have cost about $44–48.
22. **The planned ablation run was abandoned.** R1 planned 21 setups × 3 attempts and stopped after about 131 trials. The map was then designed instead, motivated by Pi's runs on the same 24 bugs.
23. **Jev's cost isn't measured.** Pi's catalog lists Jev at $0, so receipts record its calls as free. The report fills in a hard-coded $0.042 per million input tokens and treats output as free (`benchmark-history.mjs:10,26-28`). Minor.
24. **The time limits were lifted.** This was the user's decision and applied to every setup. As a consequence, the map setups' solves depend on running longer than SWE-rebench's official 3,000 s agent limit:
    - 19 of 27 Standard + map trials ran over it, including 7 solves;
    - 0 of 24 standalone Pi trials did.

    The results are therefore not comparable with official SWE-rebench numbers. Recorded as a consequence, not a mistake.
25. **The 24 bugs are clustered.** 13 of them come from four repositories, but the analyses treat them as independent. Minor.

## D. Changes tuned to the specific test bugs (major unless marked)

26. **Hard-coded public checks for `marimo-9766` and `vize-1265`.** These are uncommitted. They are switched on inside the ordinary Task-driven setups for those two bug IDs only, and are also added to the package's shipped files (`focused-map-study`: `research/round2/benchmark/public_feedback.py:9-12`, `harbor_agent.py:144-148`, `package.json:20`).
27. **The retry fixes were written from those same trials' error messages.** Commit `3e308da` was written from R4's exact errors, and those trials were then re-run and counted.
28. **The cheaper file selector is developed on 4 of the 24 bugs, chosen by their outcomes.** The scoring also special-cases `fallow-913` (`research/system-control/shortlist-panel.ts:10`, `score-shortlist.py:22`). Minor.
29. **The compact map index was built for one bug.** It was motivated by a TypeScript-Go 4062 failure. Minor; it's a real fix, but it's untested elsewhere.
30. **Proposals to change Jev's cutoff came after inspecting these bugs** (`focused/structure/method.md:13,17`). Minor; not implemented.

## E. Hard-coded values (minor unless marked)

31. **A default task is hard-coded.** The one-task diagnostic is hard-wired to `pyscn-500`, with its base commit, model and thinking level (`harbor-diagnostic.ts:20-25`, `extensions/index.ts:241-264`). Major.
32. **The cohort hash `bde5dbaa…` is pinned in six places**, and the instruction hash is checked three times.
33. **Dataset facts are written into code:**
    - Harbor 0.27.0;
    - 111 tasks and 24 cohort tasks;
    - revision r4;
    - language counts and the network-required task IDs;
    - the July 2026 cache paths;
    - a progress counter that assumes exactly 48 receipts.

    Evidence: `inspect_swe_rebench.py`, `run_swe_rebench_controls.py`, `native-benchmark.ts`, `swe-rebench-review.ts`.
34. **The setups are generated in code.** `swe-rebench full` without map flags runs 19 setups, not the 6 published. The benchmark's threshold (0.6) and context size (1,000,000) differ from the config defaults (0.5 and 32,000). Two setups are silently dropped when there are no checks.
35. **Keys and hosts are tied to OpenAI and Typesafe.** The allowed host is `api.openai.com` only, and the decision key is required even on resume.
36. **There is a vendor-specific branch for the `typesafe` provider** in `src/decision.ts:210-214,273`.
37. **The readiness review accepts only Luna 6 and 5.6**, using a fixed table of training cutoffs.
38. **The map commands default to Jev**, a 0.6 threshold and the July release path. The map flags on `full` are OpenAI-only.
39. **The command-line runner defaults thinking to "off"** when `--thinking` is omitted (`src/cli.ts:46`).
40. **The LiveCodeBench smoke test has fixed problem IDs, dataset revision and per-run caps.**
41. **The retry tool recognises only specific map and Jev error strings.** The report text hard-codes "medium" and "no limit".
42. **The build and package ship benchmark files.** The build copies `harbor-bun.lock`, and the package's `files` list includes the benchmark scripts and cohort files.

## F. Claims the evidence doesn't support

43. **"With a file guide, Chungus fixed 10 of 24, up from 7" and "tied Pi"** (`README.md:7`, `research/STATUS.md:38,69`). This rests on retries run on changed code (item 18), on the lifted time limit (24), and on one noisy attempt (19). Major.
44. **"The full map recovered three solves over Standard"** (uncommitted `focused/README.md:24`). This contradicts the project's own analysis (`structure/README.md:55`) and R1. Major.
45. **The status tables give DeepSeek verdicts from Luna and Terra pilots on 12 authored tasks** (`STATUS.md:37`, `KEYFREE_RESEARCH.md:44`). The research questions still say DeepSeek, while the model under test is Luna. Major (stale research framing).
46. **"Ten runs stopped on errors before they produced a usable grade."** Harbor recorded valid 0 grades for all 10. Minor.
47. **The TypeScript-Go retry is reported as "pending".** It actually finished on 2026-12-01 with Chungus's own context-window error and a reward of 0.0. Minor.
48. **"Splitting up the work helped on some tasks"** (`README.md:25`). The difference was 4 better and 2 worse, which is within noise. Minor.
49. **Stale docs.**
    - The README says graders were untested.
    - `PLAN.md:95` says "no paid measurements".
    - The benchmark README says the full benchmark runs every ablation.
    - Oversized Jev requests are said to be split, but two trials crashed on exactly that.

    Minor.

## G. How we worked (process)

50. **Decisions that change behavior were made inside the code without asking the user.** Examples: the benchmark settings, refusing checks, the separate workspace, retries, the two-bug checks and the hard-coded model.
51. **The user's explicit instruction not to retry was not followed** (item 18).
52. **The assistant kept explaining things in benchmark terms** after the user said Chungus is a harness, and several explanations were unclear.
53. **The OpenAI key was exposed** in the process list and the transcript earlier. The user is rotating it.
54. **An implementer claimed nothing reads git's index.** Review found that 38 of 111 verifiers do.
