# Startup reconciliation gate: executable reference model

**Status:** test-only reference model; not production code and not connected to node startup or signing.

## Purpose

The remote signer startup protocol requires a fail-closed comparison of the replay-verified chain, node consensus-safety journal, complete signer history, and an independently fresh witness. The protocol document describes this requirement, but the production node does not yet implement the gate.

The test file `tests/startup-reconciliation-gate-reference.test.js` makes a narrow part of that contract executable. It requires:

- exact chain and validator identity across source observations;
- complete, available chain, node-journal, and signer-history snapshots;
- a witness whose signer generation and digest match the observed signer snapshot;
- an injected witness-proof verifier must accept the witness evidence; a boolean `fresh` flag alone is insufficient;
- the witness snapshot token must remain unchanged through the reconciliation read-back;
- each source digest must match the serialized record set used by this narrow fixture model;
- exact equality of the node and signer record sets and canonical envelopes;
- cryptographic verification callback success for every signed record;
- no chain-committed record that is absent or inconsistent in the node/signer journals;
- unchanged source snapshot tokens after reconciliation.

Any missing, incomplete, stale, conflicting, or concurrently changed observation fails closed.

## Important limitations

This model deliberately does **not**:

- connect to `node.js`, `ConsensusSafetyStore`, the remote signer client, or a witness service;
- define a production first-enrollment ceremony or prove that an empty journal is legitimate;
- implement persistent receipts, durable transactions, atomic compare-and-set, or cross-host linearizability;
- supply cryptographic verification itself (the test injects both witness-proof and record-signature verifiers; the fixture callbacks are not production cryptography);
- establish HSM/PKCS#11 custody or prevent an old process holding an exportable key from signing offline;
- prove that the witness is independently administered or outside the rollback domain.

The fixture uses in-memory JavaScript objects and injected test verifiers. Its digest check covers the fixture's record-array encoding only; it is not a versioned production journal schema. Passing these tests is not evidence of production signer safety and must not be described as startup signing being enabled safely.

## Next production gates

Before integration, select and independently validate the durable witness backend, validator-scoped ownership/fencing contract, first-enrollment authorization, key-custody enforcement model, and crash/restore recovery procedure. Then implement a real adapter that obtains immutable source snapshots and cryptographically verifies them. Keep signing disabled until the complete reconciliation result and its durable receipt are revalidated at the signing boundary.
