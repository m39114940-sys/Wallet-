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
