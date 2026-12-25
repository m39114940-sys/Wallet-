# Audit package

Scope, critical assets, claimed invariants, where each is enforced in code,
and the test that proves it. An outside auditor can start here without
asking questions.

## Scope

- Node and signer: `node/chain-node.js`, `node/validator-signer-journal.js`,
  `node/remote-validator-signer-service.js`, `node/storage-recovery.js`,
  `node/consensus-safety.js`, `node/witness-highwater-store.js`.
- Chain core: `chain/core.js`, `chain/consensus.js`, `chain/forkchoice.js`.
- Fee model: `econ/fee-model.js`.
- Storage and recovery: `node/chain-recovery.js`, `node/storage-recovery.js`.

No economics, Genesis, fee numbers, or consensus rules changed by this
audit package.

## Critical assets

- Validator signing key (private key material).
- Chain state and tip (blocks, state root).
- Fee holds and balances.
- Signer journal (anti-equivocation record).
- Witness high-water mark.
- External anchor (rollback protection).

## Invariants claimed

### No double spend

- Enforced in: `chain/core.js` (`applyUserTx`, nonce checks), `node/chain-node.js`
  (`submitTx`, `commitBlock`).
- Test: `tests/b19-fee-model.test.js`, `tests/stage5-integration.test.js`.

### No double reward

- Enforced in: `node/mining-submission-store.js`, `node/mining-job-contract.js`
  (submission dedup), `node/chain-node.js` (reward crediting once per block).
- Test: `tests/b23-mobile-mining.test.js`.

### No state reset

- Enforced in: `node/chain-node.js` (`#loadFeeHolds` throws `STORAGE_CORRUPT`),
  `node/storage-recovery.js` (`readCrashSafeJson`), `node/chain-recovery.js`.
- Test: `tests/b18-storage-recovery.test.js`.

### No downgrade

- Enforced in: `node/p2p-protocol-version.js`, `node/tuf-updater.js`,
  `node/consensus-safety.js` (rollback refusal).
- Test: `tests/p2p-protocol-version.test.js`, `tests/tuf-updater.test.js`.

### No double signature (anti-equivocation)

- Enforced in: `node/validator-signer-journal.js` (`signOne`, height/round
  regression, conflict check), `node/witness-v2-signing-gate.js`.
- Test: `tests/remote-validator-signer-service.test.js`
  ("preserves anti-equivocation across durable journal restart").

### No rollback below anchor

- Enforced in: `node/storage-recovery.js` (`ExternalAnchor.assertNotRolledBack`),
  `node/chain-node.js` (`checkExternalAnchor`).
- Test: `tests/b18-storage-recovery.test.js`.

## Error codes

`STORAGE_CORRUPT`, `SIGNER_ANTI_EQUIVOCATION_CONFLICT`, `SIGNER_HEIGHT_REGRESSION`,
`SIGNER_ROUND_REGRESSION`, `STORAGE_ROLLBACK_BEYOND_ANCHOR`,
`SIGNER_WITNESS_V2_RUNTIME_REQUIRED`, `WITNESS_GATE_*`.

## Test commands

- Full suite: `npm test` (node scripts/run-tests.mjs).
- Focused: `node --test tests/<file>.test.js`.
EOF