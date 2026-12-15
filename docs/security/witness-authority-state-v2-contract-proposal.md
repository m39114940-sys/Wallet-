# Witness authority state protocol v2 — contract proposal

Status: design-only, draft for independent security review.
Base: main at 46c7e0e3721a475dcfb25a561a5cc420da6992d9.
Compatibility: v1 is frozen and remains verifiable as historical data.
Production status: disabled. This document does not authorize signing, key use, migration, or deployment.

## 1. Security objective

A v2 preflight must prove more than agreement among three Witness authorities. It must prove that the agreed owner and fence epochs equal the currently authorized ownership state and the key provider's enforced fence floor.

A quorum of authorities repeating the same stale epoch is not sufficient. Caller-supplied epoch integers are not an ownership proof. A wall-clock lease or timeout is not an ownership proof.

The acceptance predicate is conjunctive:

1. Three distinct, currently pinned Witness authorities sign the same operation-bound state.
2. Each statement binds the same ownership-control record digest and the same key-provider attestation digest.
3. The ownership-control record is valid under the separately pinned ownership-control trust set and is current for the validator/signer tuple.
4. The key-provider attestation is valid under the separately pinned key-provider trust set and proves its active fence floor is at least the expected fence epoch, for the same owner and signer identity.
5. The signer compares the exact expected owner/fence epochs and trust-set versions against locally configured, rollback-resistant policy state.
6. The actual key provider atomically enforces the fence and operation-ID idempotency at every private-key operation.

If any predicate cannot be established, fail closed and quarantine the affected validator/tuple.

## 2. Protocol separation and domain separation

Do not modify v1 payload fields, canonicalization, or signature domains. Continue to verify:
- `SNN-WITNESS-AUTHORITY-STATE-v1\n`
- `SNN-WITNESS-RECEIPT-v1\n`

V2 uses new independent domains:
- `SNN-WITNESS-OWNERSHIP-RECORD-v2\n`
- `SNN-WITNESS-KEY-FENCE-ATTESTATION-v2\n`
- `SNN-WITNESS-AUTHORITY-STATE-v2\n`
- `SNN-WITNESS-TRANSFER-ACK-v2\n`

Each signed object has a fixed, exact field set; unknown fields, duplicate JSON keys, invalid UTF-8, non-canonical bytes, unsupported numeric values, duplicate signer identities, and wrong domain prefixes are rejected. Canonical bytes must be frozen in language-neutral golden vectors before runtime code is accepted.

## 3. Ownership-control record

The ownership-control plane is logically separate from the Witness state quorum. It has its own trust set, key IDs, administrative ownership, revocation process, and rollback-resistant sequence store. It must not be a caller-supplied JSON object or an unsigned database row.

The signed ownership record v2 contains exactly:

- `protocol`: `SNN-WITNESS-OWNERSHIP-RECORD-v2`
- `chainId`
- `validatorPublicKey`
- `signerInstanceId`
- `ownerId`
- `ownerEpoch`: positive safe integer, strictly increasing on ownership transfer
- `fenceEpoch`: positive safe integer, strictly increasing on every ownership/fencing transition
- `transferId`: stable unique identifier; zero/initial enrollment uses an explicit genesis-enrollment identifier
- `authoritySetVersion`: exact Witness trust-set version authorized for this owner
- `keyProviderId`: exact key-provider identity authorized for this tuple
- `controlSequence`: positive monotonic sequence from the ownership-control store
- `previousRecordDigest`: null only for explicit initial enrollment; otherwise SHA-256 of prior canonical record bytes
- `recordDigest`: SHA-256 of this record's canonical bytes excluding this field
- `controlKeySetVersion`

The record is signed by the configured ownership-control threshold. The threshold and key set are policy configuration, not fields trusted merely because the record says so. The verifier rejects a record unless its chain, validator, signer instance, owner ID, epochs, transfer ID, authority-set version, provider ID, sequence, and predecessor digest match locally expected state.

The ownership-control trust set must be provisioned out-of-band and pinned by the signer. Its key rotation requires an explicit trust-set transition signed by the old threshold and new threshold, with monotonic versioning and anti-rollback persistence. Revocation blocks new records under a compromised key; it does not rewrite historical evidence. Unknown key IDs and ambiguous compromise windows quarantine the tuple.

The control plane must not be hosted under the same unrestricted credentials and database administration as all Witness authorities. Otherwise the independence claim is false.

## 4. Key-provider fence attestation

The key provider returns a signed, challenge-bound attestation containing exactly:

- `protocol`: `SNN-WITNESS-KEY-FENCE-ATTESTATION-v2`
- `keyProviderId`
- `keyId` and `keyProviderKeySetVersion`
- `challenge`: fresh 32-byte random challenge encoded as lowercase hex
- `chainId`, `validatorPublicKey`, `signerInstanceId`, `ownerId`
- `activeOwnerEpoch`
- `activeFenceEpoch`
- `operationId` and `requestDigest`
- `providerSequence`: strictly monotonic anti-rollback sequence
- `fenceEnforced`: literal true
- `idempotencyEnforced`: literal true
- `attestationDigest`: SHA-256 of canonical attestation bytes excluding this field

The signer verifies the provider signature using a separately pinned key-provider trust set, checks the fresh challenge, and requires exact identity and operation binding. It requires `activeOwnerEpoch === ownershipRecord.ownerEpoch` and `activeFenceEpoch === ownershipRecord.fenceEpoch`; a higher epoch is not silently accepted because it indicates an ownership transition that the signer has not reconciled. The provider sequence must exceed the last durably accepted sequence.

This attestation is a preflight observation, not a substitute for atomic enforcement. The provider's sign operation must independently compare the request epochs to its active fence floor inside the same critical section that authorizes key use. It must reject stale owner identity/epochs and must return the same result for an exact retry of an already accepted operation ID. Unknown outcomes must be queried/recovered by the same operation ID; never blindly invoke signing again.

If the existing key provider cannot produce a verifiable attestation or enforce those comparisons atomically, v2 preflight cannot authorize production signing.

## 5. Authority state statement v2

The authority state statement contains all v1 operation-binding and state fields, plus exactly:

- `ownerEpoch`
- `expectedFenceEpoch`
- `ownerId`
- `transferId`
- `ownershipRecordDigest`
- `controlKeySetVersion`
- `keyProviderId`
- `keyProviderAttestationDigest`
- `keyProviderSequence`

It retains `authoritySetVersion`, authority identity/key ID, challenge, chain/validator/signer identity, consensus height/round/operation type, operation ID, request digest, generation, journal digest, fence epoch, signer status, operation phase, result digest, statement sequence, audit checkpoint, and result code.

The v2 statement signature covers the exact canonical payload with the v2 domain separator. Each authority must read its own authoritative primary state and persist/allocate its statement sequence atomically. Its state must include the latest accepted ownership record digest and epochs, not merely an untrusted caller echo.

The authority rejects a request unless:
- the ownership record verifies under its pinned control trust set;
- the record is current and its control sequence/predecessor is consistent with the authority's durable history;
- owner/fence epochs and owner ID match its locally committed fence floor;
- the key-provider attestation verifies and is bound to the same challenge, operation, tuple, provider, and epochs;
- the operation tuple is not reserved for a conflicting request;
- the authority's own durable state is not stale, restored, or quarantined.

A statement must report the exact digests and epochs it verified. It must not sign a request merely because the caller supplied plausible epoch numbers.

## 6. Signer verification and quorum rules

The signer builds the expected context from locally pinned policy and authenticated ownership/provider evidence; it does not derive expected epochs from the responses being checked.

Before counting any Witness statement, the signer verifies:
1. exact v2 schema and canonical bytes;
2. authority-set membership, non-revoked key ID, and signature;
3. challenge, chain, validator, signer instance, consensus tuple, operation ID, and request digest;
4. ownership record signature, threshold, trust-set version, sequence, predecessor chain, and digest;
5. key-provider attestation signature, trust-set version, fresh challenge, provider sequence, and exact binding;
6. exact equality of owner ID, owner epoch, expected fence epoch, transfer ID, ownership-record digest, control-key-set version, provider ID, attestation digest, and provider sequence across all counted statements;
7. exact equality with the signer’s locally expected ownership record and provider fence state;
8. strictly increasing per-authority statement sequence, persisted atomically in rollback-resistant signer storage.

Three distinct authorities must agree on every safety-critical field and the full operation-state projection. Any duplicate authority, conflict, stale epoch, unknown key, missing sequence checkpoint, malformed signature, stale trust set, or mismatch rejects the quorum. A 3-of-4 majority cannot override a conflict that concerns the same validator/tuple or release a quarantined operation.

The signer must not accept a v1 state statement as a fallback for a v2 request. No downgrade, mixed-version quorum, or silent protocol negotiation is permitted.

## 7. Ownership transfer

A transfer is an explicit state transition, never a timeout-based lease expiry.

1. The ownership-control threshold authorizes a new record with strictly greater ownerEpoch and fenceEpoch and a new transferId.
2. The key provider atomically advances its fence floor and rejects all old-owner operations.
3. At least three independent authorities durably record the new record digest and epochs, then issue transfer acknowledgements under the transfer-ack v2 domain.
4. The signer verifies three distinct acknowledgements and a fresh provider attestation for the new owner/epochs.
5. Existing operation IDs remain recoverable. Ambiguous private-key outcomes remain quarantined and cannot be replaced with new operation IDs.
6. An authority restored from backup cannot vote until its sequence, fence floor, ownership record chain, and operation log are reconciled.

A partial reservation never expires automatically. No force-unlock, majority deletion, or manual lowering of an epoch is allowed.

## 8. Golden vector package

Before implementation, commit language-neutral fixtures with:
- deterministic Ed25519 test keys (test-only; never production keys);
- canonical ownership-record bytes, digest, and threshold signatures;
- canonical key-provider attestation bytes, digest, and signature;
- canonical authority-state-v2 bytes and signatures from four authorities;
- a valid 3-of-4 quorum and a valid 4-of-4 quorum;
- transfer record and three transfer acknowledgements;
- exact expected hashes, signatures, decoded fields, and error codes.

Required negative vectors:
- 3-of-4 authorities all sign the same stale ownerEpoch;
- 3-of-4 agree on stale fenceEpoch while provider attests a newer floor;
- ownership record signed by insufficient/unknown/revoked control keys;
- old ownership record replayed with a lower controlSequence;
- broken previousRecordDigest chain;
- provider attestation for another challenge, operation, request, signer, owner, or provider;
- provider sequence replay or rollback;
- key provider reports fenceEnforced=false or idempotencyEnforced=false;
- one authority reports a different owner/fence epoch or ownership-record digest;
- duplicate authority identity, duplicate key ID, revoked authority, mixed v1/v2 statements;
- malformed canonical bytes, unknown fields, duplicate JSON keys, invalid Unicode, integer overflow;
- partial reservation, crash after commit-before-response, key rotation, backup rollback, and ambiguous key invocation.

Golden fixtures must be consumed by at least two independent implementations or language runtimes before interoperability is claimed. Test-only private keys and fixed fixtures must be clearly isolated from production configuration.

## 9. Required tests and acceptance criteria

Unit tests:
- canonicalization and exact schema for each v2 object;
- signatures and domain separation;
- threshold verification and trust-set rotation/revocation;
- ownership chain continuity and anti-rollback sequence;
- provider challenge, identity, sequence, fence, and idempotency claims;
- stale owner/fence quorum rejection even when all three signatures are valid;
- cross-binding and downgrade rejection.

Integration tests:
- real PostgreSQL authority-local transactions for snapshot plus sequence allocation;
- independent ownership-control service and provider-attestation verifier;
- four independent authority instances and distinct durable stores;
- concurrent conflicting operations and owner transfer under load;
- crash between commit and response, restart, retry, key rotation, restore and reconciliation;
- provider fencing race: old signer attempts a key operation concurrently with transfer and must be rejected after the fence CAS linearizes.

End-to-end signer tests:
- no private-key call before intent quorum;
- no signature returned before result quorum;
- no blind re-sign after unknown provider outcome;
- stale ownership/provider evidence causes quarantine;
- all signer entry points and CLI lifecycle enforce the same guard.

No in-memory stub is acceptable as evidence for production durability, concurrency, anti-rollback, or crash recovery. Migrations must be additive, separately reviewed, tested for rollback, and must not rewrite existing v1 history.

## 10. Threat-model assumptions and limits

The 3-of-4 Witness quorum assumes at most one Byzantine authority for the operation and durable anti-rollback behavior from honest authorities. This does not protect against compromise of the ownership-control threshold, key-provider signing/enforcement boundary, signer host, or correlated administrative control of multiple authorities. Those are separate trust domains and require independent controls and review.

A signed statement proves who attested to bytes; it does not prove the underlying database was honest unless the authority's transaction and deployment controls are trusted. A key-provider attestation proves only the claims guaranteed by the provider implementation and its key boundary. Independent review and fault injection remain mandatory.

## 11. Release gates

Keep production signing disabled until:
- v2 golden vectors pass across independent implementations;
- ownership-control and key-provider trust roots, rotation, revocation, and anti-rollback are implemented and independently reviewed;
- authority-local durable PostgreSQL state and recovery pass fault injection;
- key-provider fencing and idempotency are proven at the actual private-key boundary;
- all signer/CLI paths enforce preflight, intent quorum, and result quorum;
- four genuinely independent administrative/storage/key/backup domains are demonstrated;
- exact-head CI, dependency scans, race tests, and independent security review pass.

This proposal is not runtime implementation, does not close Issues #206/#211/#216, does not authorize merging the v1 proposal, and does not authorize production signing, migrations, Genesis changes, consensus changes, or economic changes.
