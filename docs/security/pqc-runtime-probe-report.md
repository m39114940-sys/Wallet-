# SmartNode PQC Runtime Probe — Initial CI Report

**Status:** experimental runtime feasibility evidence only  
**Probe commit:** `d8f4a6409425d49cabf4d1ca0870b4ed3d0da0f5`  
**Pull request:** #127  
**Method:** GitHub-hosted Ubuntu x64 runners; one key generation per algorithm and five signing/verification or encapsulation/decapsulation samples. Reported operation times are medians of those five samples. This is not a validator hardware benchmark.

## 1. Runtime capability results

| Node runtime | Linked OpenSSL | ML-DSA-65 | ML-KEM-768 | SLH-DSA-SHA2-128s |
|---|---:|---:|---:|---:|
| Node 22.23.5 | 3.5.9 | unavailable | unavailable | unavailable |
| Node 24.8.0 | 3.5.2 | available | available | available |
| Node 26.13.1 | 3.5.9 | available | available | available |

Important observation: Node 22.23.5 was linked against OpenSSL 3.5.9 but its Node crypto API did not expose these PQC key types/operations. Therefore checking only `process.versions.openssl` or the system `openssl` executable is insufficient. SmartNode must feature-test the actual Node crypto APIs on the exact runtime build.

## 2. Initial measurements

All sizes below are serialized DER SPKI public-key bytes, raw signature bytes, or KEM ciphertext bytes as reported by the Node API.

| Algorithm | Node | Key generation ms | Public key bytes | Signature / ciphertext bytes | Sign / encapsulate median ms | Verify / decapsulate median ms |
|---|---:|---:|---:|---:|---:|---:|
| ML-DSA-65 | 24.8.0 | 0.708 | 1,974 | 3,309 signature | 0.372 | 0.182 |
| ML-DSA-65 | 26.13.1 | 6.661 | 1,974 | 3,309 signature | 0.578 | 0.117 |
| ML-KEM-768 | 24.8.0 | 0.078 | 1,206 | 1,088 ciphertext | 0.029 | 0.032 |
| ML-KEM-768 | 26.13.1 | 0.256 | 1,206 | 1,088 ciphertext | 0.024 | 0.029 |
| SLH-DSA-SHA2-128s | 24.8.0 | 33.205 | 50 | 7,856 signature | 252.839 | 0.328 |
| SLH-DSA-SHA2-128s | 26.13.1 | 27.719 | 50 | 7,856 signature | 204.374 | 0.268 |

The first Node 26 ML-DSA key-generation measurement is an outlier relative to Node 24.8; more repeated runs and controlled hardware are required before comparing versions.

## 3. Correctness checks performed

- ML-DSA and SLH-DSA signatures verified against the original message.
- A one-byte-mutated message was rejected for both signature algorithms.
- ML-KEM encapsulated and decapsulated shared secrets matched using a constant-time comparison.
- The probe printed no private keys or shared-secret values.
- All three algorithms passed the capability/correctness probe on Node 24.8.0 and Node 26.13.1.
- Node 22.23.5 correctly reported all three as unavailable through its Node crypto API.

## 4. Architectural implications

1. **Do not change the project's Node >=20 engine requirement yet.** Existing deployments may be on Node 20/22. First define the supported deployment matrix and a compatibility strategy.
2. **Native Node crypto is a viable experimental backend from Node 24.8 onward** for all three tested algorithms, but that does not establish production qualification or a stable long-term SmartNode API contract.
3. **ML-DSA-65 is the first signature candidate to prototype.** Its 3,309-byte signature is a substantial increase over Ed25519 and must be included in transaction, block, mempool, and propagation measurements.
4. **SLH-DSA-SHA2-128s should not be the default high-frequency validator/transaction signature based on this initial sample.** Its 7,856-byte signature and roughly 204–253 ms median signing time make it a possible independent backup/cold-signing profile to study, not a current consensus default.
5. **ML-KEM-768 is for session-key establishment, not transaction signatures.** Its small operation times in this probe are encouraging, but real TLS integration and authenticated key exchange must be evaluated separately.
6. **No parameter-set selection is final.** ML-DSA-65, ML-KEM-768 and SLH-DSA-SHA2-128s are only initial benchmark candidates.

## 5. Limitations and next evidence

- The measurements are short samples on shared GitHub-hosted virtual machines, not controlled performance tests.
- No FIPS 204/203/205 known-answer test vectors have yet been run by this probe.
- No wallet, transaction, consensus, remote-signer, TLS, or network integration was tested.
- No key persistence, serialization migration, recovery, rotation, revocation, or HSM integration was tested.
- No side-channel, fault-injection, cross-implementation, or independent cryptographic audit has been performed.

Next stage: add official known-answer vectors and cross-implementation checks, then measure full serialized transaction/block overhead and validator signing latency on representative low-end and server hardware. Keep all runtime activation disabled.
