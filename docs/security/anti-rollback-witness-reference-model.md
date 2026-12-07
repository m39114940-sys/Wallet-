# Anti-rollback witness reference model

**Status: test-only reference model. Not a witness service, signer, durable database, quorum, or production security control.**

This isolated model gives executable shape to a small part of the proposal in
`docs/security/validator-anti-rollback-witness-proposal.md`: one witness's
reservation contract for a single anti-equivocation slot.

## What it models

- A slot is bound to chain ID, validator ID, key epoch, height, round, and operation.
- The first valid request reserves that slot and advances a monotonic in-memory sequence.
- An exact retry (same request ID, payload digest, and policy generation) is idempotent.
- A different request for an already-reserved slot is rejected, and both accepted and rejected values are retained as conflict evidence.
- A stale policy generation or unavailable witness fails closed.
- Reconciliation returns only the exact reservation; a different payload/request is rejected.

The model is intentionally in-memory. Restarting it loses all state. Its internal
JSON slot key is only a test convenience and is **not** a production canonical
wire encoding.

## What it does not prove

- No disk durability, fsync, crash consistency, backup/restore protection, or external freshness. A dedicated test demonstrates that a fresh in-memory instance forgets prior reservations and can reserve the same slot again; this is an explicit limitation, not acceptable production behavior.
- No multi-process or multi-host atomicity. The concurrency test exercises the
  model's synchronous in-process linearization point only.
- No authenticated receipts, witness identity, quorum intersection, Byzantine
  fault tolerance, gossip, or independent witness operators.
- No private-key access, signature creation, signer gating, consensus import,
  network endpoint, or runtime activation.
- No validator registry/key authorization, key rotation, revocation, or policy
  governance.

In particular, these tests do **not** establish that production signers wait
for witness quorum before invoking private keys. That integration remains
unimplemented and must be designed and reviewed separately.

## Verification

The repository's standard test command is `npm test`; the new test file is
discovered by the existing `tests/*.test.js` glob. CI must execute it on this
branch before its result is treated as verified.

## Required next gates

1. Specify a canonical, versioned reservation encoding and authenticated receipt format.
2. Select and justify witness quorum assumptions, intersection, independent operators, and linearizable durable storage.
3. Add crash/restart, process-boundary, multi-host, partition, stale-view, and rollback fault-injection tests against the actual storage/transport implementation. In particular, prove that restoring any older snapshot cannot erase a reservation or lower the witness sequence.
4. Prove signer code cannot call either private-key operation before a fresh, valid quorum reservation.
5. Obtain independent consensus, cryptographic, and operational security reviews before any Testnet trial.
6. Keep Mainnet disabled until a separate migration, recovery, monitoring, and rollback plan is reviewed and explicitly approved.

No consensus/runtime files, dependencies, Genesis, Testnet/Mainnet configuration,
validator membership, keys, or economic parameters are changed by this reference
model.
