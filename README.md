# Chungus

Chungus is an extension for Pi, a program that lets an AI read and edit code. It runs the GVS5H paper's loop on a repository: a planner, an ideation role and a manager direct worker sessions, which edit the code, run the project's tests and report back.

## Results

We gave standalone Pi and Chungus the same 24 bugs from SWE-rebench's July 2026 release. Both used the same model (`openai/gpt-6-luna`, medium thinking) and made one attempt per bug. Each bug's own tests graded the result.

| Setup | Bugs fixed (of 24) | AI cost, 24 bugs | Time per bug |
|---|---:|---:|---:|
| Standalone Pi | 10 | $0.33 | 5.3 min |
| Chungus (`chungus-gorilla`) | 11 | $0.90 | 8.5 min |

- **One attempt per bug cannot separate 11 from 10.** A single attempt varies from run to run; telling the two apart needs several attempts per bug.
- **They fix different bugs.** Chungus fixed four that Pi missed and missed three that Pi fixed.
- **One Chungus miss came from the benchmark, not the model.** In both setups, the agent's shell commands used the Node.js the benchmark installs to run the agent, not the project's own. In `mikro-orm-7799` that led Chungus to rebuild a native module for the wrong Node version, which broke the grader's tests. Pi ran under the same condition. The benchmark has been fixed since.

[Bug-by-bug results](docs/results.md)

## Load the plugin

Run these commands from a checkout with Pi `1.7.0`, Node `>=22.19.0`, and Bun `1.3.14`.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run build
pi -e "$PWD/dist/extensions/index.js"
```

[Usage guide](docs/usage.md) · Run Chungus on your own repository, configure it, or run, resume and review a benchmark.

## Modes

`/chungus TASK` works on the Git repository Pi is open in, in one of four modes (`--mode`):

- **`chungus-gorilla`** (the default) runs the GVS5H paper's loop in Chungus's own wording: a planner, an ideation role and a manager direct worker sessions, and a finalizer runs unless the manager declares the work done.
- **`pi-standard`** runs one session.
- **`pi-single-budgeted`** runs one role, with fresh sessions to repair failing checks or to review its first candidate once.
- **`pi-task-driven`** has a planner split the work into dependent tasks, a worker session for each, a manager for blocked tasks and a finalizer for failing checks.

Its prompts, temperatures and limits are in [`src/gorilla/protocol.json`](src/gorilla/protocol.json).
