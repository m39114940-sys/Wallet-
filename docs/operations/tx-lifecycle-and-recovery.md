# دورة حياة المعاملة + استرجاع التخزين

## TxLifecycle
- آلة حالات صريحة: `Received → Validated → Queued → Selected → Executing → Committed`.
- الحالات النهائية: `Committed`, `Rejected`, `Expired`, `Cancelled`. لا تخرج منها أبداً.
- كل انتقال خارج الجدول يُرفض بـ`TX_TRANSITION_ILLEGAL`؛ وأي انتقال من حالة نهائية يُرفض بـ`TX_TRANSITION_TERMINAL`.
- `receive(txId)` أول انتقال إلى `Received`، وإعادة الاستقبال لا تغيّر الحالة. `transition` هو المسار الوحيد لتغيير الحالة.
- `advanceTo(txId, target)` يمشي فقط على المسار الأمامي المسموح. `reconcileChain(chainTxs)` يثبّت معاملات السلسلة كـ`Committed` وينهي غير النهائية الغائبة كـ`Expired` بسبب `TX_RECOVERY_NOT_COMMITTED`.
- `maxEntries` ممتلئ يرفض المعاملة الجديدة بـ`TX_LIFECYCLE_FULL` ولا يحذف إثباتاً نهائياً.

## السجل الدائم للانتقالات
- الملف `tx-transitions.json` مع `tx-transitions.json.highwater.json` فـ`dataDir`، والهوية مرتبطة بـ`chainId|genesisHash`.
- الكتابة تستخدم `atomicWriteFile` و`atomicWriteHighWater` من `node/atomic-store-file.js` (ملف مؤقت، fsync، rename ذري، fsync للمجلد، وhigh-water مرتبط بالهوية).
- عند إعادة التشغيل يُقرأ السجل ويتحقق التسلسل والهوية والبصمة. الكتابة التي تمّت قبل تحديث الـhighwater بمقدار سجل واحد تُستعاد؛ التراجع أو التلف يرفض الإقلاع بـ`TX_LOG_ROLLBACK` أو `TX_LOG_CORRUPT_JSON` أو `TX_LOG_SIDECAR_MISSING` أو `TX_LOG_HASH_MISMATCH` أو `TX_LOG_IDENTITY_MISMATCH`.
- فشل كتابة السجل أثناء `commitBlock` يسجّل `storageFault` ويوقف العقدة برمز `TX_LOG_*`؛ إعادة التشغيل تعيد بناء الحالة من السلسلة وتوافق السجل دون تطبيق مزدوج.

## استرجاع التخزين
- `recoverChainStorage(dataDir, {storageLock, log})` فـ`node/chain-recovery.js`.
- JSON: `chain.json` مفسد/خاوا + `chain.json.bak` صالح → استرجاع؛ بلا .bak → `CHAIN_STORAGE_CORRUPT`.
- LOG: سطر final مقطوع → truncate + log؛ السطور الصالحة لا تُمس.
- لا يُصَنَّع أي بلوك جديد، ولا يُكتب فوق داتا صالحة.

## Wiring in the node

- `ChainNode` keeps one `TxLifecycle` with the durable `TxTransitionLog`. `init()` calls `recoverChainStorage`, replays the chain, loads the transition log and reconciles it with committed blocks.
- `submitTx` moves a new transaction `Received → Validated → Queued` and moves failed validation to `Rejected`. `assemble` marks included transactions `Selected`. `commitBlock` moves block transactions to `Committed`. `pruneMempool` marks entries that can no longer apply as `Expired`.
- `adoptSyncedChain` reconciles the lifecycle with the candidate chain.
- `GET /tx/<id>` (`transactionStatus`) keeps its old `status` field and adds `state` from the lifecycle.
- Ledger checks: a replayed or double-spent nonce is refused with `NONCE_ALREADY_USED`; a transaction absent from the committed block is refused with `TX_NOT_IN_COMMITTED_BLOCK`; batch supply/nonce checks use `LEDGER_SUPPLY_INVARIANT` and `LEDGER_NONCE_INVARIANT`.

## Durable settlement truth (Piece 18)

- `tx-settlements.json` + `tx-settlements.json.highwater.json` hold one record per terminal transaction with a fee hold. Record fields separate `admissionFee`/`admissionReason` from `executionFee`/`executionReason`, and also store `held`, `charged`, `refunded`, outcome and reason code.
- Expired/cancelled: admission fee only; execution cost zero. Execution failure: admission fee plus real execution cost only. Network failure: full refund. Committed: actual block fee, excess execution hold refunded.
- `fee-holds.json` is written atomically. A hold always ends at zero remaining; a second debit/settlement is refused with `FEE_DOUBLE_DEBIT`.
- On startup the settlement log is verified and reconciled with lifecycle, chain and holds. A crash between hold write and settlement log write is repaired from chain/lifecycle truth; corrupt/rolled-back logs refuse startup with `SETTLEMENT_LOG_*`.

## Durable bounded mempool (Piece 18)

- `mempool.json` + `mempool.json.highwater.json` persist queued/selected transactions with the atomic store helper and identity-bound sidecar.
- Caps: `MAX_MEMPOOL` entries and `maxMempoolBytes`. Refusals use `MEMPOOL_FULL` and `MEMPOOL_BYTES_FULL`; persistence write failures use `MEMPOOL_WRITE_FAILED` / `MEMPOOL_SIDECAR_WRITE_FAILED` and stop the node (fail closed) with the previous good file intact.
- Recovery rule: a persisted transaction is re-queued only when its lifecycle state is `Queued` or `Selected`, its hold is still `held`, and the chain has not committed it. Every other non-terminal state (`Received`, `Validated`, `Executing`) or a missing hold/snapshot closes as `Expired` and settles the admission fee only. Already committed transactions are never re-applied.
- Re-submission rule: the same signed transaction returns `known` while it is still pending after restart. A terminal transaction remains refused with its existing code: `NONCE_ALREADY_USED` if committed, `TX_TRANSITION_TERMINAL` if expired/cancelled/rejected.

## Durable-store lifecycle (Piece 19)

- Every durable store now has an explicit configurable entry and byte budget. `ChainNode` validates the options before genesis or storage work; the CLI validates `--max-tx-transition-*`, `--max-tx-settlement-*`, `--max-mempool-entries`, `--max-witness-*`, `--max-admission-ledger-*`, `--max-mining-lease-*`, `--max-evidence-*`, `--audit-retention-depth` and `--sealed-segment-max-entries` before reading Genesis.
- Transition and settlement logs can compact terminal records older than `auditRetentionDepth` into sealed segments under `<file>.segments/`. A transition history is sealed only as a whole, so the full history of a transaction stays readable. Nothing inside the retention window is removed.
- Sealed manifests carry record count, first/last sequence and height, previous and running SHA-256 chain head, and a segment id bound to the store identity. Corrupt, foreign, truncated, edited or rolled-back segments refuse startup with `TX_LOG_SEGMENT_*` or `SETTLEMENT_LOG_SEGMENT_*`.
- `historyStream(txId, {limit})`, `history()` and `ChainNode.transactionHistory()` read a transaction's full history from sealed segments plus the live log within a bounded limit.
- The startup `storage-integrity:` line reports `entries=` and `bytes=` usage for witness, admission ledger, transition log, settlement log and mempool. Lease mode reports the lease store usage.
- Out of scope for Piece 19: compression, automatic deletion of sealed segments, runtime background compaction and segment encryption. See `docs/security/piece19-durable-store-lifecycle.md`.
