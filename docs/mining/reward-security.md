# Reward Security

## Claims
- Each (identity, height, blockHash) is recorded once.
- Duplicate claims are rejected.
- Shares from blocked peers are rejected.

## Hybrid share encryption
- ML-KEM-768 + X25519 encrypts the share payload.
- ML-DSA-65 signs the share.
