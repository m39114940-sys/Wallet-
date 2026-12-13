# PQC Signature Algorithm Study

**Status:** study only. No algorithm, Genesis field, key format, or consensus rule is activated by this document or its script.
**Reproduce:** `node scripts/pqc-algorithm-study.mjs 20 out.json` (also run by the `algorithm-study` job in `.github/workflows/pqc-runtime.yml`, which publishes the runner's table).

This fills the measurement gap named in `post-quantum-readiness.md` §3: compare sizes, CPU time and the effect on SmartNode objects before choosing a parameter set.

## Method

- Native Node.js `crypto` (OpenSSL 3.5+) for every candidate: Ed25519 baseline, ML-DSA-44/65/87 (FIPS 204), all twelve SLH-DSA parameter sets (FIPS 205). FN-DSA/Falcon is probed and recorded as unavailable.
- Each signature is checked to verify, and an altered message is checked to fail.
- Projections assume the conservative hybrid **AND** profile (Ed25519 + PQC over one canonical message) and a commit certificate of ⌊2n/3⌋+1 equal-weight signatures with no aggregation.

## Results (local sandbox, Node v24.23.0, OpenSSL 3.6.5, single thread)

Absolute timings come from a gVisor sandbox and are slower than real hardware; the GitHub runner table is authoritative. Sizes are exact.

| Algorithm | NIST level | Public key (B) | Signature (B) | Sign (ms) | Verify (ms) | Hybrid cert @100 validators |
|---|---|---|---|---|---|---|
| Ed25519 (baseline) | – | 32 | 64 | 0.07 | 0.12 | 4.3 KB |
| ML-DSA-44 | 2 | 1,312 | 2,420 | 0.85 | 0.13 | 166 KB |
| ML-DSA-65 | 3 | 1,952 | 3,309 | 1.50 | 0.37 | 226 KB |
| ML-DSA-87 | 5 | 2,592 | 4,627 | 2.32 | 0.31 | 314 KB |
| SLH-DSA-SHA2-128s | 1 | 32 | 7,856 | 574 | 0.41 | 531 KB |
| SLH-DSA-SHA2-128f | 1 | 32 | 17,088 | 28 | 1.48 | 1.15 MB |
| SLH-DSA-SHA2-192s | 3 | 48 | 16,224 | 1,197 | 0.84 | 1.09 MB |
| SLH-DSA-SHA2-256s | 5 | 64 | 29,792 | 1,119 | 1.13 | 2.00 MB |
| SLH-DSA-SHA2-256f | 5 | 64 | 49,856 | 105 | 2.09 | 3.34 MB |
| SLH-DSA-SHAKE-* | 1–5 | 32–64 | same as SHA2 | 2–3× slower than SHA2 | 2–3× slower | same as SHA2 |
| FN-DSA-512 (Falcon) | 1 | – | – | unavailable | unavailable | – |

## Findings

1. **ML-DSA is the only family that fits per-round consensus signing.** Signing stays in single-digit milliseconds against a 1,000 ms round. All ML-DSA sets verify a 67-signature certificate (100 validators) in roughly 10–25 ms on one core.
2. **Certificate size is the main cost, not CPU.** A hybrid ML-DSA-65 certificate at 100 validators adds ~226 KB to every block, about 50× the Ed25519 certificate. ML-DSA has no signature aggregation, so this grows linearly with the validator set. The block-size limit (`blockLimits.maxBytes`) and the propagation benchmark have to be re-run with PQC certificates before any parameter is chosen.
3. **Transactions grow from 64 B to 2.5–4.7 KB of signature data** (plus a 1.3–2.6 KB public key if keys travel with transactions). This lowers transactions per block for the same `maxBytes`. ML-DSA-44 cuts that by ~27% compared with ML-DSA-65, at NIST level 2 instead of 3.
4. **SLH-DSA is unsuitable for votes and transactions.** The "s" sets take 0.5–2.5 s to sign, and the "f" sets produce 17–50 KB signatures. Its value is as an independent, hash-based assumption for rare, long-lived signatures: validator enrollment roots, key-rotation attestations, governance or treasury approvals.
5. **FN-DSA (Falcon) cannot be evaluated here.** FIPS 206 is still a draft, and Node/OpenSSL has no implementation. Revisit it once the standard is final and an audited implementation ships. Smaller signatures (~666 B) would ease finding 2.

## Candidate profile for review (not a decision)

| Use | Candidate | Reason |
|---|---|---|
| Validator proposals and votes | Ed25519 + ML-DSA-65 (AND) | Matches the existing ACVP and Bouncy Castle verification work in this repository; level 3 |
| User transactions | Ed25519 + ML-DSA-65, with ML-DSA-44 measured as an alternative | Size and throughput trade-off needs an owner decision |
| Long-lived roots and enrollment | SLH-DSA-SHA2-128s | Independent hash-based assumption; signing latency is acceptable for rare operations |
| Key establishment (TLS) | ML-KEM-768 hybrid, separately | KEM, not a signature; outside this study |

## Activation rule

Nothing in this study may be activated without:
- an explicit reviewed design;
- Genesis/rules versioning;
- an independent security review;
- re-measured block-size and propagation limits.

`tests/pqc-activation-guard.test.js` enforces that in CI:
- Genesis rejects unknown fields such as `signatureAlgorithm` and unknown `rules` values, instead of silently ignoring them.
- No production entry point (validator node, remote signer, browser wallet) loads the hybrid/PQC prototype modules or names a PQC algorithm.
