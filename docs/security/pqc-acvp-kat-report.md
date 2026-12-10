# SmartNode PQC — NIST ACVP vector verification

**Status:** isolated interoperability/correctness check; not a FIPS validation claim.  
**Pull request:** #127  
**Test:** ML-DSA-65, FIPS 204, signature verification (sigVer), external interface, pure mode.  
**Vector source:** NIST ACVP-Server repository, commit c719d09ba78c58c8a2083f0967c23fafb2e088bc, files under gen-val/json-files/ML-DSA-sigVer-FIPS204/.

## What the check does

- Downloads the NIST ACVP prompt and expected-results JSON from the pinned upstream commit (not a moving branch).
- Selects the ML-DSA-65 external-interface, pure-message test group.
- Converts each raw ACVP public key into the corresponding DER SubjectPublicKeyInfo envelope and verifies the provided signature using Node's native ML-DSA implementation.
- Compares every result with the NIST ACVP expected result, including negative vectors.
- Mutates one accepted message and confirms that the signature is rejected.
- Enforces response-size limits and does not persist or print private key material.

## Scope and limitations

This is a narrow verification-vector check for ML-DSA-65 only. It does not test ML-DSA-44/87, pre-hash mode, deterministic key generation/signature generation, ML-KEM, SLH-DSA, every ACVP test category, or every implementation boundary. It is not an ACVP server validation, FIPS 140 module validation, certification, side-channel assessment, or independent cryptographic audit.

A successful result supports only the claim that the selected Node/OpenSSL runtime correctly verifies this pinned set of official ML-DSA-65 external/pure signature-verification vectors. Cross-implementation testing with a second independently maintained cryptographic implementation remains required before provider qualification or any wallet/validator integration.

## Runtime matrix

The workflow runs the same pinned vector subset on Node 24.8.0 and Node 26. Node 22 is intentionally excluded because the separate compatibility probe established that its Node crypto API does not expose ML-DSA operations in the tested runtime build.
