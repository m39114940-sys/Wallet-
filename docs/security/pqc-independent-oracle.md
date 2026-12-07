# Independent ML-DSA-65 verification oracle

**Status:** CI passed for the exact PR validation run recorded below; coverage is currently very limited.  
**Scope:** NIST ACVP FIPS 204, ML-DSA-65, external interface, pure mode, empty context only.  
**Independent implementation:** Bouncy Castle Java 1.87, separate from Node.js/OpenSSL.

## Latest measured result

- GitHub Actions workflow: `PQC runtime compatibility`
- Run ID: `47747130836`
- PR head commit: `87e6195293ab5e469d63d4a7bc72acb659f9359f`
- NIST ACVP source commit: `c719d09ba78c58c8a2083f0967c23fafb2e088bc`
- Vector set ID: `42`
- Selected cases checked: **1**
- Valid signatures accepted: **0**
- Invalid signatures rejected: **1**
- Maven compile and independent verification job: **success**

This proves the independent implementation agreed with NIST for one selected negative vector. It does **not** yet demonstrate acceptance of a valid signature, broad vector coverage, production integration, or a complete PQC security assessment. The current selection is therefore an initial smoke check, not a sufficient cryptographic acceptance gate.

## Method

1. Fetch the NIST ACVP prompt and expected-results files from pinned ACVP-Server commit `c719d09ba78c58c8a2083f0967c23fafb2e088bc`.
2. Select ML-DSA-65 external/pure vectors whose context is empty.
3. Pass only public keys, messages, signatures, and test IDs to a separate Java process.
4. Import the raw public keys with Bouncy Castle's ML-DSA-65 key specification and verify signatures using its JCA provider.
5. Compare every result with the NIST expected result and fail on missing, duplicate, malformed, or mismatched outputs.

No private key or shared secret is generated, imported, or logged by this oracle.

## Required next improvements

- Expand coverage to include both positive and negative vectors, with explicit minimum-count assertions.
- Support additional context values only after confirming the provider API and matching the ACVP interface semantics.
- Add malformed-key, malformed-signature, truncation, and mutation cases without weakening the oracle's fail-closed behavior.
- Keep this independent oracle separate from production signing and consensus code until a separate design review and integration test phase is approved.

## Limitations

- The current JCA verification path uses the standard empty context; non-empty-context vectors are intentionally excluded.
- This is cross-implementation evidence for one selected vector, not full ACVP validation, FIPS 140 validation, certification, side-channel assessment, or an independent cryptographic audit.
- The GitHub Actions result is tied to the exact run and commit above; later source changes require fresh validation.
- The Bouncy Castle library version is pinned. A later security update requires a deliberate version review and repeatable verification.

## Acceptance

The CI job currently compiles the Java oracle and compares its selected result with NIST expected output. Before this oracle can be considered a meaningful ML-DSA verification gate, it must demonstrate valid-signature acceptance and invalid-signature rejection across a substantially broader, explicitly counted vector set. Any missing, duplicate, malformed, or mismatched output must continue to fail the job.
