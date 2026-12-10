# Remote signer anti-rollback and crash-recovery protocol

**Status: design proposal only.** This document does not implement a witness backend, change signing behavior, approve a storage limit, or authorize production validators, Genesis changes, Testnet/Mainnet activation, or real funds.

## 1. Decision this design is intended to support

The signer must never sign two different messages for the same consensus signing tuple, and it must never resume signing from a stale or incomplete copy of its durable state. A process restart, lost response, filesystem restore, remote timeout, or witness outage is not evidence that a signing operation did not happen.

The design therefore treats signing as a fail-closed, recoverable protocol across four independently checked facts:

1. the replay-verified canonical chain tip and validator identity at the relevant height;
2. the node's durable consensus-safety journal;
3. the signer's durable anti-equivocation journal;
4. an independently administered monotonic witness that authenticates the signer's enrollment and latest accepted state generation.

A hash chain stored beside a journal is useful for corruption detection, but is not an anti-rollback trust anchor. The witness is authoritative for freshness; it is not allowed to invent or repair missing local history.

## 2. Terms and canonical identities

A signing tuple is:

`T = (chainId, validatorPublicKey, height, round, operation)`

where operation is the protocol-defined proposal, prevote, or precommit kind. The canonical signing request contains the complete domain-separated message and the target/block hash or explicit nil value. The implementation must derive the tuple and request digest from the validated canonical request, not from caller-supplied labels.

- `requestId`: cryptographic digest of the canonical tuple and exact signing message.
- `journalDigest`: digest of the canonical serialized signer journal generation.
- `generation`: monotonically increasing witness sequence for one enrolled signer identity.
- `enrollmentId`: stable random identifier created once during an authenticated enrollment ceremony.
- `witnessReceipt`: independently signed statement binding the signer identity, chain, generation, previous and new journal digests, high-water floor, and request outcome.
- `reconciliationReceipt`: independently signed statement recording the exact chain/journal/witness values that passed startup reconciliation.

All hashes must use a versioned, domain-separated canonical encoding. The precise algorithm, key format, and wire schema must be selected and reviewed before implementation; this proposal does not silently select them.

## 3. Trust and authority boundaries

### 3.1 Local signer journal

The local journal remains necessary. It preserves exact requests, intent status, returned signatures, high-water information, and enough audit evidence to reproduce or reject a retried request. It is not authoritative for rollback freshness because a complete old copy can be restored.

### 3.2 Independent witness

The witness must be separately administered from the validator host and must provide:

- authenticated signer and chain identity binding;
- durable, linearizable reads and serializable compare-and-swap transactions;
- a strictly monotonic generation per enrollment identity;
- authenticated freshness: every response includes a verifiable witness signature over the full state, not merely a deterministic receipt identifier;
- durable idempotency for a repeated `requestId`;
- rejection of stale generations, conflicting request digests, identity changes, and sequence gaps;
- an audit trail and a documented backup/restore model that cannot silently roll back the authority state;
- multi-host fencing so two signer processes cannot independently advance one identity.

A database transaction, consensus service, or hardware-backed monotonic primitive may implement this contract, but the chosen backend requires its own threat model and independent review. A local JSON file, atomic rename, fsync, local timestamp, or second copy on the same host does not satisfy it.

### 3.3 Chain and node safety state

The chain must be replay-verified from a trusted checkpoint or genesis under the expected chain ID and consensus rules. A chain tip read from a local metadata file is not sufficient. The node safety journal and signer journal must both be parsed canonically and validated in full before reconciliation.

## 4. State machine

The signer process starts in `QUARANTINED`. It cannot sign from that state.

```mermaid
stateDiagram-v2
    [*] --> QUARANTINED
    QUARANTINED --> RECONCILING: startup / explicit recovery
    RECONCILING --> READY: all four facts agree; receipt persisted
    RECONCILING --> HALTED: mismatch, missing evidence, or invalid proof
    READY --> PREPARING: validated request accepted
    PREPARING --> READY: request safely rejected before witness reservation
    PREPARING --> RESERVED: witness CAS committed and receipt verified
    RESERVED --> SIGNING: local intent + witness receipt durable
    SIGNING --> COMMITTING: signature produced
    COMMITTING --> READY: signature and journal generation durably committed
    RESERVED --> RECOVERY_REQUIRED: timeout, crash, or ambiguous result
    SIGNING --> RECOVERY_REQUIRED: timeout, crash, or ambiguous result
    COMMITTING --> RECOVERY_REQUIRED: persistence outcome ambiguous
    RECOVERY_REQUIRED --> RECONCILING: restart or explicit recovery
    READY --> HALTED: journal I/O failure, witness freshness loss, or invariant violation
    HALTED --> [*]
```

`HALTED` is terminal for the current process. Recovery requires an explicit operator procedure; no automatic journal deletion, truncation, reset, key reuse, or adoption of whichever state appears newest is permitted.

## 5. Startup reconciliation protocol

Startup must complete the following steps before opening any signing capability:

1. **Quarantine:** disable signer RPC signing methods and consensus vote/proposal emission. Read-only diagnostics may remain available.
2. **Verify chain:** replay-verify the chain to the latest locally accepted canonical tip. Verify chain ID, consensus version, validator-set identity/weight at the relevant height, and the committed block hash. A chain that is behind or conflicts with an authenticated checkpoint is not silently adopted.
3. **Verify node journal:** open without following symlinks; verify file identity after open; read with a protocol-derived bound; validate canonical encoding, schema, every retained vote/proposal/lock/polka, and the committed anchor against replay-verified chain evidence.
4. **Verify signer journal:** perform the same safe-open and bounded-read process; validate every record, tuple uniqueness, request digest, signature/preimage binding, high-water floor, enrollment identity, and checkpoint chain.
5. **Read witness:** request a fresh authenticated witness state for the exact chain and validator identity. Verify its signature, enrollment ID, generation, previous digest, current digest, high-water floor, and pending request (if any). A timeout or unauthenticated/stale response blocks startup.
6. **Compare:** prove that local signer history is complete through the witness generation, that the node safety journal does not authorize a conflicting or lower tuple, and that both agree with the replay-verified chain. A higher local generation than the witness, lower local generation, digest mismatch, missing history, or ambiguous pending request requires explicit recovery and blocks signing.
7. **Persist receipt:** persist the exact authenticated reconciliation receipt and fsync the file and containing directory using the platform's documented durability sequence. Reopen and verify it.
8. **Enable:** only after all checks pass may the signer transition to `READY`. The receipt is bound to the current chain tip, node-journal digest, signer-journal digest, witness generation, enrollment ID, and software/protocol version. Any later change to one of those values invalidates the receipt and returns the process to quarantine.

A reconciliation receipt is evidence of a successful comparison, not a substitute for the underlying journals or witness.

## 6. Signing transaction and ambiguous outcomes

A signing request follows this order. Each transition is durable and idempotent.

1. Validate the canonical request, validator authorization, height/round/operation, and consensus state. Reject requests below the signer's high-water floor or conflicting with an existing tuple.
2. Append a local `INTENT` record containing the exact canonical message and request ID. Fsync the journal and containing directory. No private-key operation has occurred yet.
3. Submit a witness compare-and-swap request containing the expected generation, previous journal digest, new journal digest, new high-water floor, and request ID. The witness atomically reserves the request and advances its generation. A conflicting request for the same tuple is rejected.
4. Verify the independently signed witness receipt. Persist the receipt with the local intent and fsync. Do not proceed if the witness response is missing, stale, invalid, or ambiguous.
5. Invoke the private key only after the local intent and authenticated witness reservation are both durable. The signer must sign only the exact message bound to the reservation.
6. Persist the signature and final record, fsync, then publish the response. The witness reservation is not released merely because the response was lost.
7. On a retry, the same request ID may retrieve or complete the same reserved operation. A different message for that tuple must remain rejected permanently.

### 6.1 Crash and timeout handling

| Failure point | Required recovery |
| --- | --- |
| Before local intent is durable | No signing occurred; retry may start normally after revalidation. |
| After intent, before witness CAS | Keep the intent. Retry the same request or explicitly abort only if the witness proves no reservation exists and no key operation occurred. |
| Witness CAS committed, response lost | Query by the same request ID and expected generation. Do not submit a different request or advance the tuple. |
| Receipt verified, local receipt persistence uncertain | Remain unavailable. Re-read and verify the local journal; retrieve the same witness receipt idempotently. |
| After durable reservation, before private-key use | Complete only the same reserved request, or enter a reviewed cancellation protocol that preserves the tuple as consumed. |
| Private-key operation may have happened, signature persistence uncertain | Treat the outcome as signed/unknown. Reproduce or retrieve only the same message/signature; never authorize a conflicting message. |
| Signature persisted, response lost | Return the already persisted result for the same request ID. |
| Witness unavailable or freshness cannot be verified | Stop signing. Never fall back to local-only mode. |
| Disk full, fsync/rename failure, journal corruption | Stop signing; preserve files and diagnostics. No memory-only continuation. |

The witness transaction must be idempotent by request ID and must retain enough outcome information to resolve an uncertain response. A timeout is an unknown outcome, not a rollback signal.

## 7. Enrollment and identity lifecycle

First enrollment is a ceremony, not an implicit consequence of a missing local file.

- Enrollment binds chain ID, validator public key, enrollment ID, witness identity, and the approved signer software/protocol version.
- The witness stores a signed enrollment record and initial generation. The local signer persists the matching enrollment receipt before becoming eligible to sign.
- If the local journal is absent after enrollment, startup must classify it as deletion/rollback and halt. It must not create an empty journal automatically.
- Key rotation creates a new authorized identity and explicit transition record. It must not erase the prior identity's high-water evidence.
- Revocation, validator removal, or chain migration must follow separately approved governance and consensus rules. This document does not authorize any roster or Genesis changes.

## 8. Bounded storage: separate prerequisite

This protocol does **not** authorize adding an arbitrary byte cap. Before bounded reads or checkpoint compaction are implemented, the protocol owners must approve enforceable maxima for validator cardinality, canonical validator identity, block and transaction encodings, evidence and proof sizes, vote/proposal/polka/certificate encodings, retained lock payloads, signer records, checkpoint metadata, and supported retention windows.

The resulting maximum must be derived from the complete worst-case serialized state, including nested and repeated evidence, not inferred from an HTTP request-body limit or a benchmark. Both journal loaders must then use descriptor-based bounded reads that detect concurrent in-place growth. Tests must cover exact maximum, maximum plus one, growth during read, symlink/path replacement, malformed UTF-8/JSON, and fail-closed behavior. Until these maxima are approved, retain complete history, monitor storage, and halt signing on exhaustion.

## 9. Recovery policy

Recovery is not “pick the newest file.” It is an authenticated reconciliation procedure:

- preserve all local journal generations and witness responses as forensic evidence;
- verify the chain independently;
- obtain the witness's authenticated current state and audit history;
- prove that every local signer record through the witness generation is present and valid;
- prove that no key operation could have occurred outside the reserved request set;
- resolve pending requests only by the exact request ID and message;
- require two-person operator approval for any exceptional recovery that changes identity, trust roots, or enrollment;
- if completeness cannot be proven, retire the key and enroll a new identity under separately approved governance. Never reuse a key whose anti-equivocation history is uncertain.

## 10. Required implementation and review gates

Implementation is blocked until the following are concrete and testable:

1. Versioned canonical schemas for witness requests, receipts, enrollment, journal generations, and reconciliation receipts.
2. An independently administered witness backend with documented linearizability, durable transactions, authenticated freshness, backup/restore, multi-host fencing, and key rotation.
3. A threat model for compromise of validator host, witness host, transport, trust roots, backup media, and operator credentials.
4. A crash-state model covering every persistence boundary in Sections 5 and 6.
5. Bounded journal reads based on approved protocol-derived maxima; no guessed limits.
6. Deterministic tests for replay, duplicate requests, conflicting requests, stale generations, lost responses, disk-full/fsync failures, process kill at every boundary, multi-process races, stale snapshot restore, witness outage, and chain/journal disagreement.
7. Independent consensus and security review, plus backup/restore and operator drills.

## 11. Non-goals and safety boundary

This proposal does not implement or activate a witness, change signer or consensus runtime code, prune history, migrate old journals, alter validator membership, change consensus thresholds, set block/transaction limits, change Genesis, activate Mainnet, alter token economics, enable an EVM bridge, or claim post-quantum consensus activation. It is a reviewable protocol specification only.


## 12. Canonical digest scope and receipt ordering (normative clarification)

This section resolves an ambiguity in the transaction description above and takes precedence over any broader reading of `journalDigest` or “new journal digest”.

- The digest sent in the witness CAS is the **reservation digest**, not a digest of the mutable journal file after every later write. It is computed from one immutable, versioned, domain-separated canonical reservation record containing: chain ID, validator identity, enrollment ID, expected and next witness generation, signing tuple, request ID, exact canonical message digest, and resulting high-water floor.
- The local `INTENT` record must contain that exact canonical reservation record before the CAS. The witness stores and signs the reservation digest and the CAS result. A retry with the same request ID must reproduce the same reservation digest; a different request for the same tuple must fail.
- The witness receipt is stored as a separate immutable journal entry or detached receipt object linked to the reservation digest. **The receipt bytes are not included in the reservation digest they authenticate.** This prevents a self-referential digest and makes the “persist receipt after CAS” ordering well-defined.
- The eventual signature/result is a separate immutable outcome record linked to the same request ID and reservation digest. It does not rewrite the reservation or permit a second reservation for that tuple. Recovery treats a missing or uncertain outcome as pending/unknown and may complete only that exact request.
- For startup reconciliation, the signer reconstructs each reservation digest from its immutable intent record and verifies the witness-signed receipt for every generation. It separately validates any outcome records and computes a distinct full local-journal digest for the reconciliation receipt. The witness's current generation/digest anchors the reservation history; it is not asserted to equal a hash of the entire mutable local journal file.
- The witness must retain enough authenticated reservation and outcome status to answer exact retries and ambiguous-result queries. Whether outcome records are also committed through a second witness transition is a protocol/schema decision that must be explicitly specified and reviewed before implementation; no implicit second CAS is assumed here.

Implementations must not use a digest that changes when the witness receipt or final signature is appended while claiming it is the digest already committed by the earlier CAS.
