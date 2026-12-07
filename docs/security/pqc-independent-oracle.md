# Independent ML-DSA-65 verification oracle

**Status:** CI passed for the exact PR head and workflow run recorded below. Independent verification now covers the complete selected NIST vector set and derived mutation checks, but remains a narrow test-vector exercise.
**Scope:** NIST ACVP FIPS 204, ML-DSA-65, external interface, pure mode, including the vector-set contexts.
**Independent implementation:** Bouncy Castle Java 1.87, separate from Node.js/OpenSSL.

## Latest measured result

- GitHub Actions workflow: `PQC runtime compatibility`
- Run ID: `47819895492`
- PR head commit: `572c8bdd2b4156fae8f89048946227d9d869c89b`
- NIST ACVP source commit: `c719d09ba78c58c8a2083f0967c23fafb2e088bc`
- Vector set ID: `42`
- Overall PQC workflow: **success** (all six jobs completed successfully)

### Node.js native verification

The NIST ACVP external/pure ML-DSA-65 verifier ran on Node.js 24.8.0 and 26 with matching results on both runtimes:

- ACVP cases checked: **15**
- Valid signatures accepted: **3**
- Invalid signatures rejected: **12**
- Mutated-message rejection: **passed**
- Mutated-context rejection: **passed**

### Independent Bouncy Castle verification

The separate Java 21 / Bouncy Castle 1.87 oracle now processes all selected vector contexts instead of excluding non-empty contexts:

- ACVP cases checked: **15**
- Valid signatures accepted: **3**
- Invalid signatures rejected: **12**
- Derived mutation checks: **12**
- Derived mutation checks rejected: **12/12**
  - 3 message mutations
  - 3 context mutations
  - 3 signature-byte mutations
  - 3 truncated-signature cases
- Malformed-input checks rejected: **4/4**
  - wrong field count
  - truncated public key
  - malformed signature hex encoding
  - context exceeding the 255-byte limit
- Maven compilation and independent verification: **success**

Each derived mutation was generated from a NIST vector whose expected result is valid. The oracle required all altered inputs to fail verification. These derived cases supplement, and are counted separately from, the official NIST expected-results cases.

### Runtime compatibility

- Node.js 22 expected-unsupported probe: **success**
- Node.js 24.8.0 required-support probe: **success**
- Node.js 26 required-support probe: **success**

These are runtime compatibility checks, not evidence of production network integration.

## Method

1. Fetch the NIST ACVP prompt and expected-results files from pinned ACVP-Server commit `c719d09ba78c58c8a2083f0967c23fafb2e088bc`.
2. Select ML-DSA-65 external/pure vectors and compare every result with NIST expected output.
3. Pass public keys, messages, context bytes, signatures, and test IDs to a separate Java process.
4. Import raw public keys with Bouncy Castle's ML-DSA-65 key specification and set `ContextParameterSpec` after initializing verification.
5. For every valid NIST vector, derive altered-message, altered-context, altered-signature, and truncated-signature cases; require Bouncy Castle to reject each.
6. Exercise malformed protocol input separately and require non-zero rejection for malformed field count, truncated public key, invalid signature hex, and overlong context.
7. Fail on missing, duplicate, malformed, or mismatched output, and fail unless both valid and invalid NIST vectors are represented.

No private key or shared secret is generated, imported, or logged by this oracle.

## Required next improvements

- Add explicit malformed-public-key and malformed-encoding rejection tests to the independent harness.
- Review the pinned Bouncy Castle 1.87 dependency and its upstream advisories before any future dependency update.
- Add a separately designed production integration prototype only after algorithm/version negotiation, canonical hybrid message format, key custody, durable anti-equivocation, and downgrade rules are reviewed.
- Keep this oracle separate from production signing and consensus code until a separate design review and integration test phase is approved.

## Limitations

- This is cross-implementation evidence for 15 official vectors, 12 derived mutation cases, and 4 malformed-input rejection cases, not exhaustive cryptographic validation.
- The selected NIST vector set and supported interface are limited to ML-DSA-65 external/pure verification; this does not cover every ML-DSA parameter set, pre-hash mode, key-generation path, or deployment environment.
- This is not ACVP server validation, FIPS 140 validation, certification, side-channel assessment, or an independent cryptographic audit.
- The GitHub Actions result is tied to the exact run and commit above; later source changes require fresh validation.
- The Bouncy Castle library version is pinned. A later security update requires a deliberate version review and repeatable verification.

## Acceptance

For the recorded run, Node.js 24.8.0 and 26 matched NIST for all 15 selected vectors (3 accepted, 12 rejected). The independent Bouncy Castle 1.87 oracle matched NIST for the same 15 vectors, rejected all 12 derived mutation cases, and rejected all 4 malformed-input cases. This is a materially stronger independent verification gate, but it does not establish that SmartNode's wallet transactions, validator signatures, consensus messages, or network transport use ML-DSA. Production integration remains unimplemented and network activation remains prohibited in this phase.
