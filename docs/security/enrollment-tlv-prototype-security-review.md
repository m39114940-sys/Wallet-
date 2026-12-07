# Enrollment TLV Prototype — Security Boundary Review

Status: review artifact for the isolated prototype; not a production security approval.

Reviewed source at the parent revision:
- `tools/enrollment-envelope-prototype/node/tlv.js`
- `tools/enrollment-envelope-prototype/java/src/org/smartnode/enrollment/TlvInterop.java`
- `tools/enrollment-envelope-prototype/vectors/tlv-v1.json`
- Cross-runtime adversarial harness in `scripts/enrollment-envelope-tlv-interop.mjs`

## Executive conclusion

The current prototype demonstrates deterministic ENROLL-envelope serialization, structural validation, and Node/Java agreement for the implemented schema. It does **not** authenticate a validator, prove possession of any private key, authorize a validator, prevent network-level replay, or provide durable key-epoch state. It must remain an isolated serialization prototype.

No production runtime, consensus, signer, witness, validator registry, Genesis, Testnet, Mainnet, key material, or economic configuration should consume this envelope until the blockers below are resolved through an explicitly approved protocol contract and independently reviewed implementation.

## Verified properties

- Frame magic is `SNNE`; frame version is 1; the total envelope is capped at 16 KiB.
- The decoder requires the 13 defined tags in exact order, rejects unknown/duplicate/reordered tags, truncated values, trailing bytes, and non-canonical encodings.
- Schema version must match the frame version.
- The ENROLL operation is the only accepted operation in this prototype.
- The key epoch is encoded as an unsigned 64-bit integer and zero is rejected.
- Key record count and record framing are checked; only algorithm ID 1 and encoding version 1 are accepted.
- The Node and Java implementations independently parse and re-encode the supported envelope shape.
- The committed vector explicitly labels its key bytes and fingerprints as synthetic fixture data.

These are structural and interoperability properties, not identity or authorization guarantees.

## Security blockers before any production integration

### B1 — Public-key fingerprint is not authenticated against the public key

The key record carries public-key bytes and a 32-byte fingerprint, but both decoders only validate lengths and framing. Neither recomputes the fingerprint using a specified hash/domain-separation rule nor checks that it matches the supplied public key.

Consequence: a structurally valid envelope can pair unrelated key bytes and fingerprint bytes. A downstream consumer must not treat the fingerprint as an authenticated identity.

Required before integration: approve one canonical fingerprint algorithm, exact input bytes, domain separation, and encoding; add cross-language positive and negative vectors; reject mismatches.

### B2 — No proof of possession

The envelope contains public-key material but no cryptographic proof that the submitting party controls the corresponding private key. No signature verification is performed by either parser.

Consequence: parsing an envelope cannot establish that the claimant owns the advertised key.

Required before integration: approve a proof-of-possession transcript bound to the complete enrollment context (including chain/network, validator identity, operation, nonce, key epoch, suite, and all key records); verify it using vetted implementations; include invalid-signature, wrong-key, cross-context, and malformed-signature vectors.

### B3 — No replay-prevention state

The nonce, challenge context, and freshness reference are opaque fields. The prototype does not issue challenges, check freshness, persist consumed nonces, or atomically bind a request to a unique enrollment action.

Consequence: the parser cannot distinguish a fresh enrollment from a replayed byte-identical request.

Required before integration: define challenge issuance and expiry, nonce uniqueness scope, replay-cache or durable-consumption semantics, restart behavior, and atomicity with enrollment commit. Test replay across restart, duplicate submission, and competing requests.

### B4 — No durable monotonic validator/key-epoch registry

The parser rejects epoch zero but does not consult or update persistent validator state. It cannot prove that a presented epoch is current, greater than the previous epoch, or not rolled back.

Consequence: structural acceptance does not prevent stale-key enrollment, epoch rollback, or conflicting concurrent rotations.

Required before integration: approve a durable registry and monotonic transition contract, including crash consistency, backup/restore, coordinated rollback, duplicate enrollment, rotation, revocation, and recovery behavior. Fail closed on uncertain state.

### B5 — No authorization or consensus integration

There is no verified authorization policy, validator admission decision, signer gate, witness quorum, or consensus transition in this prototype.

Consequence: a validly encoded envelope must not grant validator status or signing authority.

Required before integration: separately review the admission state machine, authorization threshold, durable intent, witness requirements, signer gating, and exact consensus activation boundary. Preserve the existing validator population unless a separately approved migration says otherwise.

### B6 — Algorithm coverage is intentionally incomplete

Both implementations currently accept only algorithm ID 1 and encoding version 1. The fixture uses synthetic bytes. This is not evidence of ML-DSA-65 support or post-quantum validator authentication.

Consequence: the TLV envelope does not currently carry an enabled hybrid or post-quantum identity path.

Required before integration: approve a versioned algorithm registry and key encoding contract; add real cryptographic cross-runtime vectors and negative tests for every enabled algorithm. Do not silently reinterpret algorithm IDs.

## Additional contract decisions required

- Define whether validator IDs and nonces must be non-zero and how they are derived.
- Define canonical chain/network identifier registries and whether unknown identifiers are rejected at the admission boundary.
- Define exact suite semantics; currently the suite identifier is a constrained text field, not a negotiated or verified cryptographic suite.
- Define key-set cardinality and ordering. Although the count field allows 1–4, the current algorithm policy permits only algorithm ID 1 and requires strictly increasing algorithm IDs, so multiple records cannot currently be represented as distinct accepted algorithms.
- Define maximum field lengths and aggregate limits as protocol constants, not merely implementation details.
- Define version negotiation and unknown-critical-field behavior before adding optional or extensible tags.

These are protocol decisions, not safe implementation guesses. Keep them open until explicitly approved.

## Test assessment

The parent PR's test harness adds useful structural rejection cases and a deterministic single-bit mutation sweep comparing Node and Java acceptance plus canonical re-encoding. This is valuable differential testing, but it is not exhaustive fuzzing, cryptographic verification, state-machine testing, or a proof of parser safety.

Recommended next verification layers, after the relevant contracts are approved:
1. Property-based and coverage-guided parser fuzzing with resource/time limits.
2. Cross-runtime boundary vectors for every field's minimum, maximum, and malformed encodings.
3. Cryptographic fingerprint and proof-of-possession vectors, including wrong-key and context-substitution cases.
4. Stateful replay, epoch monotonicity, crash/restart, and rollback tests.
5. Admission/signer/consensus integration tests on an isolated test harness before any network deployment.

## Release gate

**Current decision: NO-GO for production use.** Continue only as a test-only prototype. No production integration should occur until B1–B6 and the additional contract decisions are closed, implementation is independently reviewed, and the required stateful and cryptographic tests pass.

This document records a source-level assessment of the prototype revision only. It is not an external audit, formal verification, or a claim that SmartNode as a whole is secure.
