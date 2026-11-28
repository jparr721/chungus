# Implementation checkpoint

## Pi plugin

Chungus ships through Pi's package manifest. The extension runs the GVS5H v2 reference and its one-call baseline, plus a repository adaptation and a one-loop Pi control. Live calls use the active model and Pi's own provider registry. The standalone CLI, provider-specific transport, and paired pilot runner were removed.

The reference is pinned to upstream GVS5H commit `40ec3d29a809e0c0a64a4f360fae3085d8f2464f`. Offline replay checks 21 upstream trajectories. The Pi integration exercises the reference repair replay, native agent tools, repository isolation, cancellation, and revision-bound verification. A verified checkpoint can be published when the shared tool budget stops a later role. The publication guard requires the exact current change and a matching passing check receipt.

Verification passed for TypeScript, the package build, 58 tests including two live OCI tests, 21 regenerated upstream Python trajectories, and eight historical Python wire traces. Installed Pi `1.7.0` passed the upstream repair replay, a repository patch run, and a tool-free single-solve case with a localhost provider. The repository smoke checked the six-call role sequence, the patch hash and applicability, and an unchanged source checkout and parent Pi session.

## Historical local pilot

The DeepSeek pilot was stopped after three completed pairs when the project switched to plugin-only. Standard delivered three accepted patches. GVS5H delivered two and stopped at the shared tool ceiling once. Its last saved patch in that slot passed all 17 public and three private checks in a separate diagnostic. One slot was interrupted and five were not started. Original receipts remain in the local `runs/` directory. The parity fixtures and plugin checks are the implementation acceptance tests.

[Install and validate the plugin](../README.md) · [Reference parity](parity.md)
