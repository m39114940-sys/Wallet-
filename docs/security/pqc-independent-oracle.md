# Independent ML-DSA-65 verification oracle

**Status:** CI implementation added; result pending a successful GitHub Actions run.  
**Scope:** NIST ACVP FIPS 204, ML-DSA-65, external interface, pure mode, empty context only.  
**Independent implementation:** Bouncy Castle Java 1.87, separate from Node.js/OpenSSL.

## Method

1. Fetch the NIST ACVP prompt and expected-results files from pinned ACVP-Server commit `c719d09ba78c58c8a2083f0967c23fafb2e088bc`.
2. Select ML-DSA-65 external/pure vectors whose context is empty.
3. Pass only public keys, messages, signatures, and test IDs to a separate Java process.
4. Import the raw public keys with Bouncy Castle's ML-DSA-65 key specification and verify signatures using its JCA provider.
5. Compare every result with the NIST expected result and fail on missing, duplicate, malformed, or mismatched outputs.

No private key or shared secret is generated, imported, or logged by this oracle.

## Limitations

- The JCA verification path uses the standard empty context; non-empty-context vectors are intentionally excluded.
- This is cross-implementation evidence for a selected vector subset, not a full ACVP validation, FIPS 140 validation, certification, side-channel assessment, or independent cryptographic audit.
- The result must be read from the GitHub Actions run for the exact PR head. Adding the harness does not mean the test has passed.
- The Bouncy Castle library version is pinned. A later security update requires a deliberate version review and repeatable verification.

## Acceptance

The CI job must compile the Java oracle, verify every selected vector against NIST expected results, and fail closed on any mismatch. The existing Node/OpenSSL test remains a separate job, allowing the two implementations to be compared against the same pinned source vectors.
