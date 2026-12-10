# Validator Anti-Rollback Witness — Design Proposal

Status: **design proposal only; not implemented, activated, or consensus policy**.

Target branch: `work/hybrid-signer-contract-design` (PR #128). This document does not change `main`, consensus behavior, Genesis, Testnet, Mainnet, validator membership, keys, or economic parameters.

## 1. Security objective

Prevent a validator signing authority from signing two different consensus actions for the same anti-equivocation slot after:

- process or host restart;
- restoration of an old database, filesystem snapshot, or backup;
- cloning or moving a validator installation to another host;
- concurrent requests reaching two signer replicas;
- a network partition followed by reconnect;
- an ambiguous timeout where a signature may have been produced but its response was lost.

The local signer journal remains useful for crash consistency, but is not a sufficient anti-rollback anchor if an attacker can restore both the chain state and journal to a coordinated earlier snapshot.

## 2. Threat boundary and trust assumptions

Protected assets:

- validator private signing keys;
- the durable anti-equivocation reservation history;
- the mapping from validator identity and key epoch to authorized signing keys;
- consensus safety locks and finalized checkpoints.

Relevant actors:

- consensus node: potentially stale, restarted, cloned, or compromised;
- signer: the only component allowed to invoke private-key operations;
- witness service: independently operated durable reservation authority;
- recovery operator: privileged but not permitted to erase history or force an unsafe reset;
- network attacker: can delay, replay, partition, reorder, or drop requests and responses.

This design assumes the witness quorum is not wholly compromised and that its members have sufficiently independent administration, credentials, storage, and failure domains. A quorum of witnesses controlled by one operator or backed by one rollback-prone database is not meaningful independence.

This design does not claim safety if the attacker simultaneously controls the signer key, every required witness, and the validator's authorization state.

## 3. Reservation identity

The protected slot is:

`(chainId, validatorId, keyEpoch, height, round, operation)`

where operation is one exact protocol value (proposal, prevote, or precommit). The slot key must be derived from a canonical, versioned binary encoding with explicit domain separation. It must not use ambiguous string concatenation or ordinary JSON serialization.

The reservation value binds at least:

- canonical slot bytes;
- canonical consensus payload bytes or their cryptographically collision-resistant digest;
- protocol version and algorithm suite;
- both authorized public-key identifiers;
- deterministic request/idempotency identifier;
- witness-policy generation;
- signer identity and key epoch.

A different payload, suite, key binding, or request identity for an already-reserved slot is a conflict, not a retry.

## 4. Witness protocol

The proposed protocol has four conceptual operations:

1. **Reserve** — signer submits the canonical slot and payload commitment to the configured witness set.
2. **Commit** — each witness performs an atomic conditional insert: an empty slot may be reserved once; an exact duplicate request is idempotent; a different value for the same slot is rejected and retained as conflict evidence.
3. **Quorum receipt** — signer receives authenticated receipts from the policy-defined threshold. Each receipt binds the slot, payload commitment, request ID, witness-set/policy generation, durable sequence number, and prior log/state commitment.
4. **Sign** — only after validating the required quorum receipt and persisting its own local reservation may the signer invoke either private-key operation. Both hybrid signatures cover the same canonical payload.

The signer must verify the receipt set, witness identities, policy generation, freshness/sequence constraints, and quorum rule itself. The node cannot supply a caller-asserted “witness approved” boolean.

### Quorum requirements

The threshold is deliberately **not selected in this proposal**. A production design must define:

- the maximum number of Byzantine or unavailable witnesses tolerated;
- quorum intersection for conflicting reservations;
- the consistency/linearizability guarantee of each witness write;
- witness independence and correlated-failure analysis;
- how witness membership and policy generations are authenticated and rotated.

A numeric threshold without these assumptions is not a security guarantee. The witness quorum is a second safety boundary, not a replacement for consensus finality.

## 5. Required state machine

Suggested signer states:

- `UNRESERVED`: no durable reservation exists.
- `RESERVING`: request is being committed to the witness quorum; no signature may be emitted.
- `RESERVED`: local durable reservation and required witness receipts agree.
- `SIGNED`: the exact request's signature result is durably recorded.
- `UNKNOWN_OUTCOME`: signing may have occurred but the result/receipt is uncertain; only exact same-request reconciliation is allowed.
- `CONFLICT`: incompatible reservation evidence exists; signing is disabled pending independent review.
- `QUARANTINED`: witness state, policy generation, or local state cannot be trusted.

Allowed transitions are monotonic. There is no automatic transition from CONFLICT or QUARANTINED back to UNRESERVED.

## 6. Retry, timeout, and concurrency rules

- Exact same request ID and exact same slot/payload/key epoch: idempotent lookup or completion is permitted.
- Same slot with a different payload or request ID: reject, retain evidence, and quarantine the signer.
- Concurrent requests for one slot: witness-side atomic compare-and-set/unique constraint must serialize them; a process-local mutex is insufficient across replicas.
- Timeout before a quorum receipt: do not sign. Query witnesses using the exact same request ID.
- Timeout after a quorum receipt but before a signature response: treat the outcome as unknown; never authorize a different payload for that slot.
- Lost signer response: recover only the exact result bound to the durable reservation, or remain halted if the result cannot be established.
- Witness disagreement, stale sequence, missing witness, invalid authentication, or policy-generation mismatch: fail closed.

## 7. Restart, backup restore, and host migration

On startup or restore, the signer must:

1. remain unable to sign;
2. authenticate to the currently authorized witness set;
3. present its local highest observed witness sequence and state commitment;
4. obtain a sufficiently fresh quorum view and reconcile all pending reservations;
5. compare chain identity, key epoch, finalized checkpoint, and anti-equivocation high-water marks;
6. quarantine on rollback, missing history, conflicting views, or unexplained gaps;
7. require a separately audited recovery procedure before re-enabling signing.

A restored backup is data to reconcile, not authority to reset the witness. A new host must not become active merely because it possesses a copied key or disk image. The old host/path must be fenced before a replacement signer is authorized.

## 8. Witness record and consistency evidence

A witness record should include:

- schema and domain version;
- witness-set/policy generation;
- canonical slot and payload commitment;
- request ID;
- monotonically increasing witness sequence;
- prior state/log root;
- witness identity and authenticated receipt.

An append-only or Merkle-committed log can help detect inconsistent histories, but inclusion proofs alone do not prove that the reservation was unique or that a witness observed the correct signer state. The write path must enforce uniqueness atomically, and independent witnesses must compare authenticated roots/checkpoints to detect equivocation.

Witnesses must never accept a caller-provided old root as permission to roll back. A witness restore itself requires its own protected recovery and externally anchored freshness mechanism.

## 9. Failure and recovery policy

| Condition | Required behavior |
|---|---|
| Witness quorum unavailable | Stop new signing; preserve existing reservations |
| Witnesses return conflicting values | Quarantine signer; preserve all evidence |
| Local journal older than witness state | Do not reset witness; reconcile or quarantine |
| Witness state older than trusted local high-water mark | Reject stale witness view; investigate |
| Key epoch mismatch | Reject signing; no fallback to prior epoch |
| Unknown completion after timeout | Exact-request reconciliation only |
| Witness key revoked or policy generation stale | Stop signing until authenticated replacement policy is established |
| Backup restore / host migration | Reconcile and fence old path before enabling new path |

Recovery must not erase conflicting evidence, lower a height/round high-water mark, or silently issue a fresh identity. Any exceptional recovery authority, threshold, delay, and proof requirements remain open governance decisions.

## 10. Security limitations

This design reduces coordinated local rollback and split-signer risks; it does not make a validator “unhackable.” It cannot by itself protect against:

- compromise of all required witnesses or their common administrative control;
- theft/use of the private keys outside the guarded signer boundary;
- bugs in canonical encoding, cryptographic libraries, witness quorum logic, or consensus validation;
- malicious authorized governance changing witness policy;
- denial of service caused by witness outage (the safe response is loss of signing availability);
- a consensus implementation that accepts votes without enforcing the signer/witness contract.

Hardware monotonic counters may be an additional anchor, but are not assumed available and do not replace remote quorum reconciliation. HSM key non-exportability alone does not prevent a legitimate HSM from signing conflicting requests.

## 11. Required implementation and test plan (not authorized by this proposal)

Before implementation approval, produce a separately reviewed API/state-machine specification and test at least:

- two conflicting concurrent requests to one witness and to different signer replicas;
- crash before reservation, during quorum collection, after quorum commit, before signing, and after signing before response;
- restore old signer journal and old chain database together;
- restore old signer image while witnesses retain newer state;
- stale, forked, replayed, revoked, or equivocating witness receipts;
- quorum partition and reconnect with incompatible histories;
- witness membership/policy-generation rotation;
- key rotation while reservations remain pending;
- exact retry after unknown outcome;
- old-host fencing and replacement-host activation;
- corrupted witness storage and witness recovery;
- load, latency, storage growth, and denial-of-service limits.

Acceptance requires independent safety review, deterministic fault-injection tests, concurrency tests, cross-host tests, and a documented recovery drill. Unit tests alone are insufficient.

## 12. Open decisions

- witness quorum size and Byzantine fault assumption;
- witness operator independence and deployment model;
- linearizable storage/transaction mechanism;
- witness transport authentication and key lifecycle;
- witness log commitment and checkpoint gossip;
- freshness and maximum permitted staleness;
- witness membership changes and emergency revocation authority;
- hardware monotonic-counter support and attestation policy;
- retention, privacy, and operational cost;
- Testnet-only migration and rollback plan;
- how to preserve safety if the witness service is permanently lost.

## 13. Scope boundary

This is a design-only document. It adds no runtime code, network endpoint, witness service, key material, dependency, consensus rule, validator-set entry, Genesis change, Testnet/Mainnet activation, or economic change. Do not interpret this proposal as a deployed anti-rollback guarantee.
