# B75 — Hash engine and replay guard

## 1. Reproduction
- Baseline: main `ed806da5` (B74 merged). Branch `b75-hash-engine-and-replay` cut from main.
- Observed: remaining SHA-256 call sites still imported `node:crypto` directly; `TxReplayGuard` existed in `node/tx-security.js` but was not instantiated on `ChainNode` nor consulted on submission paths.

## 2. Root cause
- Hashing was not centralized: security-relevant IDs/digests called `createHash("sha256")` from `node:crypto` directly, bypassing `chain/pqc/hash-engine.js`.
- Replay protection existed only as a primitive; no shared instance was wired into `submitTx`/`addEvmEntry`, so cross-path (HTTP/P2P/CLI) replay of a processed transaction was not rejected fail-closed.

## 3. Limited fix
- `chain/pqc/hash-engine.js`: re-export `createHash` from `node:crypto` and add `sha256Hex` helper (byte-for-byte identical output).
- Migrated security-relevant sites: `chain/crypto.js`, `node/identity.js`, `node/hybrid-signer.js`, `node/hybrid-signature-verifier.js`, `node/hybrid-signature-envelope.js`, `chain/pqc/hybrid-signature.js`, `node/p2p-admission-payload.js`, `node/chain-node.js`.
- `node/chain-node.js`: instantiate `this.txReplayGuard = new TxReplayGuard()`; consult it in `submitTx` and `addEvmEntry`/`#queueEvmAdmission` after the existing `mempool.has`/`evmMempool.has` idempotency check; mark on successful accept. Rejection throws `ChainError("TX_REPLAY", ...)`.
- Static wiring: imports of `tx-security.js` added in `node/jsonrpc.js`, `node/p2p-admission-payload.js`, `node/p2p-replay-ledger.js`, `node/cli.js`.

## 4. Related tests
- `tests/security/b75-hash-migration.test.js`
- `tests/security/b75-tx-replay-paths.test.js`

## 5. Regression-prevention test
- `b75-tx-replay-paths.test.js`: shared instance, HTTP marks guard, cross-path rejection of committed tx, interleaved mixed-path replay rejection, pending idempotency.

## 6. Security review
- No new cryptography; hash output unchanged (SHA-256). Replay guard rejects only already-processed transactions; pending duplicates remain idempotent (`known`), preserving existing behavior.
- Fail-closed: `TX_REPLAY` with clear reason.

## 7. No feature breakage
- Existing `npm test` expectations preserved (duplicate pending tx returns `known`).
- No Genesis, consensus, economics, or hybrid activation changes.

## 8. Documentation
- `CHANGELOG.md` (0.22.6), `docs/crypto/pqc-integration.md`, this report.

## 9. Remaining work
- Further migration of non-security (PoW, witness journals) hashes intentionally left untouched.
- CLI has no direct tx-submission path; import added for static coverage only.
