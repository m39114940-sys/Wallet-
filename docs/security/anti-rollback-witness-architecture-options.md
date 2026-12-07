# Anti-Rollback Witness Architecture Options

**Status:** design analysis only; no architecture selected or approved  
**Depends on:** validator anti-rollback witness proposal and backup/restore threat matrix  
**Runtime status:** no witness service, durable store, quorum, receipt verifier, or signer gate is implemented.

## 1. Decision to be made

Select an architecture that prevents a validator from signing conflicting actions for one consensus slot even after process crashes, host replacement, backup restore, network partitions, or witness failover.

The design must distinguish three different properties:

- **Atomic reservation:** two competing requests cannot both reserve one slot.
- **Durability:** an acknowledged reservation survives the declared crash and failover model.
- **Freshness after rollback:** restoring an old but internally valid snapshot cannot make the system forget a reservation that was previously committed.

A database transaction can provide the first two under its documented assumptions. It does not automatically provide the third if the database and its backups are all rolled back together.

## 2. Candidate architecture comparison

| Candidate | Strength | Main weakness | Suitability |
|---|---|---|---|
| One durable database behind an API | Simple operations and transactional compare-and-set | One administrative/failure domain; restoring its old snapshot can erase history | Useful for local prototype only; insufficient as the sole production anti-rollback anchor |
| Replicated crash-fault-tolerant database (for example, a Raft-style cluster) | Can tolerate specified node crashes and elect a leader | Does not tolerate arbitrary Byzantine witness behavior; a coordinated stale-cluster restore can still roll back state | Possible component, not a complete threat solution |
| Byzantine fault-tolerant replicated witness log | Can provide a commit certificate under an explicit Byzantine fault bound and protocol assumptions | Complex implementation, key governance, view changes, quorum intersection, and correlated operator compromise | Strong candidate for a later prototype after formal threat-model review |
| Independent transparency/freshness anchors in addition to a replicated log | Can reveal rollback of the primary witness cluster by comparing externally retained checkpoints | Anchor availability, privacy, consistency proofs, independent control, and recovery semantics remain difficult | Likely necessary if recovery from whole-cluster rollback is in scope; must be separately specified |

No row is a production recommendation by itself. A combination may be required.

## 3. Candidate quorum model (not an approval)

For a conventional Byzantine fault-tolerant replicated state machine, one candidate assumption is:

- at most f witness replicas may be Byzantine;
- total replicas n >= 3f + 1;
- a commit certificate requires 2f + 1 valid replica votes;
- correct replicas never vote to commit conflicting values for the same log position;
- the protocol's view-change and locking rules preserve safety across leader changes.

Under these assumptions, two sets of 2f + 1 votes among 3f + 1 replicas intersect in at least f + 1 replicas, including at least one correct replica. This arithmetic alone is **not** a BFT protocol or a proof: the exact protocol, authentication, locking, view changes, reconfiguration, and implementation must be reviewed.

Illustrative sizing only:
- f = 1 implies at least 4 replicas and a 3-vote commit certificate.
- f = 2 implies at least 7 replicas and a 5-vote commit certificate.

Do not select f based on convenience. It must follow an explicit threat model, realistic independent operators, and correlated-failure analysis. Four virtual machines owned by one operator, one cloud account, one identity provider, or one compromised CI pipeline do not provide four independent trust domains.

A simple majority or 2-of-3 must not be described as Byzantine-safe without the exact fault assumptions and protocol proof.

## 4. Reservation log record

A future canonical, versioned log record should bind:

- domain tag and schema version;
- chain ID and validator ID;
- key epoch, height, round, and operation;
- canonical consensus payload digest;
- deterministic request/idempotency identifier;
- protocol version and hybrid signature suite;
- authorized Ed25519 and ML-DSA-65 key identifiers;
- authenticated witness-policy generation;
- previous committed log/state digest;
- log index/sequence and view/term context.

The slot encoding and record encoding must be unambiguous binary formats with explicit lengths, integer widths, byte order, and domain separation. JSON may be used for diagnostics, never as the authoritative consensus/wire encoding unless a separately reviewed canonicalization standard is specified.

## 5. Commit and signer protocol candidate

1. The signer validates the request and derives the canonical slot and record bytes.
2. The signer checks its own durable journal. A conflict or uncertain prior result blocks signing.
3. The signer sends the exact request to the witness cluster.
4. The witness protocol commits one record at a unique log position and returns a verifiable commit certificate. A mere collection of API success booleans is not sufficient.
5. The signer independently verifies every receipt signature, membership proof, policy generation, log position, and quorum certificate against a trusted, current witness configuration.
6. The signer durably records the reservation and certificate locally. If this local write fails, it must not invoke either private key.
7. Only then may the signer sign the exact canonical payload. It records the signature result durably before returning it.
8. If the process crashes or the response is lost at any ambiguous boundary, the state becomes UNKNOWN_OUTCOME. Only exact-request reconciliation is allowed; a new request ID or altered payload must not bypass the lock.

The signer process must be the only component with access to signing keys. Consensus callers must not be able to invoke raw key operations directly or supply an unverified approved flag.

A crash after a signature operation but before durable result recording is especially important: the signer must recover the exact request outcome from its secure journal/witness evidence or remain quarantined. It must never sign a different payload for the same slot.

## 6. Whole-cluster rollback and external freshness

A BFT log is not automatically protected if every replica and every backup can be restored to the same earlier checkpoint.

A separate freshness mechanism must retain evidence outside the witness cluster's rollback domain. Candidate forms include:

- independently administered append-only transparency services that publish signed checkpoint digests;
- a separately governed monotonic checkpoint authority with hardware-backed or otherwise rollback-resistant state;
- multiple independent checkpoint anchors whose signed statements must satisfy a separately reviewed policy.

The design must specify what the anchor attests to (log index, log digest, policy generation, witness configuration, and chain identity), how often checkpoints are published, how inclusion/consistency is verified, and what happens if anchors are unavailable or disagree.

A hardware monotonic counter is not a universal answer: hardware may be absent, replaceable, resettable under some service procedures, or tied to one vendor and device. An external transparency log is not automatically a trusted freshness oracle either; its consistency and operator independence must be established.

**Fail-closed rule:** if the witness cluster cannot prove that its current checkpoint is at least as new as the independently anchored checkpoint, the cluster and dependent signers remain quarantined. Never silently initialize an empty log.

## 7. Policy and membership changes

Witness membership, quorum thresholds, receipt algorithms, and policy generations are security-critical state.

A future reconfiguration protocol must:
- authenticate the old and new configurations;
- require a safe transition certificate under the old and new quorum rules;
- prevent two conflicting configurations from authorizing the same log position;
- preserve the last committed checkpoint and all reservation history;
- make policy generations monotonic and externally anchored;
- define emergency recovery without allowing an operator to erase reservations.

The exact transition protocol is unresolved and requires independent review.

## 8. Open decisions / approval gates

No production implementation should begin until reviewers explicitly decide:

1. Maximum Byzantine and unavailable witness counts (f) and the operational reason for the chosen bound.
2. Number of genuinely independent operators and failure domains.
3. Exact BFT protocol and its safety/liveness assumptions, or justification for a different design.
4. Durable storage and acknowledged-commit contract for each replica.
5. Independent freshness-anchor design, availability policy, and disaster recovery.
6. Canonical record and receipt formats, cryptographic algorithms, key custody, and rotation.
7. Witness reconfiguration, policy-generation governance, and emergency revocation.
8. Signer isolation, local journal semantics, and recovery from unknown signing outcomes.
9. Monitoring, evidence retention, incident response, and operational drills.
10. Independent cryptographic, distributed-systems, consensus, and operational security review.

## 9. Verification plan

A prototype must remain isolated from consensus and production keys. Required adversarial tests include:

- competing same-slot requests with different payloads across processes and hosts;
- crash before commit, during commit, after commit, after certificate, before signing, during signing, and after signing before response;
- power loss, torn writes, disk full, corrupted log, stale backup, full-cluster restore, partial restore, and replica promotion;
- network partitions, delayed/reordered/replayed messages, leader changes, and Byzantine or equivocal replicas;
- old witness configuration, old policy generation, old key epoch, and invalid/mixed receipt sets;
- external checkpoint unavailable, stale, inconsistent, or maliciously withheld;
- signer key inaccessible until a fresh valid commit certificate is verified and local reservation is durable.

Acceptance must be based on reproducible fault-injection evidence and independent review, not just unit tests or passing static scanners.

## 10. Explicit non-claims

This document is not a selected design, formal proof, BFT implementation, durable witness service, external freshness service, or production anti-rollback control. It does not make SmartNode unhackable or quantum-proof and changes no runtime code, consensus, Genesis, Testnet, Mainnet, validator membership, keys, or economics.
