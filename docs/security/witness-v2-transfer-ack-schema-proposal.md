# Witness v2 transfer acknowledgement schema — proposal

Status: proposed wire schema for independent review; not an approved protocol change.
Compatibility: additive v2-only object. Witness v1 bytes and domains remain unchanged.
Production status: disabled. This document does not authorize ownership transfer or private-key use.

## 1. Purpose and security boundary

A transfer acknowledgement is an authority's signed statement that it has durably installed and reconciled one exact ownership-control record for one validator/signer tuple. It is not a vote that can create ownership, does not replace the ownership-control threshold, and does not prove that the key provider enforced a fence.

The ownership-control record remains the source of the authorized new owner and epochs. The key provider remains responsible for atomically advancing and enforcing its fence floor. An acknowledgement is counted only after the signer independently verifies both sources.

## 2. Proposed exact payload schema

The signed payload contains exactly these fields:

- `protocol`: literal `SNN-WITNESS-TRANSFER-ACK-v2`
- `chainId`: non-empty chain identifier
- `validatorPublicKey`: canonical lowercase hex encoding of the validator public key
- `signerInstanceId`: stable signer instance identifier
- `authoritySetVersion`: pinned Witness authority-set version
- `authorityId`: identity of the acknowledging authority
- `authorityKeyId`: key ID used for this acknowledgement
- `transferId`: exact transfer identifier from the ownership-control record
- `ownershipRecordDigest`: SHA-256 digest of the canonical new ownership-control record
- `previousOwnershipRecordDigest`: digest of the immediately preceding ownership-control record; null only for the explicit initial-enrollment ceremony, which is not an ordinary transfer
- `oldOwnerId`: owner ID in the preceding record
- `newOwnerId`: owner ID in the new record
- `oldOwnerEpoch`: owner epoch in the preceding record
- `newOwnerEpoch`: strictly greater owner epoch in the new record
- `oldFenceEpoch`: fence epoch in the preceding record
- `newFenceEpoch`: strictly greater fence epoch in the new record
- `keyProviderId`: exact provider identity authorized by the new ownership record
- `keyProviderAttestationDigest`: digest of the fresh provider attestation proving the new owner/fence floor for this transfer
- `providerSequence`: provider sequence in that attestation
- `authorityControlSequence`: authority-local durable sequence for this transfer installation
- `operationLogHighWatermark`: highest contiguous, durably reconciled operation sequence for this validator/signer tuple
- `journalDigest`: digest of the authority's canonical reconciled operation-journal checkpoint
- `statementSequence`: strictly increasing per-authority signing sequence
- `issuedAtUnixMs`: non-negative safe integer informational timestamp; never used alone to establish freshness or authorize transfer
- `acknowledgementDigest`: SHA-256 digest of canonical payload bytes with this field omitted

No optional or extension fields are permitted in this version. Unknown fields, duplicate JSON keys, duplicate authority IDs, non-canonical bytes, invalid encodings, unsafe integers, and unsupported protocol identifiers are rejected.

## 3. Signature and encoding

- Domain separator: exact UTF-8 bytes `SNN-WITNESS-TRANSFER-ACK-v2\n`.
- Canonical JSON and Ed25519 rules are inherited from the Witness v2 encoding profile.
- Compute `acknowledgementDigest` over the canonical payload with that field omitted.
- Sign the domain separator followed by the canonical payload with `acknowledgementDigest` included.
- The envelope identifies the authority key ID and carries the Ed25519 signature; the signer resolves the key only through its locally pinned, non-revoked authority trust set.
- Test keys and fixtures are TEST-ONLY and must never be loaded by production configuration.

## 4. Preconditions for an authority to issue an acknowledgement

An authority must not issue an acknowledgement unless all conditions hold:

1. The new ownership-control record verifies under the separately pinned control trust set and its transition is the next valid record for this tuple.
2. The previous record digest, old owner, and old epochs match the authority's durable committed history.
3. The new owner and epochs are strictly monotonic and exactly match the new record.
4. The provider attestation verifies under the separately pinned provider trust set and is bound to this transfer, tuple, provider, owner, epochs, and fresh challenge.
5. The provider's active fence floor has advanced to the new fence epoch; a mere preflight claim is insufficient unless the provider contract guarantees the atomic transition has committed.
6. The authority has durably reconciled all known operation IDs and ambiguous outcomes. It must not erase or silently reassign an unresolved operation.
7. The authority's operation journal and sequence checkpoints are current, rollback-resistant, and committed before the acknowledgement is signed.
8. The authority has not detected conflicting authenticated ownership records or equivocation for this tuple.

If any condition is unknown, the authority remains quarantined and emits no acknowledgement.

## 5. Signer acceptance and quorum

The signer accepts a transfer only if it verifies:

- the new ownership record and its control threshold independently of the acknowledgement quorum;
- the provider attestation and current provider trust/version independently;
- at least three acknowledgements from three distinct currently pinned authorities in the exact authorized authority set;
- every acknowledgement's signature, canonical bytes, authority key, schema, transfer ID, ownership-record digest, previous digest, old/new owner IDs, epochs, provider ID, attestation digest, and provider sequence;
- strict monotonicity of old/new owner and fence epochs against the signer's own rollback-resistant state;
- per-authority statement sequence and control sequence anti-rollback;
- operation-log reconciliation policy for all in-flight operation IDs.

A 3-of-4 acknowledgement quorum cannot override a mismatch with the locally authorized ownership record or provider fence. A fourth authenticated acknowledgement that conflicts on a safety-critical transfer field causes rejection and quarantine rather than majority resolution.

The signer persists the accepted transfer record, acknowledgement digests, sequence high-water marks, and provider fence evidence atomically before enabling any operation under the new owner. If atomic persistence is unavailable, it remains quarantined.

## 6. Failure and recovery behavior

- Missing acknowledgement: transfer remains pending; no timeout-based unlock.
- Duplicate authority: reject the quorum.
- Stale old/new epoch or predecessor digest: reject and quarantine.
- Provider sequence rollback or stale fence: reject and quarantine.
- Conflicting authenticated acknowledgements: preserve evidence and quarantine.
- Authority restored from backup with a lower journal or sequence watermark: it cannot acknowledge until independently reconciled.
- Crash after durable transfer commit but before response: recover the exact same transfer ID and acknowledgement bytes/result; do not create a new transfer ID to bypass uncertainty.
- Unknown provider outcome: retain the original operation/transfer identity and query/reconcile; never blindly repeat key use.

## 7. Required golden vectors and tests

Positive fixtures:

- valid transfer from owner A to owner B with strictly increasing owner and fence epochs;
- three distinct valid acknowledgements (3-of-4);
- four distinct valid acknowledgements (4-of-4);
- exact replay of an already committed acknowledgement where replay semantics permit it.

Negative fixtures:

- old/new owner ID mismatch;
- stale or non-increasing owner/fence epochs;
- incorrect previous ownership-record digest;
- wrong transfer ID or ownership-record digest;
- wrong provider ID, attestation digest, or provider sequence;
- duplicate authority ID or duplicate authority key ID;
- revoked/unknown authority key;
- stale authority sequence or control sequence;
- operation-log watermark rollback;
- authenticated fourth acknowledgement with conflicting journal digest;
- malformed canonical bytes, duplicate keys, unknown fields, invalid Unicode, and unsafe integer;
- provider fence not advanced or provider evidence bound to a different challenge/tuple.

Each negative fixture must be internally canonical, have a recomputed digest, and carry a valid test signature when the intended rejection reason is a semantic/trust-context mismatch. Tests must distinguish malformed bytes from validly signed but unauthorized statements.

## 8. Open decisions before adoption

Independent reviewers must decide:

- whether `issuedAtUnixMs` should be retained as informational metadata or omitted entirely;
- the exact definition and encoding of `operationLogHighWatermark` and `journalDigest`;
- whether acknowledgements bind a specific provider attestation challenge or a transfer-specific provider transition receipt;
- whether initial enrollment uses a separate object rather than the null predecessor exception;
- the operational independence and trust ceremony for authority/control/provider key sets;
- cross-language golden-vector format and independent implementation requirements.

Until these decisions are approved, this schema is a review proposal only. It does not authorize implementing production transfer, migrations, signer integration, Genesis changes, or key operations.
