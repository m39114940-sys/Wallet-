# Witness v2 encoding and signature profile — proposal

Status: design-only companion to `witness-authority-state-v2-contract-proposal.md`.
This profile makes the byte-level choices explicit; it does not implement or enable signing.

## 1. Cryptographic profile

- Hash: SHA-256; encode digests as exactly 64 lowercase hexadecimal characters.
- Signatures: Ed25519; encode signatures as exactly 128 lowercase hexadecimal characters.
- Public keys: raw 32-byte Ed25519 keys, encoded as exactly 64 lowercase hexadecimal characters.
- All signed bytes are UTF-8 with no byte-order mark.
- Each object uses only its own v2 domain separator, followed immediately by its canonical payload bytes. No NUL, length prefix, newline, or other separator is added beyond the literal domain string specified by the protocol.
- Hash a record's canonical payload bytes with its digest field omitted. Sign the same canonical payload bytes with the digest field included, after the digest has been computed. This avoids a self-referential digest while ensuring the signature authenticates the digest.

## 2. Canonical JSON profile

V2 canonical payloads use this restricted JSON profile:

1. The top-level value is an object with an exact, versioned field set.
2. Object member names are sorted by JavaScript-compatible UTF-16 code-unit order (the same ordering as ECMAScript `Array.prototype.sort()` on strings).
3. Arrays preserve their declared order. For signature lists, order is ascending by the ASCII `keyId` bytes.
4. Strings use ECMAScript `JSON.stringify` escaping and are encoded as UTF-8. Reject unpaired UTF-16 surrogates and invalid UTF-8 input.
5. Numbers are safe integers only: `Number.isSafeInteger(value)`. No fractions, exponent notation, NaN, infinities, negative zero, or values outside the safe-integer range.
6. Booleans and null are permitted only for fields whose schema explicitly allows them.
7. Reject undefined, byte arrays, dates, custom prototypes, nested values not explicitly allowed by the schema, and unknown fields.
8. A verifier MUST parse the original bytes with duplicate-object-member detection before canonicalization. A normal JSON parse that silently keeps the last duplicate key is insufficient.
9. A verifier MUST compare the received payload bytes with the canonical re-encoding byte-for-byte. Parsing and then verifying a signature over a newly canonicalized object is not enough to establish that the transmitted representation was canonical.

The implementation must freeze test vectors for escaping, non-ASCII keys, supplementary Unicode characters, integer boundaries, null handling, arrays, and duplicate-key rejection. Cross-language implementations must reproduce identical bytes.

## 3. Threshold signature envelope

Ownership-control threshold signatures are a list of individual Ed25519 signatures; there is no aggregate-signature scheme in v2.

The ownership-control trust configuration pins:
- a monotonically versioned set of unique `keyId` and public-key pairs;
- a threshold integer `m`, where `1 <= m <= n`;
- revoked-key state and the effective control-set version;
- the allowed protocol domain and validator/signer scope.

The signed envelope has exactly:
- `protocol`: the relevant v2 protocol identifier;
- `payload`: the exact typed payload object;
- `signatures`: an array of exactly `m` or more entries, each containing exactly `keyId` and `signature`.

Each signature is Ed25519 over the domain separator plus the canonical payload bytes. Signers must be distinct, configured, non-revoked, and listed in strictly ascending `keyId` order. Duplicate key IDs, duplicate public keys in the trust set, unknown keys, revoked keys, invalid signatures, or fewer than `m` valid signatures reject the envelope. The threshold and trust set are taken from locally pinned configuration, never from the envelope.

Witness authority-state statements remain individually signed by one authority key each. The 3-of-4 quorum is a set of three distinct valid statements, not a threshold signature over a concatenated payload.

## 4. Digest and chain rules

- `recordDigest`, `attestationDigest`, and all predecessor digests are SHA-256 over the canonical payload bytes with the current object's digest field omitted.
- The predecessor digest references the prior record's computed digest, not its signature envelope bytes.
- A record's control sequence is strictly greater than the prior accepted sequence for the same chain/validator/signer tuple.
- The first record is accepted only under a separately configured initial-enrollment policy. A null predecessor is not by itself proof of initial enrollment.
- Trust-set changes are separately signed transition objects with old-set and new-set authorization, monotonic version numbers, and rollback-resistant local checkpoints.

## 5. Golden vector fixture layout

The fixture package should use one JSON file per object family and a manifest that records:
- vector identifier and expected accept/reject result;
- protocol/domain identifier;
- exact canonical payload UTF-8 bytes (hex);
- computed SHA-256 digest;
- public keys, key IDs, and signatures;
- threshold configuration version and threshold;
- exact expected verifier error code for negative cases.

Fixture private keys must be deterministic test-only seeds generated for this suite and must never be loaded by production configuration. The vector generator must be deterministic, checked into the repository, and independently reproduced by a second implementation before the fixtures are treated as interoperability evidence.

## 6. Open decisions before implementation

- Independent reviewers must approve this canonicalization profile and the threshold-envelope schema.
- The ownership-control initial-enrollment root and trust-set transition ceremony must be specified operationally.
- The key-provider attestation signing key, rotation, revocation, and rollback-resistant provider sequence store must be specified.
- The protocol must define whether a valid fourth authority statement that conflicts with an otherwise valid 3-of-4 quorum is always fatal; the recommended policy is fail closed and quarantine on any authenticated equivocation for the same operation tuple.
- The production parser must expose raw-byte duplicate-key detection; standard `JSON.parse` alone does not satisfy this requirement.

No implementation, database migration, signer integration, production key operation, or activation is authorized by this document.
