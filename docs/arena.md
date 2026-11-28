# Chungus arena decision

[Architecture](architecture.md) · [Implementation specification](../SPEC.md)

Three candidates received the same brief and wrote independently. Each proposed a reference engine and a repository engine behind one run service. The proposals differed in their transition interfaces, persistence, and the evidence required for release. The configured Claude and Gemini presets were unavailable in the Codex subagent runtime. Three Codex models produced the candidates. A fresh Codex agent independently evaluated them. The panel had one vendor and all seats returned a proposal.

| Criterion, each out of 4 | A | B | C |
| --- | ---: | ---: | ---: |
| Reference fidelity | 3 | 4 | 4 |
| State ownership and recovery | 4 | 4 | 3 |
| Pi integration and isolation | 3 | 3 | 3 |
| Experiment reproducibility | 4 | 4 | 4 |
| Implementation shape and scope | 3 | 4 | 3 |
| **Total** | **17** | **19** | **17** |

The independent reviewer also selected **B** and scored the candidates 17, 19 and 16. The reviewer gave C one fewer point for experiment reproducibility. B won on the source-to-fixture map, release-tag SDK evidence, and a transaction that owns dispatch state, reservations and checkpoint advancement.

- **B contributed** the separate mode decision tables, accepted-write ordinal versus content digest, grader lineage, and a transactional run store.
- **A contributed** the nonblocking run handle and explicit mode selection in both entrypoints. Its recovery table also distinguishes a durable receipt from interrupted repository changes and accounts for retention limits on cutoff payloads.
- **C contributed** the nonzero-exit/matching-stdout oracle fixture and the Pi lifecycle through settled prompt, cancellation and disposal. Its source audit pins the cutoff input to the selected reply.

The universal role-engine option would concentrate reference and repository policy in each transition. The Pi-owned controller option would make Pi's resource and session behavior part of raw reference parity. The chosen design keeps mode decisions independently testable and shares the effect runner, storage, budget admission and artifact contracts.

The review surfaced a release-order conflict. SPEC §7.1 requires mocked interactive and headless Pi tests before any live runs. The stage 4 provider work therefore uses registry metadata and mock wire fixtures. The first authorized live smoke follows the stage 5 Pi gate. The synthesis also names the fenced dispatch, receipt and commit operations, separates billing reconciliation from recovery of a lost reply, and defines the settled-session boundary for standard Pi checks.

Verification for this design used the source pins, two scripted upstream Python probes, Pi's offline model-state query, and a review against SPEC §§0–11. Candidate execution, TypeScript parity, sandbox tests, and production inference are future release gates.
