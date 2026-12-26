# B31 — PQC Hybrid Signing and PKCS#11 Key Provider

## Summary

Adds a hybrid Ed25519 + ML-DSA-65 signer boundary for consensus messages and a
PKCS#11/HSM-backed key provider, both fail-closed and anti-equivocation aware.

## Files

- `node/hybrid-signer.js` — `createHybridSigner` producing a verifying envelope
  over `encodeHybridConsensusPayload`-encoded consensus tuples; rejects
  conflicting (chainId, height, round, operation, targetHash) tuples with
  `HYBRID_SIGNER_CONFLICT`.
- `node/hybrid-signature-verifier.js` / `node/hybrid-validator-envelope.js` —
  envelope encode/decode and verification (pre-existing).
- `node/key-provider-pkcs11.js` — `Pkcs11KeyProvider` with injectable module
  loader (`module` option), login, key discovery, `health()`, `mlDsaSupported=false`.
- `node/hsm-key-provider.js`, `node/pkcs11-adapter.js`, `node/pkcs11-key-provider.js`,
  `node/key-provider-hsm.js` — re-export aliases for compatibility.
- `node/key-provider.js`, `node/keystore-provider.js` — provider plumbing.

## Test coverage

- `tests/b31-pqc-signing-hsm.test.js` — 4/4 pass (hybrid envelope round-trip,
  tamper rejection, conflict rejection, PKCS#11 sign + fail-closed).
- Full suite: 2079 tests ×3 runs, 0 fail, 4 skips.

## Evidence limits

- ML-DSA via pure-JS / Node native where available; no audited crypto library.
- PKCS#11 exercised against a fake in-memory module; no real HSM hardware.
- Genesis, economics, and activation gates untouched.
