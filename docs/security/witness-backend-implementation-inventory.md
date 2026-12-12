# Witness backend and ownership-transfer implementation inventory

**Audit date:** 2026-12-12  
**Scope:** `work/reconcile-pqc-remote-signer-2026-12-10` source inspection.  
**Decision:** no production Witness backend or production ownership-transfer path is established by the inspected code.

## 1. Two separate Witness code paths must not be conflated

### Node HTTPS signer Witness

Files:

- `node/signer-witness-service.js`
- `node/signer-witness-https.js`
- `node/signer-anti-rollback-witness.js`
- `tests/signer-witness-service.test.js`

The Node service requires an injected object with `read(key)` and `transact(key, callback)`. It does not construct, select, or provision a durable backend. The tests inject an in-memory serialized backend. The service module itself explicitly states that the supplied backend must provide linearizable reads and durable serializable transactions, and that no production backend ships with this module.

The Node HTTPS server exposes exactly:

- `POST /v1/witness/read`
- `POST /v1/witness/enroll`
- `POST /v1/witness/advance`

It validates TLS 1.3 mutual authentication and routes to the injected service. There is no transfer or revoke route in this Node API. A validator-scoped record is keyed by chain ID and validator public key, and the active record is bound to one signer instance. A different signer instance receives `WITNESS_OWNER_MISMATCH`.

**Consequence:** do not connect this API to a process-local Map, a single local JSON file, or an unreviewed database and call it a distributed anti-rollback authority. The backend contract is an assumption, not an implemented guarantee.

## 2. Go Witness prototype is not the missing production backend

Files:

- `witness/README.md`
- `witness/state_machine.go`
- `witness/durable_store.go`
- `witness/block_store.go`
- `witness/abci_disabled.go`
- `witness/abci_experimental.go`

The Go package does contain a deterministic state-machine reference for ENROLL, ADVANCE, TRANSFER and REVOKE. It also contains a single-process append-only command WAL and a separate local block-batch WAL. Those are useful prototype components, but the README explicitly states:

- the disabled ABCI application is the production runtime selection and rejects all state-changing transactions;
- the experimental ABCI application is opt-in, disposable, and not selected by the production node;
- local WALs are single-process prototypes, not replicated databases or anti-rollback anchors;
- there is no external anti-rollback anchor or multi-host replication;
- the prototype must not be connected to real validator keys or production signer operations.

The experimental ABCI app's local CometBFT tests do not establish independent multi-host administration, Byzantine fault tolerance, rollback-resistant storage, or key-boundary fencing.

**Consequence:** the Go TRANSFER command is not an available production handoff mechanism for the Node signer HTTPS API. It must not be treated as a production solution merely because the state-machine transition exists in the prototype.

## 3. What is implemented vs what is not

| Capability | Evidence | Status |
|---|---|---|
| Node Witness service contract | injected `read/transact` backend | Interface only |
| Node in-memory serialized backend | Node service tests | Test fixture only |
| Node HTTPS mTLS transport | TLS 1.3 server and three routes | Implemented transport |
| Durable linearizable distributed Node backend | no production adapter in inspected Node path | Missing |
| Go ENROLL/ADVANCE/TRANSFER/REVOKE state transitions | Go reference state machine | Prototype |
| Go command WAL | local append-only WAL | Single-process prototype |
| Go CometBFT app selected by production runtime | production selects disabled app | Not enabled |
| Production Witness quorum / independent trust domain | no demonstrated deployment/configuration | Missing |
| Node API ownership transfer | no transfer route or service method | Missing |
| Distinct owner epoch enforced by Node signing provider | current provider accepts `signMessage(preimage)` | Missing |
| Former-owner rejection at actual private-key boundary | no production HSM/gateway evidence | Missing |

## 4. Why implementation should not proceed by wiring the prototype directly

A naive adapter from the Node `read/transact` contract to the Go local WAL would still leave unresolved:

1. How the Node service authenticates a durable, fresh, quorum-backed state view.
2. How a transfer operation is authorized by an independent approval authority.
3. How concurrent hosts perform one linearizable ownership compare-and-set.
4. How an old signer is fenced when partitioned or holding a copied/exportable key.
5. How a lost response is resolved across Witness, signer journal, and key provider.
6. How snapshots, failover, operator recovery, and key rotation preserve monotonic state.
7. How the production node actually consumes and verifies Witness receipts for every signature.

The local WAL and experimental ABCI path do not answer these questions.

## 5. Safe next implementation sequence

1. Select the deployment architecture and independent failure domains for Witness members.
2. Select a supported durable consensus/storage backend and define its quorum, linearizability, backup/restore, and rollback guarantees.
3. Define authenticated signed receipts and freshness proofs bound to a versioned Witness policy generation.
4. Define the external operator approval and emergency recovery trust roots.
5. Implement a production backend adapter with multi-process/multi-host conformance tests and fault injection.
6. Implement versioned ownership transfer with distinct `ownershipEpoch`, operation IDs, exact retry, and crash recovery.
7. Implement a key-custody provider that atomically enforces the epoch at each private-key operation.
8. Integrate per-operation authorization with the signer journal using a crash-safe protocol; do not use a preflight-only callback.
9. Run independent-host partition, stale-owner, rollback, failover, restore, and ambiguous-outcome tests.
10. Obtain independent security review before enabling production signing.

## 6. Release decision

No production backend or complete ownership-transfer flow should be claimed based on the current Node service contract or the Go prototype. Keep PR #185 Draft and production validator signing disabled. Do not enable the experimental ABCI app, change consensus, Genesis, Testnet, Mainnet, or real-fund behavior as part of this audit.
