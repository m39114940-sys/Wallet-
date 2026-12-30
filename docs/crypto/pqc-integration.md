# PQC Integration

- ML-DSA-65 hybrid signatures behind `SNN_HYBRID_SIGNATURES=1`.
- Transactions carry optional `pqcPublicKey` and `pqcSignature`.
- When the flag is on, both Ed25519 and ML-DSA-65 are required; missing PQC returns `PQC_SIGNATURE_REQUIRED`.
- Forged or mismatched PQC signatures are rejected.
- Downgrade is rejected when the flag is on.
- Legacy Ed25519-only signatures remain valid when the flag is off.
- Node-side verification helper: `node/hybrid-transfer-signing.js`.
- Validator votes require hybrid signatures when the flag is on.

## B76: replay guard hardening and admission review

- `TxReplayGuard` now supports bounded capacity, TTL expiry, LRU eviction, and durable ids that survive eviction/TTL; paid/committed/terminal/settled transactions stay rejected after eviction.
- Node admission uses one shared guard across SNN and EVM paths; EVM committed transactions return `known`, accepted EVM entries are marked, and dropped entries are unmarked.
- Restart recovery re-marks recovered SNN transactions, so a submitted transaction is not accepted again after restart.
- Security review covered JSON-RPC, P2P, CLI, and EVM admission paths; CLI has no direct submission path.

## B75: hash engine and replay guard

- Remaining security-relevant SHA-256 sites route through `chain/pqc/hash-engine.js` (`createHash` re-export + `sha256Hex`); output byte-for-byte identical to `node:crypto` (verified in `tests/security/b75-hash-migration.test.js`).
- `TxReplayGuard` is a single shared instance per node (`node.txReplayGuard`) consulted on SNN and EVM submission paths; committed/replayed transactions rejected fail-closed (`TX_REPLAY`).

## B74: known-answer and robustness status

- ML-DSA-65 and ML-KEM-768 are verified against pinned NIST ACVP vectors (commit `c719d09ba78c58c8a2083f0967c23fafb2e088bc`); vectors stored in `evidence/b74-mldsa65-kat.json` and `evidence/b74-mlkem768-kat.json` with source URL and retrieval date.
- `crypto-abstraction` is fail-closed: disallowed algorithms raise `CRYPTO_ALGORITHM_NOT_ALLOWED` / `CRYPTO_ALGORITHM_DEPRECATED`; null/undefined and wrong-length inputs raise `CRYPTO_ABSTRACTION_BAD_INPUT` or algorithm-specific errors.
- B70 policy applies on every path (sign/verify/keyGen/kemEncaps/kemDecaps); hybrid signer and verifier use `crypto-abstraction`.

## Performance (evidence/b74-crypto-bench.json, 5 runs x 20 iterations, Node 24)

- Ed25519: keyGen 0.12 ms, sign 0.15 ms, verify 0.20 ms (avg).
- ML-DSA-65: keyGen 2.94 ms, sign 26.66 ms, verify 3.47 ms (avg).
- ML-KEM-768: keyGen 0.50 ms, encaps 0.43 ms, decaps 0.23 ms (avg).

## Hybrid activation

- Hybrid signatures stay disabled by default. Activation requires an explicit reviewed decision and `SNN_HYBRID_SIGNATURES=1` (or `{ enabled: true }`).
- Recommended only after: NIST ACVP KAT green, robustness tests green, independent oracle comparison, and a reviewed activation record in `provider.js` (`REVIEWED_ACTIVATION_DECISIONS`).
- Legacy Ed25519 (version 1) remains valid when the flag is off; no Genesis, consensus or economics change.
