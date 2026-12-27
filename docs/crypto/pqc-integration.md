# PQC Integration

- ML-DSA-65 hybrid signatures behind `SNN_HYBRID_SIGNATURES=1`.
- Transactions carry optional `pqcPublicKey` and `pqcSignature`.
- When the flag is on, both Ed25519 and ML-DSA-65 are required; missing PQC returns `PQC_SIGNATURE_REQUIRED`.
- Forged or mismatched PQC signatures are rejected.
- Downgrade is rejected when the flag is on.
- Legacy Ed25519-only signatures remain valid when the flag is off.
- Node-side verification helper: `node/hybrid-transfer-signing.js`.
- Validator votes require hybrid signatures when the flag is on.
