# B80 — Step P2: side-channel assessment and independent cross-check

## 1. Files reviewed

- `chain/pqc/mldsa65.js`
- `chain/pqc/mlkem768.js`
- `chain/pqc/ml-kem.js`
- `chain/pqc/_crystals.js`
- `chain/pqc/utils.js`
- `chain/pqc/hash-engine.js`
- `node/hybrid-signer.js`
- `node/hybrid-signature-verifier.js`

## 2. What was verified

- Read the listed files directly.
- Searched for branches on secret values, early returns, secret-indexed array access, non-constant-time comparisons, and secret-dependent allocation.
- Confirmed hybrid signatures remain disabled unless `SNN_HYBRID_SIGNATURES=1`.
- Ran the new benchmark harness and saved `evidence/b80-side-channel.json`.
- Ran `npm test`.

## 3. Confirmed vulnerabilities

- Count: 0 confirmed exploitable vulnerabilities.
- Sensitive patterns found: 11 (listed in `docs/crypto/side-channel-assessment.md`).
- Patterns fixed: 1 (`chain/pqc/mldsa65.js` verify hash comparison).

## 4. Potential risks

- ML-DSA rejection sampling leaks timing by message and key through attempt count.
- ML-KEM decapsulation has secret-key validity branches.
- JavaScript runtime timing was not controlled.
- Cache and power side channels were not measured.

## 5. Fixes applied

- `chain/pqc/mldsa65.js`: replaced `.some()` with a full 48-byte XOR loop in `verify`.
- No algorithm, key, signature, consensus, economics, or Genesis changes.

## 6. Related tests and regression prevention

- `tests/security/b74-kat.test.js` and `tests/pqc-mldsa65.test.js` passed (12 tests).
- Regression test `tests/security/b80-mldsa-verify-ct.test.js` added for the verify comparison fix: valid signature accepts, tampered cTilde bytes (all 48 positions and the last byte) reject, wrong length rejects. 4/4 pass.
- Existing PQC and hybrid tests were not skipped or weakened.

## 7. Security review and feature safety

- Hybrid signatures remain disabled by default.
- Shielded transactions were not touched.
- No Mainnet or hybrid activation changes.

## 8. What was not done and why

- Algorithm-level rejection sampling was not changed because that would change ML-DSA behavior.
- Native constant-time crypto was not introduced.
- Missing KAT cases were identified but not added; they require new evidence files and test data.

## 9. Next step

- Decide whether to add the missing KAT cases listed in `docs/crypto/side-channel-assessment.md`.
- Decide whether stronger side-channel resistance requires a vetted native implementation.

## Independent cross-check

- Existing coverage: `tests/security/b74-kat.test.js`, `evidence/b74-mldsa65-kat.json`, `evidence/b74-mlkem768-kat.json`.
- Gaps identified: empty message, maximum context length, deterministic signing, tampered signature, corrupted ciphertext, corrupted secret-key hash.

## Timing result

- A measurable timing difference exists. ML-DSA sign means varied from 16,283,162 ns to 39,744,935 ns across groups. Verify means were close, from 3,231,409 ns to 3,494,895 ns.
- This is not proof of a practical remote side channel.

## npm test result

- Full `npm test`: 2549 tests, 2544 pass, 1 fail, 4 skip, exit 1.
- The single failure was `tests/long-outage-load.test.js` ("a validator frozen through a burst of transfers under 10% loss catches up to the exact same chain"). It passed when run alone (1 test, 0 fail).
- The failure is a known environment/load flake, not a code change regression.