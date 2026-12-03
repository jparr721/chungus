# Results

Standalone Pi and Chungus on the same 24 bugs from SWE-rebench's July 2026 release, listed in [`benchmark/swe-rebench-control-cohort.json`](../benchmark/swe-rebench-control-cohort.json).

- **Model:** `openai/gpt-6-luna` at medium thinking for both, one attempt per bug, 12 bugs at a time, no time limit per bug.
- **Grading:** Harbor runs each bug's own tests. A bug counts as fixed when every test the fix must make pass passes and every test that passed before still passes.
- **Standalone Pi:** Harbor's Pi agent, Pi 1.7.0, run on November 30, 2026.
- **Chungus:** `chungus-gorilla` with no settings file, built from commit `87d2d2f`, run on December 3, 2026. Since that run, `repo_read` reads by line, as Pi's own `read` does (commit `c398cf4`).

| Setup | Bugs fixed (of 24) | AI cost, 24 bugs | Time per bug (mean) |
|---|---:|---:|---:|
| Standalone Pi | 10 | $0.33 | 5.3 min |
| Chungus | 11 | $0.90 | 8.5 min |

Both fixed 7 bugs. Pi alone fixed 3, Chungus alone 4.

| Bug | Standalone Pi | Chungus |
|---|---|---|
| `ArcadeData__arcadedb-4411` | fixed | fixed |
| `astral-sh__ruff-25414` | fixed | – |
| `cloudflare__vinext-1371` | – | – |
| `fallow-rs__fallow-762` | – | – |
| `fallow-rs__fallow-821` | fixed | – |
| `fallow-rs__fallow-824` | – | – |
| `fallow-rs__fallow-913` | fixed | – |
| `gleam-lang__gleam-5797` | fixed | fixed |
| `ivov__lisette-491` | – | – |
| `ivov__lisette-627` | – | – |
| `ivov__lisette-657` | – | – |
| `ludo-technologies__pyscn-500` | fixed | fixed |
| `marimo-team__marimo-9626` | fixed | fixed |
| `marimo-team__marimo-9754` | – | – |
| `marimo-team__marimo-9766` | – | – |
| `microsoft__typescript-go-4062` | – | fixed |
| `mikro-orm__mikro-orm-7799` | – | – |
| `mui__base-ui-4903` | – | fixed |
| `openrewrite__rewrite-7784` | – | fixed |
| `oxc-project__oxc-22623` | fixed | fixed |
| `ubugeeei-prod__vize-1265` | fixed | fixed |
| `ubugeeei-prod__vize-1281` | – | – |
| `ubugeeei-prod__vize-769` | – | fixed |
| `vuejs__core-14877` | fixed | fixed |

## Why Chungus missed

Of Chungus's 13 misses, 12 are the model's: the code built and the bug's tests ran, but the fix was wrong or incomplete. In `fallow-rs__fallow-821`, for example, 7 of 8 tests passed; the fix did not treat the `@vercel/config` package alone as a sign of a Vercel project.

The other, `mikro-orm__mikro-orm-7799`, came from the benchmark. The agent's shell commands used the Node.js the benchmark installs to run the agent (v22), not the project's Node 24. The worker's tests failed before it changed anything, so it rebuilt the `better-sqlite3` native module for Node 22. The grader runs Node 24, so every test failed, including 25 that pass on the untouched code. Harbor's Pi agent starts Pi the same way, so Pi ran under the same condition. The benchmark has since been fixed: Pi and Chungus still run on the Node.js it installs, but their shell commands get the image's own `PATH`, so they use the project's Node.

## Run it again

Start Pi with the plugin and run `/chungus benchmark full`. It runs `chungus-gorilla` on these 24 bugs by default; add `{"id": "pi", "agent": "pi"}` to `setups` in the settings file to run standalone Pi in the same run. The [usage guide](usage.md#benchmarks) covers settings, keys and resuming.
