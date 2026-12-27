# PQC Integration

- ML-DSA-65 hybrid signatures behind `SNN_HYBRID_SIGNATURES=1` / `pqcHybridSigning` flag.
- Downgrade rejected when flag enabled.
- Legacy Ed25519 signatures accepted only in transition window.
- P2P handshake uses X25519 + ML-KEM-768, no silent fallback.
