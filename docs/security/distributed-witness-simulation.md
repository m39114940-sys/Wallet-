# Isolated distributed witness simulation

## Status

Test-only simulation. No production code, signer, consensus, validator registry, keys, Genesis, Testnet/Mainnet, or economic parameters are changed. The test quorum values are fixtures used to exercise fail-closed behavior; they are **not** a selected SmartNode quorum or fault model.

## What this harness models

`tools/anti-rollback-witness/distributed-simulation.mjs` creates separate in-memory witness models, one per simulated host. It evaluates whether a caller-supplied test quorum can be met from an explicitly reachable subset. It has no sockets, no real hosts, no signatures, no durable remote service, and no signer callback.

The tests cover:
- identical reservation across independent witness stores;
- asymmetric reachability/partition below a fixture quorum;
- conflicting reservation and retained conflict evidence;
- stale policy generation;
- witness unavailability without threshold downgrade;
- idempotent duplicate delivery;
- coordinated local snapshot restoration.

## Important negative result: local rollback is not detected

The snapshot-restoration test intentionally demonstrates a limitation: restoring a previously valid local witness snapshot also restores its old sequence and reservations. The in-memory model cannot know that a newer state once existed elsewhere, so it accepts a conflicting reservation after rollback.

This is not a test failure and must not be presented as rollback protection. It is evidence that a future design needs an independent monotonic freshness anchor or independently replicated witness state with a reviewed fault model. The harness does not implement either.

## Interpretation limits

- A simulated host is an independent object, not an independently administered machine.
- Quorum is a test input only; no production threshold is selected.
- Reservation results are not signed statements.
- No consensus checkpoint/finality is checked.
- No concurrency or multi-process filesystem guarantee is tested here.
- No production readiness state or signing permission is created.
- No ledger/economic state is imported or modified.

## Acceptance boundary

The harness is useful only as a deterministic model-level regression suite. Before any runtime integration, SmartNode still needs an approved threat/fault model, witness membership and lifecycle, authenticated canonical messages, independent freshness/anti-rollback, durable non-equivocation, a proven local concurrency boundary, multi-host adversarial testing, and explicit operator approval. All witness success/failure paths must remain economically inert.
