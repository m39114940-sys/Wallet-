# Proposal-intent lifecycle reference model

**Status: test-only in-memory reference model. Not a durable journal, signer, witness, quorum, or production consensus control.**

This model gives executable shape to the lifecycle in
`docs/security/durable-proposal-intent-contract.md`.

## What it models

- Proposal slot identity: chain ID, validator ID, key epoch, height, round, and operation.
- Exact request binding across canonical-message digest, block hash, polka round,
  polka-certificate digest, protocol version, cryptographic suite, and request ID.
- First reservation and exact duplicate handling.
- Conflicting payload detection and quarantine of the affected slot.
- Explicit lifecycle: `RESERVED` -> `SIGNING` -> `UNKNOWN_OUTCOME` ->
  `SIGNED` -> `PUBLISHED`.
- Reconciliation of an exact unresolved request after a test snapshot/restore.
- Fail-closed behavior for malformed requests, malformed snapshots, and attempts
  to sign or publish from an invalid state.

The snapshot/restore helper is only a test fixture that copies JavaScript data
between model instances. It does not perform filesystem writes, fsync, atomic
rename, process locking, crash recovery, or backup/restore validation.

## What it does not prove

- No actual persistence or crash durability. A process can lose all state.
- No canonical serialization or cryptographic derivation of the request ID or
  digests. Tests supply digest-shaped values; the model compares them but does
  not hash canonical proposal bytes.
- No real block/polka validation, validator-set authorization, or consensus
  integration.
- No private-key operation, signer idempotency, HSM/remote signer, signature
  verification, gossip, or durable outbox.
- No external witness, quorum, freshness proof, anti-rollback guarantee, or
  multi-process/multi-host atomicity.
- No proof that production code invokes a signer only after durable reservation.

In particular, the model's synchronous in-process map is not evidence of
cross-process serialization. The model's snapshot restore is not evidence that
an older disk snapshot cannot erase a reservation.

## Required next gates

1. Specify canonical proposal bytes, versioned encoding, digest computation,
   and deterministic request-ID derivation.
2. Implement a durable journal with atomic slot reservation, crash-consistent
   updates, corruption detection, process locking, and monotonic recovery.
3. Instrument the real signer boundary and prove no key operation can occur
   before the journal commit and required external freshness gate.
4. Add fault-injection tests at every journal/signer/gossip boundary, including
   process termination, disk-full, torn writes, stale backup restore, and
   concurrent processes.
5. Independently review consensus safety, canonicalization, storage semantics,
   signer isolation, and operational recovery before any Testnet trial.

No consensus/runtime files, dependencies, Genesis, Testnet/Mainnet settings,
validator membership, production keys, or economic parameters are changed.
This reference model must not be described as production anti-rollback
protection or post-quantum consensus integration.
