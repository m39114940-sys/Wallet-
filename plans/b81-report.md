# B81 — PQC cross-check gap closure (P2)

## 1. Files reviewed

- `chain/pqc/mldsa65.js`
- `chain/pqc/mlkem768.js`
- `chain/pqc/ml-kem.js`
- `tests/security/b74-kat.test.js`
- `evidence/b74-mldsa65-kat.json`
- `evidence/b74-mlkem768-kat.json`
- `docs/crypto/side-channel-assessment.md`

## 2. What was verified

- Read the listed files directly.
- Checked existing KAT coverage and identified missing cases from B80 section 3.
- Added behavioral and official-vector-based gap tests.
- Ran `tests/security/b81-kat-gaps.test.js` (5 pass, extended to 7 during merge review).
- Ran `npm test` (full).

## 3. Confirmed vulnerabilities

- Count: 0.
- No implementation defect was found while adding the gap tests.

## 4. Potential risks

- The ML-DSA-65 cases are behavioral, not official KAT vectors.
- Implicit rejection and input-check cases reuse B74 base key material.
- Pure-JavaScript timing properties remain as documented in B80.

## 5. Fixes applied

- None to cryptographic behavior.
- Added tests and evidence files only.

## 6. Related tests and regression prevention

- `tests/security/b81-kat-gaps.test.js` (7 tests, 0 fail).
- `tests/security/b74-kat.test.js` unchanged (12 tests pass).
- No tests skipped, deleted, or weakened.

## 7. Security review and feature safety

- No Genesis, economics, Mainnet, hybrid activation, or shielded transaction changes.
- Hybrid signatures remain disabled by default.

## 8. What was not done and why

- No official ML-DSA-65 vectors were found for empty message, 255-byte context, deterministic non-empty context, or tampered signature. Those cases are behavioral and are not called KAT.
- No ML-DSA or ML-KEM algorithm changes were made.

## 9. Next step

- Obtain official vectors for the ML-DSA-65 cases if they become available.
- Otherwise keep the behavioral tests as regression guards.

## Coverage added

- ML-DSA-65 empty message round-trip.
- ML-DSA-65 maximum context length (255 bytes) round-trip.
- ML-DSA-65 deterministic signing with zero randomness and non-empty context.
- ML-DSA-65 tampered signature rejection.
- ML-KEM-768 implicit rejection on a corrupted ciphertext.
- ML-KEM-768 input-check rejection on a corrupted secret-key hash.
- ML-KEM-768 implicit rejection is deterministic and unique per corrupted ciphertext (added in merge review).
- ML-KEM-768 input check fails closed with a named reason (`hash check failed`), so a bad secret key cannot silently produce a key (added in merge review).

## npm test result

- Full `npm test` on the B81 branch: 2554 tests, 2550 pass, 0 fail, 4 skip, exit 0.
- Focused `tests/security/b81-kat-gaps.test.js` after the two merge-review tests: 7 pass, 0 fail.
- The full suite runs again in CI on the merge commit.