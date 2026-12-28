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
