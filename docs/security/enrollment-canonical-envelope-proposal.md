# Enrollment and Key-Rotation Canonical Envelope Proposal

**Status:** proposal for review only; no encoding selected or activated  
**Parent:** PR #139, head `25ea1841441c27e2b49b23ab839a189d6d1f95c0`  
**Scope:** new validator identities and future key rotations only  
**Compatibility rule:** existing consensus signing bytes, block hashes, validator membership, and legacy validator behavior remain unchanged.

## 1. Purpose and decision boundary

The enrollment contract requires Node.js and Java implementations to derive identical proof-of-possession challenge bytes and reject the same malformed requests. This document proposes a strict, versioned envelope candidate and compares alternatives. It does **not** select a final wire format, hash, signature suite, expiry policy, activation boundary, or production registry.

No production private key may be used to generate these vectors. No consensus/runtime module may import this proposal.

## 2. Security invariants

Any eventual encoding MUST satisfy all of the following:

1. Domain separation between enrollment, rotation, and any consensus signing operation.
2. Explicit schema version and cryptographic suite identifier.
3. Chain and network binding; a valid proof on one chain/network must not replay on another.
4. Validator identity and unique enrollment nonce binding.
5. Operation binding (`ENROLL` versus `ROTATE`) and proposed key epoch binding.
6. Complete key-set binding, including algorithm identifiers and exact public-key fingerprints.
7. One challenge digest shared by every required key proof in a hybrid key set.
8. Deterministic byte representation across supported runtimes.
9. Strict rejection of duplicate, unknown, missing, reordered, malformed, oversized, or non-canonical fields.
10. Exact retries are byte-identical; semantically similar but byte-different requests are not silently normalized into the same request.
11. No local timestamp alone may establish freshness or prevent rollback.
12. Failure to parse, verify, or establish freshness blocks activation/rotation/signing.

## 3. Candidate envelope: fixed-order TLV

A fixed-order binary TLV envelope is a candidate because the repository already contains an isolated strict TLV implementation in `node/hybrid-validator-envelope.js`. Reuse of its *design approach* does not imply reusing its consensus payload, magic bytes, domain, or wire schema.

### 3.1 Proposed outer framing

| Element | Candidate rule |
|---|---|
| Magic | Four ASCII bytes `SNNE` (proposal only) |
| Version | Unsigned 8-bit integer; initial candidate value 1 |
| Fields | Fixed ascending one-byte tags, each followed by unsigned 16-bit big-endian length and raw value |
| Field order | Exact ascending tag order; no duplicates |
| Unknown tags | Reject for version 1 |
| Missing required tags | Reject |
| Trailing bytes | Reject |
| Total size | Hard maximum 16 KiB for the request envelope; exact lower limits set per field |
| Integers | Fixed-width unsigned big-endian; no variable-length or leading-zero alternatives |
| Text | Strict UTF-8; reject malformed UTF-8 and disallowed characters; no implicit Unicode normalization |
| Hashes/fingerprints | Fixed 32-byte values; lowercase hexadecimal is only a textual display form, not wire encoding |

The exact magic, size limit, tags, and widths remain reviewable proposal parameters. They are not protocol constants yet.

### 3.2 Candidate field registry

| Tag | Field | Candidate representation | Required |
|---:|---|---|---|
| 1 | Domain | ASCII `SNN-VALIDATOR-ENROLLMENT` or `SNN-VALIDATOR-ROTATION` | Yes |
| 2 | Schema version | u16 big-endian | Yes |
| 3 | Chain ID | 1–128 UTF-8 bytes, constrained token syntax | Yes |
| 4 | Network ID | 1–64 UTF-8 bytes, constrained token syntax | Yes |
| 5 | Validator ID | 32 bytes | Yes |
| 6 | Operation | one byte: 1 enroll, 2 rotate | Yes |
| 7 | Enrollment nonce | 32 bytes, generated uniquely by approved enrollment authority | Yes |
| 8 | Proposed key epoch | u64 big-endian; epoch 1 for a genuinely new identity, exact next epoch for rotation | Yes |
| 9 | Suite ID | bounded ASCII token, versioned | Yes |
| 10 | Key count | u8; exact count allowed by suite | Yes |
| 11 | Key-set encoding | nested fixed-order records: algorithm ID, public-key encoding version, key length, public key bytes, 32-byte fingerprint | Yes |
| 12 | Challenge context | bounded opaque bytes issued by approved freshness/authorization service; semantics not yet selected | Policy-dependent |
| 13 | Expiry/freshness reference | opaque authenticated reference, not a local wall-clock timestamp | Policy-dependent |

For each nested key record, the decoder must reject duplicate algorithm IDs, duplicate fingerprints, unsorted records, unsupported algorithms, malformed public-key encodings, and a fingerprint that does not equal the digest specified by the eventual suite registry. The exact nested record layout and fingerprint hash remain open decisions.

### 3.3 Challenge and proof binding

The proof-of-possession challenge is the exact canonical envelope bytes, or a domain-separated digest of those bytes under a separately approved hash suite. A verifier must never reconstruct a different challenge from parsed fields after receiving a proof.

Each algorithm signs the same challenge bytes with its own key. The verifier checks each proof independently against the public key and algorithm declared in the envelope. A successful Ed25519 proof cannot compensate for a failed ML-DSA proof, and vice versa.

The request ID, if introduced, must be derived from the complete canonical envelope plus the complete proof records and authorization context. It must not be confused with a consensus proposal hash, block hash, or consensus signature message.

## 4. Alternative encoding comparison

| Candidate | Advantages | Risks / obligations |
|---|---|---|
| Fixed-order TLV | Small, explicit field order and widths; easy to reject unknown/duplicate fields; resembles an existing isolated repository envelope | Requires careful independent decoder implementation; tag registry/version evolution must be governed |
| Strict canonical JSON | Readable and easy to inspect; mature parsers in Node and Java | Generic JSON is too permissive without a strict schema; number/string/Unicode/duplicate-key behavior differs between parsers; canonicalization profile must be exact |
| Deterministic CBOR | Compact typed data; established deterministic-encoding profiles | Must select and enforce one exact deterministic profile; parser behavior, duplicate map keys, tags, bignums, and canonical re-encoding need cross-runtime testing |

No option is universally safer by name alone. The decision must be based on independently tested encoders/decoders and the project's long-term compatibility needs.

## 5. Required Node.js / Java compatibility suite

Before the format is accepted, implement two independent encoders and decoders. They must not call a shared implementation or consume one runtime's output as the only expected oracle.

### Positive vectors

1. New enrollment with one supported key (only if the final suite permits a single-key profile).
2. New enrollment with the complete hybrid key set.
3. Key rotation from epoch N to exactly N+1.
4. Same logical input encoded independently in Node.js and Java yields byte-identical output.
5. Both runtimes decode the other's output to identical typed fields.
6. Encode-decode-encode preserves exact bytes.
7. Every golden vector records input fields, canonical envelope hex, challenge bytes/hash (once hash is selected), public keys, and proof bytes generated from deterministic test-only keys.

### Negative vectors

1. Wrong magic, unsupported version, wrong domain, wrong chain, or wrong network.
2. Missing required field, unknown field, duplicate tag, wrong tag order, trailing bytes, truncated length, or declared length beyond input.
3. Invalid UTF-8, forbidden characters, oversized strings, integer overflow, zero/invalid epoch, and non-canonical integer representation.
4. Duplicate or unsorted key records, duplicate fingerprints, unknown algorithm, wrong public-key length, and fingerprint mismatch.
5. Proof for a different nonce, chain, network, validator, operation, suite, epoch, or key fingerprint.
6. Only one proof valid in a hybrid key set.
7. Replayed enrollment nonce and repeated rotation transition.
8. Rotation to same, lower, or skipped epoch.
9. Changed key set or changed authorization context with an old proof.
10. Unsupported version must fail closed; it must not fall back to a legacy parser.

All rejection cases must assert stable error categories, not parser-specific exception text.

## 6. Hash, signature, and freshness decisions intentionally open

This proposal does not choose SHA-256, SHA-3, SHAKE, or another digest for fingerprints/request IDs. It does not select ML-DSA parameter sets or public-key encoding variants. It does not define an expiry clock or freshness witness protocol.

Those choices must be recorded in a versioned cryptographic suite registry and reviewed for domain separation, collision resistance, implementation support, key size, performance, and upgrade behavior. Freshness must come from an independently authenticated source; a timestamp included by the submitting validator is not sufficient.

## 7. Threat-model questions before approval

- Who is authorized to issue the enrollment nonce and freshness context?
- How is chain/network identity anchored so a malicious caller cannot invent a valid domain?
- Which organization or consensus mechanism authorizes membership independently of proof-of-possession?
- How are public-key fingerprints computed and globally reserved across active and retired identities?
- What authenticated evidence proves an identity is new rather than a legacy validator with restored state?
- Which independent trust domains operate the freshness witness, and what quorum/partition behavior is safe?
- How are revocation, emergency rotation, and recovery handled if the witness is unavailable?
- How will future algorithms and schema versions be introduced without ambiguous fallback?

Until these questions are answered, the envelope remains a design proposal.

## 8. Non-goals and safety gates

This work does not:
- modify `main`, Testnet, Mainnet, Genesis, validator membership, consensus messages, block hashing, or existing signature domains;
- activate ML-DSA or any post-quantum algorithm in consensus;
- enroll, rotate, or revoke a real validator;
- use production keys, persistent registry state, or a real witness;
- migrate legacy validators or infer a historical activation boundary;
- claim rollback resistance from a test snapshot or in-memory model.

Acceptance requires an explicit format decision, independent Node/Java implementations, shared positive and negative vectors, full CI, independent security review, and a separate activation proposal. Green CI alone does not authorize production use.


## 9. Review clarifications required before an encoding decision

An initial independent design review identified the following ambiguities. They are recorded as requirements for any future implementation; this addendum does not select TLV or activate a protocol.

1. **Outer version versus schema-version field:** the framing already contains an 8-bit version while tag 2 carries a 16-bit schema version. A decoder MUST reject any request where the two do not identify the same schema version. Alternatively, a later revision may remove one of these version indicators, but it must not leave two independently interpreted version values.
2. **Domain versus operation consistency:** tag 1 and tag 6 both encode the operation. The decoder MUST accept only the exact pairs `SNN-VALIDATOR-ENROLLMENT` + `ENROLL` and `SNN-VALIDATOR-ROTATION` + `ROTATE`; every cross-pair MUST be rejected before proof verification or state changes.
3. **Policy-dependent field presence:** tags 12 and 13 cannot remain informally optional at implementation time. A versioned suite/operation profile MUST state whether each is required, forbidden, or permitted, and every implementation MUST enforce the same profile. An activation or rotation profile that requires external freshness MUST reject absence, invalidity, expiry, or unverifiable provenance; local wall-clock time is never a substitute.
4. **Challenge representation:** “exact envelope bytes” and “domain-separated digest” are alternatives, not interchangeable runtime choices. The selected versioned suite MUST define exactly one challenge construction, including digest algorithm and domain bytes if a digest is used. Implementations MUST NOT negotiate or silently fall back between constructions.
5. **Request-ID framing:** if a request ID covers proof records and authorization context in addition to the envelope, their exact canonical encoding and field boundaries MUST also be specified. Concatenation without unambiguous length/domain framing is not acceptable. The request ID MUST use a domain distinct from consensus proposal IDs and block hashes.

These are pre-implementation contract requirements. They do not establish that an external witness, durable registry, signer gate, or production freshness mechanism exists.


## 10. Comparative decision assessment (no format selected)

The three candidates are assessed against the enrollment use case, not by popularity or implementation convenience alone.

| Criterion | Fixed-order TLV | Deterministic CBOR | Canonical JSON (JCS) |
|---|---|---|---|
| Typed binary keys/signatures | Natural byte strings and fixed-width integers | Natural byte strings and typed integers | Requires a textual encoding such as base64url/hex |
| Strict field order | Explicit schema order; decoder can reject any other order | Deterministic map/array profile must be specified and enforced | JCS canonicalizes object properties, but input duplicate members must be rejected before canonicalization |
| u64 values across Node/Java | Fixed 8-byte representation avoids JS Number precision if parsed as BigInt | Supports unsigned integer encodings, but JS libraries/API must preserve full u64 range | JSON numbers are unsafe for values beyond 2^53-1 in ordinary JS; decimal strings and strict grammar would be needed |
| Extensibility | Requires governed tag allocation and version rules; rejecting unknown tags is safe but less forward-compatible | Maps can evolve, but unknown-field policy and canonical re-encoding still need strict rules | Readable schema evolution, but every optional/unknown field affects canonical bytes and signature policy |
| Parser differential risk | Custom parser risk; both implementations must be independently tested | Standardized format reduces bespoke framing, but libraries can differ on duplicate keys, tags, and deterministic profile | Generic JSON parsers are permissive; duplicate-key, Unicode, numeric, and normalization behavior must be constrained |
| Human inspection | Low without a decoder | Moderate with a diagnostic decoder | Highest |
| External dependency pressure | Can be implemented with standard byte primitives | Likely depends on carefully selected Node and Java CBOR implementations | Standard JSON support exists; strict JCS and duplicate-key handling still need deliberate implementations |

### Assessment

- **Fixed-order TLV** is the most direct fit if the project prioritizes explicit byte-level schema control, fixed-width unsigned values, and fail-closed rejection. Its main cost is owning and maintaining a custom binary specification and two independent parsers. The existing consensus-envelope helper is evidence of a repository implementation pattern only; it is not a proof that the enrollment schema is safe or compatible.
- **Deterministic CBOR** is the strongest standards-based binary alternative. It reduces custom framing work and represents byte strings and integers naturally. It still requires one exact deterministic profile, strict duplicate-map-key rejection, rejection of unsupported tags/types, and cross-runtime proof that u64 values are preserved without conversion through imprecise JavaScript Numbers.
- **Canonical JSON (JCS)** is easiest to inspect and operate manually. It is less attractive for this security-critical binary request because public keys and proofs need text encoding, JavaScript numeric precision must be constrained, and duplicate object members must be rejected before canonicalization. A generic `JSON.parse` followed by serialization is not an acceptable canonicalization implementation.

### Provisional engineering recommendation (not approval)

Do not standardize the format from this document alone. Build a small, test-only Node/Java prototype for **fixed-order TLV and deterministic CBOR**, using identical semantic vectors and independent implementations. Keep JCS as a comparison baseline only if operational readability is considered a primary requirement.

Choose a winner only after both prototypes demonstrate:
1. byte-identical independent encodings for all positive golden vectors;
2. identical typed decoding and stable rejection categories for every negative vector;
3. preservation of the full selected integer ranges without floating-point coercion;
4. exact canonical re-encoding and rejection of duplicate/unknown/malformed fields;
5. maintainable, pinned library/toolchain choices and no runtime dependency on the prototype;
6. an independent reviewer can implement the format from the written specification without relying on either implementation.

This is a recommendation to prototype, not a selection of TLV or CBOR. No production wire format, cryptographic suite, or activation rule is approved by it.
