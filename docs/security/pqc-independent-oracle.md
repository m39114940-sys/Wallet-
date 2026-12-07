# Independent ML-DSA-65 verification oracle

**Status:** CI passed for the exact PR validation run recorded below; independent cross-implementation coverage remains very limited.
**Scope:** NIST ACVP FIPS 204, ML-DSA-65, external interface, pure mode. Node.js covers the selected contexts; the independent Bouncy Castle oracle currently covers empty context only.
**Independent implementation:** Bouncy Castle Java 1.87, separate from Node.js/OpenSSL.

## Latest measured result

- GitHub Actions workflow: `PQC runtime compatibility`
- Run ID: `47747130836`
- PR head commit: `87e6195293ab5e469d63d4a7bc72acb659f9359f`
- NIST ACVP source commit: `c719d09ba78c58c8a2083f0967c23fafb2e088bc`
- Vector set ID: `42`
- Overall workflow: **success** (all six jobs completed successfully)

### Node.js native verification

The NIST ACVP external/pure ML-DSA-65 verifier ran on Node.js 24.8.0 and 26 with matching results on both runtimes:

- Cases checked: **15**
- Valid signatures accepted: **3**
- Invalid signatures rejected: **12**
- Mutated-message rejection: **passed**
- Mutated-context rejection: **passed**

### Independent Bouncy Castle verification

The separate Java 21 / Bouncy Castle 1.87 oracle completed successfully:

- Selected empty-context cases checked: **1**
- Valid signatures accepted: **0**
- Invalid signatures rejected: **1**

This is independent cross-implementation agreement for one negative vector only. It does **not** establish independent acceptance of a valid signature or broad independent vector coverage.

### Runtime compatibility

- Node.js 22 expected-unsupported probe: **success**
- Node.js 24.8.0 required-support probe: **success**
- Node.js 26 required-support probe: **success**

These are runtime compatibility checks, not evidence of production network integration.

## Method

1. Fetch the NIST ACVP prompt and expected-results files from pinned ACVP-Server commit `c719d09ba78c58c8a2083f0967c23fafb2e088bc`.
2. Select ML-DSA-65 external/pure vectors and compare each verification result with NIST expected output.
3. On Node.js, exercise the selected context values and mutate a valid vector's message and context to confirm rejection.
4. For the independent Java oracle, select empty-context vectors and pass only public keys, messages, signatures, and test IDs to a separate Java process.
5. Import raw public keys with Bouncy Castle's ML-DSA-65 key specification and compare its verification result with NIST expected output.

No private key or shared secret is generated, imported, or logged by this oracle.

## Required next improvements

- Expand independent Bouncy Castle coverage to include at least one valid-signature acceptance vector as well as negative vectors.
- Add explicit minimum-count assertions for positive and negative cases in the independent oracle.
- Support additional context values only after confirming the provider API and matching the ACVP interface semantics.
- Add malformed-key, malformed-signature, truncation, and mutation cases to the independent oracle without weakening fail-closed behavior.
- Keep this independent oracle separate from production signing and consensus code until a separate design review and integration test phase is approved.

## Limitations

- The independent JCA verification path currently uses the standard empty context and selected only one vector in the recorded run.
- Node.js native verification and Bouncy Castle independent verification are distinct results; Node.js positive-vector acceptance does not substitute for independent Bouncy Castle positive-vector acceptance.
- This is cross-implementation evidence for a very small vector set, not full ACVP validation, FIPS 140 validation, certification, side-channel assessment, or an independent cryptographic audit.
- The GitHub Actions result is tied to the exact run and commit above; later source changes require fresh validation.
- The Bouncy Castle library version is pinned. A later security update requires a deliberate version review and repeatable verification.

## Acceptance

The current CI proves that Node.js 24.8.0 and 26 matched NIST for 15 selected vectors, including three positive and twelve negative cases, and that the separate Bouncy Castle oracle matched NIST for one negative empty-context vector. Before the independent oracle can be considered a meaningful cross-implementation acceptance gate, it must demonstrate valid-signature acceptance and invalid-signature rejection across a substantially broader, explicitly counted vector set. Any missing, duplicate, malformed, or mismatched output must continue to fail the job.
