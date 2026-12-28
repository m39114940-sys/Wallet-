# Flake Elimination

## Root cause
- `SETTLEMENT_LOG_CHAIN_MISMATCH`: a settlement record (Expired/Cancelled) conflicted with a tx committed in the adopted canonical chain after reorg/partition.
- `TX_LOG_CHAIN_MISMATCH`: a transaction marked `Rejected` in the local tx lifecycle conflicted with a tx committed in the adopted canonical chain after catch-up.
- `external anchor record failed: block is not defined`: `adoptSyncedChain` referenced an undefined `block` instead of the last candidate block.

## Fix
- `TxSettlementLog.replace()` updates stale terminal records in place (monotonic seq).
- `#reconcileSettlements` repairs via replace + applySettlementToHold when a hold exists; skips zero-held; throws otherwise.
- `TxLifecycle.reconcileChain` repairs a stale local `Rejected` entry when the same tx is committed in the adopted canonical chain.
- `adoptSyncedChain` records `candidateBlocks[last]` as the external anchor.
- SIGCONT triggers a full `syncFromPeers()` catch-up loop.
- `syncFromPeers` retries each peer up to 5 times per round and loops up to 8 rounds, with `catchUpAttempts`, `catchUpFailures`, and `stalledHeads` counters.
- `syncFromPeers` logs peer errors and stalled/no-progress rounds.

## Proof
- `tests/long-outage-load.test.js`: 38 consecutive passing runs observed on 2026-12-27 (Node 20/22 environment); no assertion weakening.
- long-outage and lossy tests pass repeatedly.

## B57: `timed out waiting for wallet API on restarted v4`

### Root cause
- The test restarted v4 after `SIGTERM` without waiting for the old process to exit or for its wallet API port to be released. The new process could fail to bind the port or the storage lock.
- The test ignored child stderr and did not fail when the new process exited early. It waited the full 120 s with no diagnostic.
- `node/cli.js` closed HTTP listeners without closing keep-alive connections, so `server.close()` could wait for idle sockets and delay shutdown.

### Fix
- `node/cli.js`: call `closeAllConnections()` on the wallet API and peer HTTP servers before `close()`.
- `tests/long-outage-load.test.js`: keep the last 40 stderr lines per validator; fail fast when the restarted v4 exits (exit code, signal, last 20 stderr lines); wait for the wallet API port to stop answering before respawn; `SIGTERM` has a 10 s timeout with `SIGKILL` fallback.
- No timeout was increased. No assertion was removed or weakened.

### Proof
- `node --test tests/long-outage-load.test.js`: 5 consecutive passing runs on 2026-12-28 (Node v24.22.1), durations 16.8 s to 26.4 s.
- The failure did not reproduce locally in 6 runs before the fix; the fix removes the race and adds diagnostics for CI.

## B58: real root cause of `flake-watch` iteration 2

### Observed failure
- CI: `flake-watch (tests/long-outage-load.test.js)` on B57 head `d7f75df1`, iteration 2/10.
- Error: `v4 exited before wallet API on restarted v4: code=1 signal=null` followed by
  `{"event":"startup-error","message":"تعارضت السلسلة المستلمة مع قفل إجماع دائم؛ أوقفت العقدة نفسها."}`.
- The B57 socket/port-race fixes made the failure fast and visible; they did not cause it.

### Real root cause
- During the outage the frozen validator locked on a block at height H that the live quorum
  did not ultimately commit. On restart it read that durable lock, then synced the peers'
  chain, which was finalized strictly above H (`H' > H`) and contained a valid commit
  certificate for a different block at height H.
- `ConsensusSafetyStore.assertCanCommitChain()` rejected any chain whose block at the lock
  height differed from the lock, even when the chain carried a valid finality proof above H.
  The node therefore stopped itself instead of adopting the peer-finalized chain.

### Fix
- `node/consensus-safety.js`: a durable lock is overridden only when the candidate chain
  is finalized strictly above the lock height (`H' > H`) and the block at the lock height
  carries a valid finality proof (quorum/commit certificate). Conflicting finality at the
  same height, or a lock with no overriding proof, remains fail-closed.
- `markCommitted()` applies the same rule and clears the lock atomically with the adopted
  final block. Persistence already uses write-tmp/fsync/rename plus directory fsync, so a
  crash midway leaves the previous consistent journal.
- No timeout was increased and no assertion was weakened.

### Proof
- `node --test tests/long-outage-load.test.js`: 10 consecutive passing runs on Node v24.22.1
  (2026-12-28), durations 23.1 s to 59.1 s.
- `tests/consensus-safety.test.js`: 41 pass, 0 fail.
- `tests/stateroot-v2-peer-sync.test.js`: 6 pass, 0 fail.

## B59: real root causes of `flake-watch` iteration 2 after B58

### Observed failures (CI, Node v22.24.0, ubuntu-26.04)
- RUN A (push, run 52329009374): restarted v4 refused its own `tx-settlement-log` with
  `SETTLEMENT_LOG_CORRUPT_SEQUENCE` and halted at startup (`v4 exited before wallet API on
  restarted v4`).
- RUN B (PR 52329104077): after v4 caught up (correct nonce, height and tip), alice balance was
  `110000000n` instead of the replayed canonical `111000000n` (one transfer amount short).

### Root cause 1 — `SETTLEMENT_LOG_CORRUPT_SEQUENCE` on restart
- `TxSettlementLog.replace()` removes the stale terminal record from the live document and appends
  a corrected record with a new monotonic seq. This leaves a hole in the live seq sequence.
- On reload, `load()` required live seqs to be contiguous (`raw.seq === previousSeq + 1` when no
  sealed segments, and `raw.seq !== 1` for the first entry). Any hole from `replace()` therefore
  failed startup with `SETTLEMENT_LOG_CORRUPT_SEQUENCE`.
- Fix: `load()` now requires only strictly increasing seqs within `[1, sequence]`; contiguity is no
  longer required. Tampered or out-of-range sequences still fail closed, and the high-water anchor
  hash still detects any state-file change.
- File: `node/tx-settlement-log.js`.

### Root cause 2 — v4 balance one transfer short after catch-up
- `syncFromKnownPrefix()` computed the adopted state by applying only the downloaded suffix to the
  captured base state. Under concurrent syncs or block production during the download window the
  captured base state could be stale relative to the adopted chain, leaving the final state one
  transaction short even though height, nonce and tip hash matched.
- Fix: compute the adopted state with `replayChain(candidateBlocks, genesis)` so it is derived from
  the full adopted chain instead of a possibly stale base state.
- File: `node/chain-node.js` (`syncFromKnownPrefix`).

### Proof
- `node --test tests/long-outage-load.test.js`: 4 consecutive passing runs on Node v24.22.1 after
  the fix (durations ~22 s to ~25 s).
- `tests/piece19-durable-store-lifecycle.test.js`: 9 pass, 0 fail.
- Node v22.24.0 is not available in this sandbox; CI (Node v22.24.0) is the verification target.

## B60: real root cause of `flake-watch` iteration 6 `NONCE_MISMATCH`

### Observed failure (CI, Node v22.24.0, ubuntu-26.04)
- Push run 52352939277, job 161925023270: iteration 6/10 failed.
- Error: `NONCE_MISMATCH`, expected nonce 2, at `tests/long-outage-load.test.js:261` (`submitTransfer` after v4 catch-up).
- The same commit passed 10/10 on the pull_request trigger.

### Root cause
- After `syncFromKnownPrefix()` adopted the canonical chain, `this.state` was published before the pending-transaction cache (`this.mempoolState`) was rebuilt. A concurrent wallet read or `submitTx` could therefore see a new confirmed nonce while the pending cache still described an old chain.
- `submitTx` validated the submitted nonce against that stale pending cache, so a transfer carrying the correct adopted nonce was rejected as `NONCE_MISMATCH`.
- v4 could also retain pending transactions from before or during the outage; those had to be filtered against the adopted state instead of being reapplied.
- `walletAccount` read confirmed nonce and pending nonce from two separate fields, exposing the same half-published state.

### Fix
- `node/chain-node.js`: rebuild the pending-transaction cache from the adopted state before publishing it, and publish `blocks`, `state`, `mempool`, `mempoolBytes`, `mempoolState` and `mempoolStateHeight` in one synchronous step. The same atomic publish is used by `commitBlock` and `adoptSyncedChain`.
- `node/chain-node.js`: `submitTx` waits for any in-flight chain mutation, rebuilds the pending cache when it is missing or belongs to an older tip, and does not overwrite a cache published during an await.
- `node/wallet-api.js`: `walletAccount` uses the pending cache only when its height matches the current tip; otherwise it reports the confirmed nonce.
- `tests/long-outage-load.test.js`: after catch-up, compares v4 account reads to a healthy node, rejects a too-high nonce, and accepts the exact next nonce immediately.

### Proof
- `node --test tests/long-outage-load.test.js`: 20 consecutive passing runs on Node v24.22.1 (2026-12-28).
- `npm test`: 2360 tests, 2356 pass, 0 fail, 4 skipped (Node v24.22.1).
- Node v22.24.0 is not available in this sandbox; CI (Node v22.24.0) is the verification target.
