# B79 — comprehensive security review

## 1. Files reviewed
- `js/app.js`, `js/keystore.js`, `js/wallet-session.js`, `js/signing.js`, `js/ledger.js`
- `node/keyfile.js`, `node/wallet-storage.js`, `node/wallet-custody.js`, `node/key-provider-pkcs11.js`
- `node/backup-restore.js`, `node/storage-recovery.js`, `node/anti-rollback-anchor.js`
- `node/tx-lifecycle.js`, `node/tx-settlement-log.js`, `node/jsonrpc.js`
- `node/p2p-admission-payload.js`, `node/p2p-replay-ledger.js`, `node/durable-p2p-replay-ledger.js`, `node/durable-admission-replay-ledger.js`
- `node/consensus-safety.js`, `node/double-spend.js`
- `chain/core.js`, `chain/consensus.js`, `chain/forkchoice.js`, `chain/ledger-invariants.js`
- `chain/pqc/*.js`, `node/hybrid-*.js`
- `node/mining-supervisor.js`, `node/reward-claim-store.js`, `node/fee-model-unified.js`
- `econ/`, `evm/`, `witness/` (Go), `tools/`

## 2. What was verified
- Read the listed files directly.
- Confirmed hybrid signatures stay disabled unless `SNN_HYBRID_SIGNATURES=1`.
- Checked rekey code and tests.
- Scanned production code for dynamic imports, `eval`, shell execution, and unsafe paths.
- Ran `npm test`.

## 3. Confirmed vulnerabilities
- Count: 0. No issue was reproduced or supported by verifiable evidence.

## 4. Potential risks
- Passphrase length is enforced in the browser UI, but keystore and keyfile primitives only reject empty passphrases.
- Health status redaction covers `token=` patterns only.
- Whole-directory restore of chain state plus sidecar data remains a recovery gap.
- Pure-JS ML-DSA side channels are not audited.

## 5. Fixes applied
- None. No clear, limited, safe fix was required. Sensitive areas were not modified.

## 6. Related tests and regression prevention
- Existing tests cover rekey, storage, replay, consensus, PQC, and production boundaries.
- No tests were deleted, skipped, or weakened.

## 7. Security review and feature safety
- No Genesis, economics, Mainnet, hybrid activation, or shielded transaction changes.
- Rekey remains fail-closed and atomic.

## 8. What was not done and why
- No code fixes were applied because the review found no confirmed vulnerability requiring a change.
- Shielded transactions remain frozen and were not touched.

## 9. Next step
- Owner decision is needed on whether to add a shared minimum passphrase length and a broader log scrubber. Otherwise continue with the next feature batch.

## npm test result
- Full `npm test` (Node 24, Linux): 2544 tests, 2540 pass, 0 fail, 4 skip, exit 0.
- The only failure during the run was a missing documentation link; it was fixed and `tests/docs-index.test.js` passed.
