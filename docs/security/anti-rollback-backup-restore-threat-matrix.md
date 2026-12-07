# Anti-Rollback Witness: Backup and Restore Threat Matrix

**Status:** design and review artifact only  
**Scope:** validator anti-rollback witness proposal  
**Runtime status:** not implemented; no production protection is provided by this document.

## 1. Security objective

A validator must never produce a second conflicting signature for the same consensus slot, even if an operator restores an old disk, VM, database, replica, or key backup.

For this document, a slot is identified by the complete tuple:

`(chainId, validatorId, keyEpoch, height, round, operation)`

The witness reservation must bind the slot to the exact canonical payload digest, protocol/suite identifiers, request identifier, and policy generation. A validator may use its signing key only after it has verified a fresh, authenticated reservation receipt satisfying the eventual quorum policy.

**Safety rule:** if freshness, durable state, quorum agreement, receipt authenticity, or recovery status is uncertain, signing remains disabled. Availability is secondary to preventing conflicting signatures.

## 2. Assets and trust boundaries

- Validator signing keys and key-epoch metadata.
- The validator's local anti-rollback journal and policy-generation state.
- Each witness's durable reservation log and monotonic sequence.
- Witness quorum membership, identities, authentication keys, and configuration generation.
- Reservation receipts and the canonical payload they authorize.
- Backups, snapshots, replicas, restore tooling, operator credentials, and audit evidence.

A local validator disk is not an independent freshness authority. A backup is a recovery copy, not proof that its state is current. A witness quorum is only meaningfully independent if its failure domains and administrative control are sufficiently separated; this must be specified and reviewed rather than assumed.

## 3. Threat matrix

| Scenario | Failure being tested | Required safe behavior | Evidence required before production |
|---|---|---|---|
| Restore a full validator disk snapshot from before a reservation | Local journal forgets a used slot | Validator starts quarantined; obtains fresh witness reconciliation; refuses to sign if any required witness state is unavailable or inconsistent | Repeated snapshot rollback tests proving no stale state can authorize signing |
| Restore only the witness database from an old backup | Witness forgets a committed reservation | Witness must detect stale state using a freshness authority outside that restored database; otherwise it must remain unavailable | External monotonic checkpoint/attestation design and restore fault-injection proof |
| Restore a VM snapshot including process memory | In-memory counters, leases, or cached receipts become stale | No cached receipt or restored process state alone can authorize a signature; revalidate current policy and reservation | VM snapshot/revert tests across reserve, commit, receipt, and signing boundaries |
| Promote a stale replica after primary failure | Replica omits recently committed reservations | Promotion is blocked until freshness and committed log position are proven; ambiguous promotion fails closed | Partition, failover, stale-replica, and acknowledged-write durability tests |
| Split brain: two witness groups accept the same slot | Conflicting reservations are committed by disjoint groups | Quorum intersection and write serialization must prevent both groups from issuing valid authorization | Formal quorum assumptions plus adversarial partition tests; independent witness operators |
| Witness quorum is unavailable | Validator cannot establish current reservation state | No new signature; do not fall back to local-only state or a smaller quorum | Outage tests at every quorum boundary |
| Witnesses disagree on payload digest or policy generation | Conflicting views of slot or policy | Reject and quarantine the request; retain evidence; do not choose the most convenient response | Byzantine/malformed/stale receipt tests and incident recovery procedure |
| Restore old validator keys but retain newer witness state | Key material and key epoch diverge | Reject stale key epoch; require authenticated key-epoch transition under explicit governance | Key rotation, old-key restore, and revoked-key tests |
| Restore old policy/configuration | Old quorum membership or signing rules become active | Reject stale policy generation; require authenticated monotonic policy update | Configuration rollback tests, including downgrade and partial restore |
| Lose the response after witness commit | Caller cannot tell whether reservation happened | Query/reconcile using the exact idempotency key and payload; never create a different request to bypass uncertainty | Fault injection that drops replies before and after durable commit |
| Request is lost before witness commit | Caller sees timeout without reservation | Exact retry is safe; no signing until a valid current reservation receipt is obtained | Network loss tests at each protocol boundary |
| Operator deletes or edits witness storage | Malicious or accidental state destruction | Detect integrity/freshness failure and quarantine; administrative override must not silently reset sequence or reservations | Privileged operator threat model, tamper-evident audit, access-control and recovery review |
| Restore only logs or only metadata | Partial state appears internally consistent | Treat incomplete or mismatched components as invalid; require a consistent checkpoint and reconciliation | Mixed-version and partial-restore tests |
| Chain reset, chain ID reuse, or validator ID reuse | Old reservations collide with or are bypassed by new identity context | Identity namespace and reset policy must be explicit; no implicit clearing of prior history | Governance-reviewed chain identity and migration test vectors |

## 4. Required protocol invariants

1. **Durable-before-acknowledge:** a witness must not issue a successful reservation receipt until the reservation is durably committed under a specified crash-consistency contract.
2. **One value per slot:** a slot can bind to only one payload digest for a given chain, validator, key epoch, height, round, and operation.
3. **Exact idempotency:** retries with the same request identity and all bound fields return the same logical result; reuse with different fields is rejected.
4. **Freshness external to the restored state:** restoring a database snapshot must not also restore the only evidence used to decide whether that snapshot is current.
5. **Quorum intersection:** the quorum policy must prove that any two authorization quorums intersect in enough honest, non-equivocating witnesses under the stated fault model.
6. **Authenticated receipts:** receipts must be cryptographically bound to the canonical request, witness identity, durable sequence/checkpoint, policy generation, and quorum context.
7. **Signer gate:** the signing component must reject absent, stale, malformed, unauthenticated, conflicting, or insufficient-quorum receipts. No alternate local-only signing path may bypass this gate.
8. **Monotonic key and policy epochs:** key rotation and policy changes must not permit rollback to an older accepted epoch or generation.
9. **Fail-closed recovery:** an unknown outcome, missing witness, stale replica, or unresolved restore state blocks signing until reconciled.
10. **Auditable quarantine:** conflicts and failed recovery attempts are retained as evidence; recovery does not erase the incident history.

## 5. Restore and recovery state machine

A restored validator or witness must begin in **QUARANTINED**, not in a signing-enabled state.

1. Stop signing and prevent automatic key use.
2. Identify the exact chain identity, validator identity, key epoch, software/protocol version, and policy generation.
3. Authenticate to the configured witness set using credentials that were not rolled back with the restored snapshot, or use a separately protected recovery identity.
4. Obtain fresh, mutually consistent witness checkpoints and reconcile every locally relevant reservation.
5. Verify checkpoint freshness against an independently protected monotonic authority and the approved quorum policy.
6. If any reservation is missing, conflicting, stale, or has an unknown outcome, remain quarantined and escalate for reviewed recovery.
7. Re-enable signing only after a deterministic, auditable recovery decision and a fresh reservation for the exact requested slot.

A manual reset, deleting the local journal, restoring a backup, or changing the quorum threshold must never be treated as a recovery procedure.

## 6. Decisions that remain open

These are blocking design decisions; this document does not choose them:

- Witness count, quorum threshold, fault model, quorum-intersection proof, and operator independence.
- Durable storage engine and exact transaction/fsync/WAL/replication guarantees.
- The independent monotonic freshness authority and how it resists rollback, compromise, and loss.
- Receipt format, signature algorithm(s), key custody, rotation, revocation, and policy-generation authentication.
- How witness membership and policy changes are governed and made monotonic.
- Disaster recovery when the quorum or freshness authority is permanently unavailable.
- Whether and how historical reservations are migrated during chain upgrades or validator key rotation.
- Operational monitoring, alerting, evidence retention, and incident response.

## 7. Required verification gates

Before any Testnet integration:

- Specify and review the threat model, storage contract, quorum assumptions, receipt format, and signer-gate API.
- Build a durable prototype isolated from consensus and production keys.
- Test process crash, power loss, torn writes, disk-full, corrupted log, stale backup, VM revert, replica promotion, network partition, delayed/reordered messages, and witness compromise.
- Demonstrate that a previously acknowledged reservation cannot disappear after restart, failover, backup restore, or operator recovery.
- Demonstrate that no signing key operation occurs without a fresh valid quorum reservation.
- Have independent security reviewers examine the implementation and test evidence.

Before Mainnet, additionally require prolonged adversarial Testnet operation, reviewed operational recovery drills, independent audits, and explicit governance approval. Passing unit tests or static analysis alone is insufficient.

## 8. Explicit non-claims

This matrix is not an implementation, a cryptographic proof, a deployed witness service, a durable database, a quorum protocol, or an active signer gate. It does not make SmartNode or its funds quantum-proof or unhackable. It does not change consensus, Genesis, Testnet, Mainnet, validator membership, or token economics.
