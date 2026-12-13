# Witness authority-signed receipt format (protocol proposal)

Date: 2026-12-12  
Status: **partial verifier implementation on the security branch; not integrated into the signer/client/service, not activated, and not a consensus change**  
Related: Issue #206; PR #218; independent quorum profile.

## 1. Security requirement

The current `receiptId` is an unkeyed SHA-256 digest. It detects accidental field changes only when the expected digest is independently trusted; it does not authenticate the Witness that created the receipt. A compromised Witness process can alter fields and recompute the digest.

The protocol must use an Ed25519 signature produced by an authority-specific private key held outside PostgreSQL and outside the general-purpose Witness application host. The signer must verify the signature using a pinned authority public key and verify every receipt field against the exact outstanding operation.

## 2. Canonical signed payload

Use RFC 8785 JSON Canonicalization Scheme (JCS) for the payload. Reject duplicate JSON keys, non-canonical encodings where canonical wire encoding is required, unknown critical fields, invalid UTF-8, unsafe numeric values, and malformed identifiers.

The signature input is the UTF-8 byte sequence:

`SNN-WITNESS-RECEIPT-v1\n` followed by the JCS-encoded payload bytes.

The fixed domain separator prevents a valid signature for another protocol or message class from being replayed as a Witness receipt.

Payload fields (all required unless explicitly versioned otherwise):
- `protocol`: exact string `SNN-WITNESS-RECEIPT-v1`;
- `authoritySetVersion`: positive safe integer;
- `authorityId`: stable identifier pinned in the signer's authority set;
- `authorityKeyId`: stable key identifier pinned to that authority;
- `chainId`: exact Genesis chain identifier;
- `validatorPublicKey`: lowercase 32-byte Ed25519 public key hex;
- `signerInstanceId`: provisioned signer instance identifier;
- `operationType`: `ENROLL`, `INTENT`, `SIGNATURE_RESULT`, or a future explicitly versioned type;
- `operationId`: caller-generated cryptographically random identifier, at least 128 bits;
- `requestDigest`: lowercase SHA-256 digest of the canonical complete request;
- `previousGeneration`: null only for enrollment, otherwise non-negative safe integer;
- `resultingGeneration`: non-negative safe integer;
- `previousJournalDigest`: null only for enrollment, otherwise 32-byte lowercase hex;
- `resultingJournalDigest`: 32-byte lowercase hex;
- `fenceEpoch`: positive safe integer;
- `terminalStatus`: `COMMITTED` or `REJECTED`;
- `resultCode`: stable, bounded protocol result code;
- `auditCheckpoint`: deterministic authority-local audit hash-chain head, encoded as `sha256:<64 lowercase hex>`; it is signed by that authority and checked against the signer's per-authority rollback-resistant checkpoint. It is not expected to match other authorities.

The wire envelope contains exactly:
- `payload`: the payload object above;
- `signature`: lowercase hex Ed25519 signature over the domain-separated canonical payload.

Do not place the signature inside the signed payload. Do not treat a hash, TLS certificate fingerprint, mTLS session, or database row as a substitute for this authority signature.

## 3. Signer verification

Before counting an authority response toward quorum, the signer must:

1. Parse and schema-validate the envelope with strict bounds.
2. Resolve `authorityId` and `authorityKeyId` in the locally pinned, versioned authority set.
3. Reject unknown, revoked, duplicate, or stale authority identities.
4. Canonicalize the payload using the specified JCS implementation.
5. Verify the Ed25519 signature over the exact domain-separated bytes.
6. Match every identity, operation, request digest, generation, journal digest, and fencing field against the signer's durable outstanding operation.
7. Ensure the authority set version is the expected active version and cannot be rolled back.
8. Count at most one response per authority ID, regardless of endpoints, IPs, TLS certificates, or aliases.

A valid signature proves that the corresponding authority key signed the payload. It does not prove the authority's database is honest; that is why the signer requires an independent quorum and why authority keys and operators must be independent.

## 4. Authority key custody

- Keep each authority private key in a separately administered HSM or equivalent isolated signing service.
- Do not store private signing keys in PostgreSQL, backups, source code, container images, environment files, or application logs.
- Restrict the authority signer so it signs only validated protocol receipts for its own authority ID and current state transition.
- Separate database administrator, Witness application operator, authority key custodian, and signer operator roles.
- Record key creation, activation, rotation, revocation, and signing events in an independent audit domain.
- If a key is suspected compromised, quarantine that authority and halt signer operations unless the remaining valid quorum still satisfies the approved fault model.

## 5. Authority-set lifecycle

The authority set must be provisioned through a separate authenticated governance ceremony and pinned by each signer. A set update must be signed by the currently trusted governance threshold and include:
- monotonically increasing set version;
- previous set digest;
- new authority IDs, public keys, and key IDs;
- operator/security-domain identity for each authority;
- activation height/time policy;
- revocations and replacement mapping;
- protocol version and expiry policy.

The signer persists the highest accepted set version and digest in rollback-protected local state. It must reject a lower version, a conflicting set at the same version, an unsigned update, or an update that does not meet the governance threshold. Rotation must not silently reset operation generations or terminal tombstones.

## 6. Quorum matching

A 3-of-4 quorum is counted only when three distinct authorities sign receipts with identical values for all operation-critical fields:
- protocol and authority-set version;
- chain, validator, signer instance;
- operation type, operation ID, request digest;
- previous/resulting generation and journal digest;
- fencing epoch;
- terminal status and result code.

Authority-specific fields such as authority ID, key ID, and audit checkpoint naturally differ. The signer must enforce monotonic checkpoint progression separately for each authority and fail closed on rollback or equivocation. Any disagreement on operation-critical fields is a conflict, not a majority vote over arbitrary values. The signer fails closed and records the evidence for operator review.

## 7. Required test vectors and negative tests

- Known-good Ed25519 payload/signature vectors verified by at least two independent implementations.
- Changed payload field with unchanged signature.
- Recomputed unkeyed receipt hash without valid authority signature.
- Signature from unknown, revoked, or wrong authority key.
- Duplicate authority ID returned from multiple endpoints.
- Same authority ID with different key IDs.
- Wrong domain separator, protocol version, or authority-set version.
- Non-canonical JSON, duplicate keys, invalid UTF-8, oversized payload, unsafe integers.
- Correct signature but wrong operation ID, request digest, signer instance, generation, digest, or fence.
- Old but correctly signed receipt replayed after a later generation.
- Authority-set rollback, same-version equivocation, and revoked-key replay.
- Three receipts where one differs on an operation-critical field.

## 8. Current implementation boundary

The branch now contains `node/witness-authority-receipts.js` and
`tests/witness-authority-receipts.test.js`. The verifier:

- accepts exactly four pinned authority entries and requires three distinct valid signatures;
- verifies Ed25519 signatures over the domain-separated payload;
- rejects unknown/revoked/duplicate authority identities and reused keys in the pinned set;
- binds every operation-critical field to caller-supplied expected values, including the result digest;\n- requires `resultDigest` to be null for enrollment/intent and a SHA-256 digest for signature-result receipts;
- rejects inconsistent generations, malformed payload fields, unsafe numeric values, and invalid Unicode in both values and object keys;
- enforces exact top-level authority-set and authority-entry schemas;
- has negative tests for unknown authorities, wrong key IDs, malformed signatures, and positive coverage for both 3-of-4 and 4-of-4 quorums.

The payload serializer is deliberately restricted to the receipt schema's JSON types
(strings, null, booleans, and safe integers). It sorts object keys and uses ECMAScript
JSON string/number serialization. It is intended to match the schema's RFC 8785 JCS
subset; it has **not** yet been cross-checked against an independent JCS implementation
or published interoperability vectors.

The PostgreSQL adapter now derives the result digest from the exact signature bytes and requires the signed `SIGNATURE_RESULT` quorum to bind that digest. The signer must still verify the result receipts against the same operation before releasing a signature.\n\nThis is a verification primitive, not an end-to-end authorization path. The current
remote Witness client still accepts the legacy unkeyed `receiptId`; the HTTPS service
does not issue signed authority envelopes; the CLI does not load/pin this authority set;
and `ValidatorSignerJournal.signOne()` does not call this verifier. Therefore this
code does not currently protect any production signing operation. The verifier tests
must pass in CI, receive independent crypto review, and be integrated with the durable
operation ledger before any activation.

## 9. Release gate

This format is not implemented by the current client/service. No production key custody, authority-set governance, or signature-verification path is established. Do not enable the proposed quorum or production signing until the format is reviewed, implemented, tested with independent vectors, and integrated into every signer entry point.
