# Side-channel assessment (B80)

Scope: static review and timing measurement of the pure-JavaScript PQC code and hybrid signing boundary. No behavior change except one constant-time comparison in `chain/pqc/mldsa65.js`.

## 1. Files reviewed

- `chain/pqc/mldsa65.js`
- `chain/pqc/mlkem768.js`
- `chain/pqc/ml-kem.js`
- `chain/pqc/_crystals.js`
- `chain/pqc/utils.js`
- `chain/pqc/hash-engine.js`
- `node/hybrid-signer.js`
- `node/hybrid-signature-verifier.js`

## 2. Patterns found

| # | File:line | Function | Pattern | Secret-dependent? | Path |
|---|---|---|---|---|---|
| 1 | `chain/pqc/mldsa65.js:554` | `verify` | Hash comparison used `Array.prototype.some`, which stops at the first mismatch. Fixed to a full loop with XOR accumulation. | The compared value is a public signature component; the early stop still leaked prefix equality. | Verify |
| 2 | `chain/pqc/mldsa65.js:462-516` | `sign` | Rejection sampling loops break and `continue` based on coefficient norms and hint weight derived from secret key material. | Yes | Sign |
| 3 | `chain/pqc/mldsa65.js:482,493,503` | `sign` | `if (infinityNorm(...) >= ...)` branches on secret-derived coefficients. | Yes | Sign |
| 4 | `chain/pqc/mldsa65.js:493-498` | `sign` | `break` on `r0` norm failure changes the number of operations. | Yes | Sign |
| 5 | `chain/pqc/ml-kem.js:895` | `decapsulate` (wrapper path) | `if (!equalBytes(ekHash, storedHash)) throw` after a constant-time compare; branch is on secret-key validity. | Secret key validity | Decaps |
| 6 | `chain/pqc/ml-kem.js:967` | `decapsulate` (prepared path) | `if (!equalBytes(ekEmbedded, ek) || !equalBytes(storedHash, publicKeyHash))` branch. | Secret key validity | Decaps |
| 7 | `chain/pqc/ml-kem.js:764` | `decapsulate` core | `selectKey` is constant-time for the ciphertext comparison, but `msg` processing and rejection handling still depend on secret-derived state. | Partial | Decaps |
| 8 | `chain/pqc/mldsa65.js:225-241` | `sampleInBall` | `do { j = stream[pos++] } while (j > i)` loops based on public `cTilde` stream; not secret key material. | No (public challenge) | Sign |
| 9 | `chain/pqc/utils.js:105-113` | `equalBytes` | Length check returns immediately; content loop is XOR-based. | Lengths are public for these uses | General |
| 10 | `node/hybrid-signer.js` | class methods | Uses `Buffer` and `JSON.stringify(tupleKey(...))`; no direct secret comparison found. | No obvious branch | Sign |
| 11 | `node/hybrid-signature-verifier.js` | `verifyHybridSignatureEnvelope` | Uses `timingSafeEqual` for key-id comparison. | Already constant-time | Verify |

Items 2-4 and 7 are algorithm-level rejection sampling. They cannot be removed without changing ML-DSA or ML-KEM behavior, which is out of scope.

## 3. Cross-check status

Existing coverage:

- `tests/security/b74-kat.test.js`
- `evidence/b74-mldsa65-kat.json`
- `evidence/b74-mlkem768-kat.json`

B74 already covers ML-DSA-65 keyGen, sigGen, sigVer and ML-KEM-768 keyGen, encaps, decaps against NIST ACVP vectors.

Coverage gaps closed in B81:

- `tests/security/b81-kat-gaps.test.js`
- `evidence/b81-mldsa65-kat-gaps.json`
- `evidence/b81-mlkem768-kat-gaps.json`

Cases now covered:

- ML-DSA-65 empty message round-trip.
- ML-DSA-65 maximum context length (255 bytes) round-trip.
- ML-DSA-65 deterministic signing with zero randomness and non-empty context.
- ML-DSA-65 tampered signature rejection.
- ML-KEM-768 implicit rejection on a corrupted ciphertext.
- ML-KEM-768 input-check rejection on a corrupted secret-key hash.

No official vector was found for the ML-DSA-65 cases; they are behavioral round-trip tests and are not called KAT. The ML-KEM-768 cases are behavioral and reuse base key material from `evidence/b74-mlkem768-kat.json`.

No KAT data was changed in B80 or B81.

## 4. Timing measurement

Harness: `scripts/bench-side-channel.mjs`
Raw output: `evidence/b80-side-channel.json`

Method: `process.hrtime.bigint` around `createCryptoAbstraction().sign` and `.verify`, 20 warmup iterations and 200 measured iterations per group. Deterministic 32-byte randomness was used for sign.

Result summary (nanoseconds):

| Group | Sign mean | Sign stddev | Verify mean | Verify stddev |
|---|---:|---:|---:|---:|
| message-zeros | 29,443,111 | 7,133,434 | 3,494,895 | 788,200 |
| message-ones | 16,283,162 | 3,095,872 | 3,425,450 | 854,541 |
| key-seed-a | 39,744,935 | 5,876,843 | 3,231,409 | 685,347 |
| key-seed-b | 28,453,061 | 2,212,509 | 3,266,117 | 549,685 |

Observed: sign timing varies by input group. The variation is consistent with ML-DSA rejection sampling, where the number of attempts depends on both message and key-derived values. Verify timing is close across groups (about 3.2-3.5 ms). This is a measurable timing signal in the local implementation. It is not, by itself, proof of a practical remote side channel.

## 5. Fix applied

- `chain/pqc/mldsa65.js`: replaced `shake256(...).some(...)` in `verify` with a full 48-byte XOR loop. This removes an early-exit comparison in the verification path.
- Regression test `tests/security/b80-mldsa-verify-ct.test.js` pins the fixed behaviour: a valid signature verifies, and a signature tampered at any cTilde byte (all 48 positions, plus the final byte) is rejected. Existing ML-DSA ACVP tests still exercise verify.

## 6. Limits of this assessment

- JavaScript runtime timing, JIT, garbage collection, and CPU frequency scaling were not controlled.
- Only local wall-clock timing was measured.
- Key generation and ML-KEM encaps/decaps timing were not measured in this harness.
- No cache or power side channels were measured.
- No new cryptography was introduced.

## 7. Recommendation

- Keep hybrid signatures disabled by default.
- Treat ML-DSA rejection-sampling timing as an inherent property of this pure-JavaScript implementation.
- If stronger side-channel resistance is required, use a vetted native implementation or a constant-time implementation in a separate, reviewed change.
- Consider adding the missing KAT cases listed in section 3.