# B76 — Replay guard hardening and admission review

## 1. Reproduction
- Baseline: main `e58949bf` (B75 merged). Branch `b76-replay-guard-admission` cut from main.
- Observed: `TxReplayGuard` had no capacity or TTL limits, so its in-memory set could grow without bound; eviction semantics were undefined. EVM admission did not mark the shared guard, and EVM committed transactions could be re-added to the mempool. Restart recovery did not re-mark recovered SNN transactions in the guard.

## 2. Root cause
- `TxReplayGuard` used an unbounded `Set` with no eviction or expiry, so long-running nodes could exhaust memory and pressure behavior was unspecified.
- Eviction, if added naively, could remove a paid transaction and allow it to be re-accepted.
- EVM admission accepted and queued entries without consulting/marking the shared guard consistently, leaving a replay hole after mempool eviction or restart.
- Restart recovery rebuilt the mempool but did not restore replay-guard coverage for recovered SNN transactions.

## 3. Limited fix
- `node/tx-security.js`: `TxReplayGuard` now supports bounded capacity (`maxEntries`/aliases), TTL (`ttlMs`/aliases), LRU eviction, and durable ids that survive eviction/TTL. `mark`, `has`, `check`, `unmark`, and `clear` keep their signatures; `mark` accepts `{ durable, ttlMs }`. A durable resolver makes eviction fail-closed for paid/committed/terminal/settled transactions.
- `node/chain-node.js`: node guard is constructed with a durable resolver backed by mempool, EVM mempool, fee holds, committed SNN/EVM transaction indexes, settlement log, and transaction lifecycle. Recovered SNN transactions are re-marked during init. EVM accepted entries are marked; dropped EVM entries during mempool rebuild are unmarked. EVM committed transactions return `known` from `#prepareEvmAdmission`.
- No Genesis, consensus, economics, or hybrid-signature activation change.

## 4. Related tests
- `tests/security/b76-replay-guard.test.js`
- `tests/security/b76-restart-replay.test.js`

## 5. Regression-prevention test
- Full-cache eviction removes only non-durable entries; durable paid ids remain rejected after eviction.
- TTL expiry removes stale entries.
- Restart keeps a submitted transaction from being accepted again, while a new transaction is accepted.
- Existing B72/B75 replay tests remain green.

## 6. Security review
- Paths reviewed: JSON-RPC (`eth_sendRawTransaction` -> `node.addEvmEntry`), P2P (`handleHybridMessage` `/tx` and `/evm-tx`), CLI (no direct transaction submission; imports `tx-security` for static coverage), and EVM admission (`submitEvmTx`/`addEvmEntry`/`#queueEvmAdmission`).
- All transaction admission now uses the same shared `node.txReplayGuard` and the same durable-state policy.
- Hole found and fixed: EVM committed transactions could be re-added to the mempool, and EVM accepted transactions were not marked in the shared guard. Fixed as above.
- Remaining note: CLI has no direct submission path; it relies on the node methods reviewed above.

## 7. No feature breakage
- Pending duplicate SNN transactions remain idempotent (`known`).
- Existing EVM transaction-by-hash and RPC recovery tests pass.
- No Genesis/economics/mainnet/hybrid activation change.

## 8. Documentation
- `CHANGELOG.md` (0.22.7).
- `docs/crypto/pqc-integration.md` replay section updated.

## 9. Remaining work
- Consider persisting the guard's durable set separately if cross-process recovery beyond settlement/mempool state is required.
- Non-security hashes (PoW, witness journals) remain intentionally untouched.