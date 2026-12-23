# دورة حياة المعاملة + استرجاع التخزين

## TxLifecycle
- `trackAccepted(txId, {height})`: PENDING.
- `onBlockCommitted(block)`: INCLUDED.
- `onBlockFinalized(height)`: FINALIZED.
- `onReorg({removedBlocks, addedBlocks})`: INCLUDED/FINALIZED → PENDING (إذا ما زالت فـmempool) وإلا DROPPED.

## استرجاع التخزين
- `recoverChainStorage(dataDir, {storageLock, log})` فـ`node/chain-recovery.js`.
- JSON: `chain.json` مفسد/خاوا + `chain.json.bak` صالح → استرجاع؛ بلا .bak → `CHAIN_STORAGE_CORRUPT`.
- LOG: سطر final مقطوع → truncate + log؛ السطور الصالحة لا تُمس.
- لا يُصَنَّع أي блок جديد، ولا يُكتب فوق داتا صالحة.

## Wiring in the node

- `ChainNode` keeps one `TxLifecycle`. `submitTx` records the accepted id, `commitBlock` records the committed block and finalizes it (this chain finalizes at depth one), `adoptSyncedChain` reports the removed and added blocks, and `pruneMempool` marks entries that can no longer apply as `DROPPED`.
- `GET /tx/<id>` (`transactionStatus`) keeps its old `status` field and adds `state` from the lifecycle: `UNKNOWN`, `PENDING`, `INCLUDED`, `FINALIZED` or `DROPPED`.
- `init()` calls `recoverChainStorage` before it reads anything: a corrupt `chain.json` is restored from `chain.json.bak`, a torn last line in the block log is cut, and a corrupt file with no valid backup stops startup with `CHAIN_STORAGE_CORRUPT`.
