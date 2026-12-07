# Enrollment Envelope Interoperability Prototype — Test Plan

**Status:** test-only implementation plan; no wire format selected  
**Parent:** PR #140, head `f0340ef14d6b86686e758bd5aed8b2dc22614b81`  
**Scope:** isolated Node.js/Java serialization experiments for future validator enrollment and key rotation  
**Non-goals:** production protocol selection, runtime integration, consensus changes, validator activation, key generation for production, membership changes, or legacy-validator migration.

## 1. Repository evidence and feasibility

The current CI already provides a suitable starting point:

- The test workflow runs Node.js 24.8.0 and Java 21 for the hybrid-crypto job.
- `tools/hybrid-interop/pom.xml` pins Bouncy Castle 1.87 and Java release 21.
- `scripts/hybrid-ml-dsa-bc-interop.mjs` demonstrates bidirectional Node/WebCrypto ↔ Java/Bouncy Castle invocation.
- `tests/hybrid-signature-verifier.test.js` covers real Ed25519 + ML-DSA-65 signatures, altered payloads, invalid partial signatures, and malformed key input.
- The current hybrid-crypto CI job passes, but it tests signature interoperability, **not** enrollment-envelope serialization.
- The repository's `package.json` uses Node's built-in test runner; no production dependency is needed for a TLV prototype. A CBOR implementation must not add an unreviewed runtime dependency.

Therefore, the existing CI environment can host a separate, test-only serialization experiment. The current Java interoperability project is a useful build pattern, but its signature-specific classes and wire context must not be reused as the enrollment schema.

## 2. Hard isolation boundary

All prototype code and fixtures must live under a dedicated test-only subtree, for example:

- `tools/enrollment-envelope-prototype/node/`
- `tools/enrollment-envelope-prototype/java/`
- `tools/enrollment-envelope-prototype/vectors/`
- `tests/enrollment-envelope-prototype.test.js`

The exact paths may be adjusted before implementation, but no file under `chain/`, `node/`, `evm/`, `js/`, or production wallet paths may import or depend on this prototype.

The prototype must not:
- change consensus messages, block hashes, state roots, Genesis, network IDs, validator membership, or wire traffic;
- change `package.json` production dependencies or lockfiles;
- access validator private keys or produce production authorization;
- contact a witness, signer, node, or live network;
- claim freshness, replay protection, membership authorization, or anti-rollback guarantees.

All keys and proofs, if later needed, must be deterministic test fixtures generated solely for tests.

## 3. Candidate experiments

Implement two independent encoders and decoders for the same **fixture-only schema**:

### A. Fixed-order TLV candidate

- Fixed ascending tags; duplicate, missing, unknown, reordered, truncated, and trailing fields rejected.
- Explicit fixed-width unsigned integers and length bounds.
- Strict UTF-8 handling; no implicit Unicode normalization.
- Exact input consumption; no permissive fallback parser.
- Re-encoding a decoded accepted fixture must reproduce identical bytes.

### B. Deterministic CBOR candidate

Use a deliberately small, documented subset of deterministic CBOR for the experiment:
- definite-length items only;
- integer map keys with a fixed schema;
- byte strings and bounded UTF-8 text only where the fixture schema requires them;
- no floating-point values, indefinite-length items, tags, or unapproved bignum encodings;
- reject duplicate map keys and non-deterministic encodings;
- verify canonical re-encoding byte-for-byte.

The experiment must state the exact deterministic-encoding profile it implements and test it independently in both languages. Do not call a generic CBOR serializer "deterministic" without verifying its profile and rejection behavior.

### C. Canonical JSON comparison

Keep canonical JSON as a comparison baseline only if it can be implemented with strict duplicate-member detection before canonicalization. Generic `JSON.parse` followed by `JSON.stringify` is not an acceptable canonicalization or validation strategy. It is not required to select JSON for the prototype.

## 4. Fixture schema boundary

The prototype needs a small fixed fixture schema so the encoders can be compared, but that schema is **not** the final enrollment protocol. The fixture should cover domain, schema version, chain/network identifiers, validator identifier, operation, nonce, key epoch, suite identifier, and a small ordered key set.

Before coding, write down exact fixture-only widths, maximum lengths, integer ranges, text restrictions, key-record ordering, and required/optional field presence. Keep unresolved production questions explicitly marked unresolved:
- final hash and fingerprint algorithm;
- public-key serialization and ML-DSA encoding variant;
- signature suite registry and challenge construction;
- witness freshness and authenticated authorization context;
- expiry policy and membership authorization authority;
- production request-ID construction;
- activation boundary and legacy-validator treatment.

Do not silently turn fixture choices into production constants. If a production decision is required to test a property, mark that test blocked rather than guessing.

## 5. Golden-vector and negative-test strategy

Golden vectors must be fixed, reviewable fixtures, not values generated at test time by one implementation and trusted by the other.

For each positive vector:
1. Store the typed fixture input and expected canonical bytes in hex.
2. Node encodes and compares with the fixed expected bytes.
3. Java independently encodes and compares with the same expected bytes.
4. Node decodes Java-produced bytes; Java decodes Node-produced bytes.
5. Both decode to the same typed values.
6. Decode-then-encode reproduces the exact original bytes.
7. Include boundary values for integer widths, maximum permitted field lengths, empty/non-empty permitted byte strings, and both enrollment/rotation operation shapes where allowed by the fixture.

Negative vectors must cover at least:
- wrong magic/version/domain/chain/network;
- missing, unknown, duplicate, or reordered fields;
- duplicate map keys for CBOR;
- truncated headers/lengths, overlong lengths, trailing bytes, and oversized envelopes;
- invalid UTF-8 and forbidden text;
- integer overflow, non-minimal/non-deterministic integer encodings, and invalid epoch values;
- duplicate, unsorted, malformed, or unsupported key records;
- non-deterministic CBOR forms, indefinite lengths, forbidden tags, and unsupported major types;
- cross-language parser disagreement.

Assert stable error categories rather than language-specific exception strings. Every malformed input must fail closed; neither parser may normalize malformed bytes into an accepted request.

## 6. CI plan

Add a dedicated test command or job that:
- uses the already established Node.js 24.8.0 and Java 21 toolchains;
- compiles the isolated Java prototype;
- runs Node unit tests and Java self-tests against the same committed golden vectors;
- runs both cross-decode directions;
- runs all negative vectors;
- emits a concise report listing vector IDs and pass/fail results.

Keep the existing application test suite and hybrid signature interoperability job unchanged. Do not make a passing serialization experiment a prerequisite for production runtime behavior, because no production integration is in scope.

## 7. Work cards and acceptance gates

### Card 0 — Freeze fixture-only schema

**Objective:** define a bounded experimental schema without deciding the production protocol.

**Acceptance:** a short fixture registry documents every field, type, width, ordering rule, bound, and operation-specific presence rule; unresolved production decisions remain visibly open; independent review finds no ambiguous byte representation.

### Card 1 — Implement independent TLV encoders/decoders

**Depends on:** Card 0.

**Acceptance:** Node and Java independently encode all fixed positive vectors to identical bytes, decode each other's bytes, round-trip exactly, and reject every TLV negative vector.

### Card 2 — Implement independent deterministic-CBOR encoders/decoders

**Depends on:** Card 0.

**Acceptance:** Node and Java independently implement the same explicitly documented deterministic subset, match fixed golden bytes, cross-decode, round-trip exactly, and reject duplicate keys and every prohibited/non-deterministic representation.

### Card 3 — Differential and adversarial review

**Depends on:** Cards 1 and 2.

**Acceptance:** every vector passes in both runtimes; malformed inputs produce consistent rejection categories; no shared encoder/decoder code is used as both implementations; reviewers verify that no production path imports the prototype.

### Card 4 — Evidence-only comparison report

**Depends on:** Card 3.

**Acceptance:** report compares implementation complexity, strictness, byte size, parse/encode performance, failure behavior, and maintainability. It may recommend a candidate for a later decision, but it must not select or activate a production format.

## 8. Security and recovery rules

- Any disagreement between Node and Java is a blocker, not a warning.
- Any parser acceptance of bytes rejected by the other parser is a blocker.
- Any ambiguity in field presence, canonicalization, or integer representation stops the experiment until resolved.
- No production activation follows automatically from prototype success.
- The prototype can be deleted without migration because it owns no production state and is not imported by runtime code.

## 9. Explicit decision gate after the experiment

After the evidence report, request a separate review and explicit approval before:
- selecting TLV, deterministic CBOR, or another encoding as a protocol standard;
- freezing hash, fingerprint, key encoding, proof challenge, or request-ID construction;
- designing authenticated freshness and membership authorization;
- implementing any durable registry or signer gate;
- changing consensus, network compatibility, or validator lifecycle behavior.

**Current recommendation:** run TLV and deterministic-CBOR experiments side-by-side in this isolated scope. This is a testing strategy, not a protocol choice.
