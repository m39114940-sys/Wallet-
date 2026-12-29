# B36: توافق EVM — الحد الأدنى المحدد (Shanghai)

**النطاق:** توسيع طبقة EVM باش تشمل نشر العقود واستدعاءها بحد أدنى محدد من توافق Shanghai، فصل حسابات EVM على حسابات SNN، احتساب دقيق للغاز والـnonce، state root بـMerkle Patricia Trie، receipts فيها status/gasUsed/logsBloom/logs، حدود موارد صارمة، اختبارات عقود حتمية، والتحقق من انتقال الحالة. بلا أي تغيير فـGenesis ولا المعروض ولا الإجماع ولا قواعد الرسوم ولا الإصدار.

## 1. توافق Shanghai فالحد الأدنى

المُنفَّذ والمُختبر:

- `PUSH0` (EIP-3855): يعمل فالعقود.
- `SELFBALANCE` (EIP-1884): يرجع رصيد العقد الحالي.
- `CHAINID` (EIP-1344): يرجع `20261122` (Testnet) من إعدادات `evm/chain.js`.
- `SELFDESTRUCT` بسلوك Shanghai (قبل Cancun): ما كاينش حذف فوري أثناء التنفيذ؛ الحساب كيتسجّل فـ`execResult.selfdestruct`، الرصيد كيتحوّل للمستفيد، والحذف كيتم فآخر المعاملة. هاد السلوك كيغطي حتى الحساب اللي تعمّر فـنفس المعاملة (`create` + `SELFDESTRUCT`). `evm/execute.js` كيحذف الحسابات المُسجّلة من `EvmAccounts` بعد إرجاع النتيجة وقبل خصم الرسم.
- حدود initcode (EIP-3860): الحد الأقصى `49152` بايت (`MAX_INITCODE_SIZE`)، تكلفة `2` غاز لكل word 32 بايت فـintrinsic gas، ورمز خطأ مطبوع `INITCODE_TOO_LARGE`.
- `MCOPY` (`0x5e`) **غير مفعّل**: Cancun، والاختبار كيثبت أنه كيرجع `invalid opcode`.
- `evm/execute.js` كيستعمل `@ethereumjs/evm` 10.1.3 مع `hardfork: "shanghai"` من `evm/engine.js`.

**ملاحظة صريحة:** EIP-6780 (حذف فقط للحسابات اللي تعمّرت فـنفس المعاملة) هي Cancun، ماشي Shanghai. السلوك المطلوب فهاد الدفعة هو Shanghai: كل حساب كيتسجّل `SELFDESTRUCT` كيتم حذفه فآخر المعاملة. EIP-6780 وMCOPY وTSTORE/TLOAD وblob transactions ما كايناش.

## 2. فصل حسابات EVM على حسابات SNN

- حسابات SNN عندها مساحة عناوين `snn1` + 40 hex (`js/ledger.js`)، وحسابات EVM عندها `0x` + 40 hex (`evm/accounts.js`). التصادم مستحيل بنيوياً: كلا محلل كيرفض صيغة الآخر، والاختبار كيثبت `isValidAddress(snn1...) === true` و`isEvmAddress(snn1...) === false` والعكس.
- `EvmAccounts` (`evm/state.js`) هي الحالة الوحيدة لحسابات EVM: nonce، balance، code، storage. حسابات SNN فـ`Ledger` منفصلة تماماً (nonce وkeys وnamespace مختلف: `evm:0x...` عبر `evmLedgerKey`).
- ما كاينش أي جسر جديد ولا إصدار رصيد من العدم. القيمة كتبقى محفوظة داخل مساحة EVM: الخصم = المبلغ + الرسم، والرسم كيتخصم مرة واحدة عبر `econ/fee-policy.js`. أي تحويل بين المساحتين ما كاينش فهاد الدفعة (ما كانش موجود قبل)، والاختبارات كتأكد أن EVM ما كيخلقش قيمة: `sender + recipient = initial - fee`.

## 3. الغاز والـnonce

- **Nonce تسلسلي صارم:** `assertNonce` فـ`evm/transfer.js` كيرفض:
  - `NONCE_TOO_LOW` إلا كان nonce المعاملة أقل من nonce الحساب (إعادة استعمال).
  - `NONCE_TOO_HIGH` إلا كان أكبر (فجوة/مستقبلي).
- **Intrinsic gas دقيق** (`intrinsicGasOf` فـ`evm/execute.js`):
  - أساس `21000`.
  - calldata: `4` بايت صفر، `16` بايت غير صفر.
  - access list: `2400` لكل عنوان و`1900` لكل storage key.
  - إنشاء عقد: `32000` إضافية + `2 × ceil(initcodeBytes / 32)` (EIP-3860).
  - `GAS_TOO_LOW` إلا كان `gasLimit` أقل من intrinsic.
- **التنفيذ:** `@ethereumjs/evm` كيرجع `executionGasUsed` و`gasRefund`؛ refund كيتطبق بسقف `gasUsed / 5` (قاعدة London). `gasUsed = intrinsic + executionGasUsed - refund`.
- **الرسوم:** `fee = evmGasFee(gasUsed, effectiveGasPrice)` من `econ/fee-policy.js`. ما كاينش حساب موازي. `effectiveGasPrice` للـlegacy/2930 هو `gasPriceBase`، وللـ1559 من `chain/fees.js` (اللي كتفوّض لـ`fee-policy`).
- **فحص الرصيد المسبق:** `value + gasLimit × effectiveGasPrice <= balance`، وإلا `INSUFFICIENT_BALANCE`.
- **أكواد الخطأ المطبوعة:** `NONCE_TOO_LOW`, `NONCE_TOO_HIGH`, `GAS_TOO_LOW`, `GAS_LIMIT_TOO_HIGH`, `INITCODE_TOO_LARGE`, `INSUFFICIENT_BALANCE`, `INVALID_OPCODE` (عبر `error: "invalid opcode"`)، `out of gas`، `BAD_DATA`, `BAD_SIGNATURE`, `BAD_CHAIN`, `EVM_EXECUTION_FAILED` وغيرها.
- **مسار التحويل البسيط:** `applyTransferEntry` بقى متزامن للتحويلات بلا calldata/bypass، وكيستعمل نفس `assertNonce` ونفس `evmGasFee`. المسار الكامل فـ`applyEvmEntry` كيستعمل `applyTransferEntry` إلا كان المستلم بلا code وdata فارغة وaccess list فارغة؛ إلا كان المستلم عقد (حتى بـdata فارغة) كيتم تنفيذ الـfallback.

## 4. State Root وReceipts

- **State root:** `EvmAccounts.root()` فـ`evm/state.js` كيحسب Merkle Patricia Trie Ethereum-شكل:
  - مفتاح الحساب = `keccak256(addressBytes20)`.
  - قيمة الحساب = `RLP([nonce, balance, storageRoot, codeHash])`.
  - `storageRoot` = MPT على `keccak256(slot32) -> RLP(value)` (القيم الصفرية محذوفة).
  - `codeHash = keccak256(code)`.
  - مجموعة حسابات فارغة (ما كاينش حتى حساب EVM) كتبقى على الجذر القديم `0xa5c38c36e22792f128306cf42641a0c4252f5fe66624f4f4111a5505831642c8` باش السلاسل القديمة اللي ما فيهاش حسابات EVM (بحال golden V1 chain) ما يتبدلش عندها الـstate root ولا block hash ولا الشهادات. أول ما كيكون أول حساب EVM، الجذر كيولي MPT. جذر trie الفارغ المستعمل داخل storage root هو `0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421`.
  - الترتيب حتمي (فرز العناوين والـslots)، والاختبار كيقارن الجذر مباشرة مع `@ethereumjs/statemanager` `MerkleStateManager.getStateRoot()` لنفس الحسابات والكود والتخزين: مطابق بالضبط.
  - بعد كل بلوك، `stateRootOf` كيحسب `compositeStateRoot(next.ledger, next.evm.root())`، والـstate root كيتثبت فـ`applyBlock` وفـالتخزين وإعادة التشغيل.
- **Receipts** (`chain/receipts.js`):
  - كتحتوي: `status` (`0x1`/`0x0`)، `gasUsed`، `cumulativeGasUsed`، `effectiveGasPrice`، `baseFeePerGas`، `contractAddress`، `logs` (بعنوان العقد والـtopics والـdata وblockHash/blockNumber/transactionHash/transactionIndex/logIndex/removed)، `logsBloom` (256 بايت حسب Keccak القياسي)، `type`، `from`, `to`.
  - الترتيب هو ترتيب الإدخال فالبلوك فقط؛ مافيش أي ترتيب غير حتمي.
  - الـreceipts ما كيتخزنوش فالبلوك. نتائج التنفيذ (`status`, `gasUsed`, `logs`, `contractAddress`, `fee`) كتتعمر فـ`state.evmExecutionResults` غير فـالذاكرة، و`ChainNode` كيحتفظ بيها فـ`evmResultsByHash` من `applyBlock`/`replayChain` باش `receiptsOfBlock(block, results)` تبني نفس الـreceipt. بعد إعادة التشغيل، `replayChain` كيعاود يحسب النتائج من البلوكات المخزنة، والاختبار كيثبت أن نفس الـreceipt كيرجع بعد restart.
  - حسابات الجذر/الـreceipts كتستعمل `BigInt` وhex lowercase حتمي، بلا `Map` iteration غير مرتب فـالإخراج.

## 5. حدود الموارد

- **سقف لكل معاملة:** `TESTNET_GAS_POLICY.maxGasLimitPerTx = 3,000,000` (`checkGasLimit`)، وكيرفض `GAS_LIMIT_TOO_HIGH` قبل التنفيذ.
- **سقف لكل بلوك:** `TESTNET_GAS_POLICY.blockGasLimit = 30,000,000`؛ `applyBlockBody` كيجمع `gasLimit` المعلن لكل المعاملات عبر `checkBlockGas` **قبل** تنفيذ كل معاملة، وكيرفض البلوك كامل (`BAD_EVM_TX`) إلا تجاوز السقف.
- **عمق الاستدعاء:** EVM ديال `@ethereumjs/evm` كيحدد عمق stack بـ1024؛ والغاز المحدود كيوقف أي تكرار. اختبار عقد كيعيّط لراسو recursively كيثبت أنه كيسالي داخل `maxGasLimitPerTx` بلا تعليق.
- **Out-of-gas نظيف:** حلقة لا نهائية (`JUMPDEST PUSH1 0 JUMP`) كترجع `status: 0`, `error: "out of gas"`, `gasUsed = gasLimit`، بلا تغيير فالحالة (ما عدا nonce والرسم كما فـEthereum).
- **بلا تراكم ذاكرة:** كل معاملة عقد كتخدم على `clone()` من `EvmAccounts` وكيتم `replaceFrom` بعد النجاح فقط؛ إلا فشلت التحقق أو التنفيذ الداخلي ما كيتغير والو شي حاجة. الـEVM gas كيحدد توسع الذاكرة، وما كاينش loop فالكود بلا حد.

## 6. اختبارات العقود الذكية (حتمية، `node:test`)

`tests/b36-evm-contracts.test.js` (15 اختبار) كيغطي:

- نشر عقد (initcode → runtime) والتحقق من الكود المخزن.
- استدعاء عقد مع calldata، `SSTORE`، `LOG0`، والتحقق من الـstorage والـlogs والـgas.
- `REVERT`: يرجع الـstorage والـlogs والقيمة، لكن الـnonce كيتقدم والغاز المستهلك كيتخصم.
- استدعاء داخلي (`CALL`) لعقد آخر، وتراجع الحالة كاملة إلا رجع المستدعي (`REVERT`) — atomicity.
- قيمة مرسلة لعقد: كتبقى إلا نجح التنفيذ، وكتترجع إلا فشل.
- `PUSH0`, `CHAINID`, `SELFBALANCE`، ورفض `MCOPY`.
- `SELFDESTRUCT` Shanghai (حذف فآخر المعاملة، بما فيهم عقد تعمّر فـنفس المعاملة).
- `out-of-gas` وinfinite loop.
- nonce قديم/مستقبلي برموز مطبوعة، وفحص الرصيد، وحفظ القيمة مع الرسوم.
- EIP-3860: رفض initcode > 49152 وتكلفة 2 gas/word.
- فصل العناوين وعدم خلق قيمة.

`tests/b36-evm-chain-state-receipts.test.js` (4 اختبارات) كيغطي:

- مطابقة MPT root مع `MerkleStateManager`.
- نشر واستدعاء عبر بلوكات معتمدة مع receipts حقيقية، logsBloom، gasUsed، state root بعد كل بلوك، totals، وإعادة التشغيل.
- رفض بلوك فاشل كامل وبقاء الـtip والحالة بلا تغيير.
- حدود per-tx/per-block/recursion.

## 7. التحقق من انتقال الحالة

- كل معاملة ناجحة: `sender` كيتخصم منو `value + fee`، `recipient`/العقد كيتزاد `value`، `nonce` +1، والـstorage/logs كيتطبقو.
- معاملة `REVERT`: ما كيتبدل والو من الحالة/الـlogs/القيمة، ولكن `nonce` +1 والرسم الحقيقي كيتخصم.
- بلوك فيه معاملة غير صالحة (nonce غلط، gas زايد، توقيع غلط، initcode كبير...): `applyBlock` كيرمي `BAD_EVM_TX` والـstate root والـtip وكتبقى كما كانت.
- إعادة تشغيل السلسلة (`replayChain`) كتعطي نفس الـstate root ونفس الـreceipts؛ ومجموع `gasUsed × gasPrice` فـreceipts كيساوي مجموع الرسوم المخصومة، والمبلغ الإجمالي محفوظ إلا الرسم.

## 8. شنو مغطى وشنو لا (بصراحة)

**مغطى ومختبر:** Shanghai minimum أعلاه، نشر/استدعاء/REVERT/logs/internal CALL/value/atomicity، MPT state root مطابق لـEthereum tooling، receipts بالحقول المطلوبة، gas/nonce دقيق، حدود الموارد، انتقال الحالة وإعادة التشغيل.

**ماشي مغطى / ماشي مدعوم:**

- توافق Ethereum كامل **لا**. ما كاينش Cancun (`MCOPY`, `TSTORE`, `TLOAD`, EIP-6780, transient storage, blobs/EIP-4844).
- ما كاينش `eth_call`/`eth_estimateGas` للعقود ولا `eth_getCode` كيرجع كود حقيقي (باقي `0x`)؛ هاد الدفعة كتغطي تنفيذ العقود داخل البلوكات وطبقة الحالة، ماشي كل JSON-RPC.
- `eth_sendRawTransaction` والـmempool باقين كيقبلو التحويلات البسيطة فقط؛ معاملة عقد عبر RPC كترفض. البلوكات من الأقران/المنتج المحلي عبر `buildBlock`+`applyBlock` كتقبل معاملات العقود الموقعة (legacy) وكتعطي receipts.
- ما كاينش typed contract tx (2930/1559 بcalldata أو إنشاء) فـمسارات decode/JSON-RPC؛ typed باقي للتحويلات البسيطة.
- `receiptsRoot` فـheader ديال `eth_getBlockByNumber` باقي صفر وما كيتحسبش؛ `logsBloom` ديال header ما كيتجمعش من الـreceipts (الـreceipt نفسه فيه logsBloom صحيح).
- ما كاينش precompiles مضمونة/مختبرة ولا tracing/debug ولا state history للـ`eth_call`، ولا جسر قيمة بين SNN وEVM.
- **تغيير مقصود فـB36:** جذر حسابات EVM غير الفارغ ولى MPT (Merkle Patricia Trie) بدل SHA-256 على JSON؛ هادشي مطلوب صراحة فالبند 4. السلاسل اللي ما فيها حتى حساب EVM كتبقى على الجذر القديم بلا تغيير. حقول البلوك، تنسيق المعاملات، Genesis، المعروض، الإجماع، قواعد الرسوم، والإصدار ما تبدلاتش؛ زيادة `data` اختيارية فإدخال EVM فقط.

## تحديث Piece 23

الفجوات المذكورة أعلاه فـJSON-RPC (استدعاء/إنشاء العقود عبر RPC، typed contract tx، `eth_getCode` الحقيقي، `eth_call`/`eth_estimateGas` للعقود، `eth_getLogs`، و`logsBloom`/`receiptsRoot` فالترويسة) تسدّت فـPiece 23. راجع [piece23-evm-hardening.md](piece23-evm-hardening.md). باقي بدون تغيير: لا Cancun، لا جسر قيمة، ولا تغيير فـGenesis/الإجماع/تنسيق البلوك.

## الاختبارات

- `tests/b36-evm-contracts.test.js`: 15 اختبار.
- `tests/b36-evm-chain-state-receipts.test.js`: 4 اختبارات.
- تحديث متوقع واحد: `tests/evm-transfer.test.js` كيرفض replay بـ`NONCE_TOO_LOW` بدل `BAD_NONCE` (الرمز الجديد المطبوع).
