# Signer Witness production backend acceptance contract

**Status:** design and acceptance requirements only. No production backend is implemented or selected.
**Applies to:** `node/signer-witness-service.js` and the HTTPS adapter.
**Security boundary:** this backend is the external monotonic anti-rollback anchor for a validator signer. A process-local map, local file, or database replica without proven linearizable compare-and-set semantics is not sufficient.

## 1. Current implementation boundary

The service accepts an injected backend exposing:

- `read(key)`: a linearizable read of the latest committed record.
- `transact(key, callback)`: an atomic, durable, serializable transaction that invokes the callback against the current committed value and publishes `nextState` and its `result` as one indivisible commit.

The service validates only that these methods exist. JavaScript cannot infer whether a supplied implementation is durable, linearizable, isolated across hosts, or safe after failover. The unit and HTTPS tests use an in-memory Map backend; they validate state-machine behavior, not persistence or distributed consistency.

**Therefore no backend implementation may be labelled production-ready merely because it satisfies the method shape.**

## 2. Atomicity contract

For each validator identity key, `transact` MUST provide:

1. A single serial order for all operations across all service instances and hosts.
2. A callback view of the latest committed state, not a stale replica.
3. Atomic publication of the new witness state and the returned receipt/audit record.
4. Durable acknowledgement: after a successful return, the state survives process crash, host crash, power loss, and failover within the backend's declared durability model.
5. Exactly one winner for concurrent updates with the same expected generation/digest.
6. No lost acknowledged write during leader change, replica promotion, or recovery.
7. No callback side effects outside the transaction. The service callback must remain deterministic and side-effect-free.
8. A defined outcome for ambiguous client timeouts: a subsequent read or exact retry must reveal whether the operation committed.

If the selected storage system cannot provide these semantics, the adapter must add a proven serialization/consensus layer or the backend is rejected.

## 3. Record and audit invariants

The committed record must preserve, at minimum:

- chain ID and validator public key;
- active signer instance identity and status;
- monotonic generation and journal digest;
- last committed audit sequence;
- exact last receipt, including operation, old/new generation, old/new digest, identity, sequence, and receipt ID.

The backend must additionally retain an append-only audit history, not only the latest record. Each history entry must bind the previous entry (hash chain or equivalent authenticated log), the operation, actor/client identity, approval reference where applicable, and commit metadata.

The current service record is a compact latest-state view. Its receipt ID is an unkeyed deterministic digest, not a digital signature, quorum certificate, or proof of storage durability. The transport's pinned TLS identity authenticates the server endpoint but does not independently prove that the backend has not rolled back. Production deployments need an independent audit/attestation mechanism and a separate administrative trust boundary.

## 4. First enrollment

Enrollment is a security ceremony, not an automatic initialization path.

- The approval authority must be independent of the signer process and signer-journal storage domain.
- Approval must be bound to the exact chain ID, validator key, signer instance, Genesis identity, initial journal digest, and enrollment request.
- Approval tokens must be authenticated, expiring, single-use or explicitly idempotent, and auditable.
- The backend must atomically create-if-absent. Two concurrent first enrollments cannot create competing owners.
- A lost response followed by an exact retry must return the original receipt; a different digest or owner must fail.
- The approval system must not silently authorize a second signer instance or replace a validator key.
- Enrollment state and its audit event must commit together.

A callback returning `true` is only an interface seam. A test callback is not an operator approval system.

## 5. Advance and recovery

- Generation advances exactly by one.
- Compare-and-set matches both the expected generation and expected journal digest.
- A successful advance atomically updates the state, sequence, receipt, and audit event.
- Exact retry after a lost response returns the original receipt.
- A different digest for the same expected generation loses with a conflict.
- Revoked identities cannot advance.
- Owner changes require a separate, independently authorized ownership-epoch protocol; they must not be smuggled through ordinary enrollment or advance.
- Restoring an old database snapshot must not roll back the authoritative generation or audit sequence. Use an independent monotonic anchor, quorum log, hardware monotonic service, or equivalent separately administered mechanism.

## 6. Required backend test campaign

### Concurrency and consistency
- Run at least 100 concurrent competing advances across multiple service processes and hosts.
- Prove exactly one winner for each expected generation.
- Read immediately from every serving replica after acknowledgement; no stale generation/digest may be returned.
- Partition the backend network and attempt writes on both sides; no split-brain acknowledgements are permitted.

### Crash and durability
- Kill the service before, during, and after transaction commit.
- Kill the backend leader immediately before and after durable commit.
- Remove power or simulate abrupt host termination at each storage boundary.
- Lose the HTTP response after commit and retry the exact request.
- Promote replicas and verify no acknowledged receipt disappears.
- Inject disk-full, fsync failure, corrupt WAL, unavailable quorum, and slow storage; all ambiguous cases fail closed.

### Rollback and disaster recovery
- Restore an old snapshot and old WAL.
- Restore only the database but not the external audit anchor.
- Restore the audit store but not the latest-state database.
- Restore both from the same old backup set.
- Replace a host and rebuild from documented recovery material.
- Verify every stale restore is detected before the signer can use the restored state.

### Enrollment and ownership
- Race two first-enrollment requests for the same validator.
- Race different signer instances for the same validator.
- Replay an expired, consumed, altered, or wrong-identity approval.
- Attempt owner replacement after backup restore and after key rotation.
- Verify revocation survives failover and restore.

## 7. Deployment and evidence requirements

Before production use, publish:

- backend product/version and exact consistency/durability configuration;
- deployment topology, independent failure domains, quorum and failover rules;
- administrative ownership and credential separation;
- backup/restore design and external anti-rollback anchor;
- authenticated append-only audit export and retention policy;
- fault-injection test report with node identities and commit sequence;
- measured recovery-point and recovery-time objectives;
- independent security review of transaction semantics, identity binding, and recovery.

A staging deployment must pass the full campaign with at least three independently operated backend replicas or the backend's documented equivalent fault-tolerant topology. Tests must run against the actual production adapter, not the in-memory test double.

## 8. Explicit no-go conditions

Reject the backend if any of the following is true:

- `read` can return stale state after a successful acknowledged write.
- `transact` is process-local, non-durable, non-serializable, or not atomic across state and receipt.
- two hosts can both acknowledge conflicting advances;
- an acknowledged update can disappear after failover;
- a restore from the same backup domain can roll back both state and its only freshness marker;
- first enrollment is approved by the signer itself or inferred from a missing local journal;
- receipt IDs are presented as cryptographic proof of quorum or durability;
- the production signer can continue signing during an ambiguous witness state.

**Decision:** keep the backend interface and test double as reference components only. Do not deploy the witness HTTPS service for real validator keys until an independently administered backend passes every applicable gate above.
