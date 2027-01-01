# توافق EVM في SmartNode: حالة المراحل

هذا المجلد يتتبع مواصفة "توافق EVM" مرحلةً مرحلةً. الهدف: دعم MetaMask وTrust Wallet وBinance Web3 Wallet دون استبدال محرك SmartNode أو Hybrid PoW+PoS أو قواعد الإجماع أو اقتصاد SNN، وبدون أي نشر على Mainnet. كل ما هنا يخص الـTestnet الجديدة (Chain ID 20261122) فقط، والـTestnet الحالية لم تتغير.

| المرحلة | الوصف | الحالة | الدليل |
|---|---|---|---|
| A | تحليل المعمارية والتوافق | **منجزة** (تقرير) | [01-architecture-analysis.md](01-architecture-analysis.md) |
| B | تصميم الحسابات والتوقيعات | **تصميم مقترح، بانتظار قرارات المالك** | [02-account-signature-design.md](02-account-signature-design.md) |
| C | دمج محرك EVM | **مدموجة في `main`**، بانتظار قبول المالك للتقرير | [04-phase-c-report.md](04-phase-c-report.md) |
| D | Ethereum JSON-RPC | **قيد التنفيذ**: منجز منه قراءة الحالة وإرسال التحويلات البسيطة والإيصالات، وما زال ناقصاً عقود وسجلات | [03-approved-decisions-and-checks.md](03-approved-decisions-and-checks.md) |
| E | المعاملات والرسوم مع حالة SmartNode | **لم تبدأ** (تحتاج قرار الرسوم) | — |
| F | اختبارات العقود والمحافظ | **غير ممكنة من هذه البيئة**: تحتاج متصفحاً مع إضافات المحافظ، وRPC حياً | — |
| G | الأمن والأداء | **لم تبدأ**، وتحتاج تدقيقاً خارجياً في النهاية | — |
| H | توثيق إضافة الشبكة إلى المحافظ | **مسودة موجودة**، والربط الفعلي بالمحافظ لم يُختبر | [05-wallet-network-guide.md](05-wallet-network-guide.md) |

## ما هو منجز في المرحلة D

- `eth_chainId` و`eth_blockNumber` و`eth_gasPrice` و`net_version`.
- `eth_getBalance` و`eth_getTransactionCount` بالوسمين `latest` و`pending`.
- `eth_sendRawTransaction` للتحويلات الموقّعة من نوع legacy بسعر الغاز الثابت للـTestnet.
- `eth_estimateGas` و`eth_call` للتحويلات البسيطة فقط: بلا بيانات استدعاء، وبلا إنشاء عقود.
- `eth_getTransactionReceipt`: إيصالات مشتقة من الكتل المؤكدة، ولا تُخزَّن فيها.

## ما ينقص في المرحلة D

- استدعاء العقود وإنشاؤها، وسجلات الأحداث (logs)، ومعاملات EIP-2718 من النوع المُكتوب.
- قرار المالك بشأن نطاق استدعاء العقود، لأنه يحدد مدى توافق المحافظ.

**تحديث Piece 23:** أُضيف مسار RPC للعقود (نشر واستدعاء legacy وtyped)، و`eth_getCode` يعيد الكود الحقيقي، و`eth_call`/`eth_estimateGas` يحاكيان العقود، و`eth_getLogs` يقرأ السجلات من الإيصالات، و`logsBloom`/`receiptsRoot` مشتقان في ترويسة JSON-RPC. التفاصيل في [../security/piece23-evm-hardening.md](../security/piece23-evm-hardening.md).

**تحديث Piece 24 (الجزء A):** أُضيفت قراءات `eth_getBlockByHash` و`eth_getTransactionByBlockHashAndIndex` و`eth_getTransactionByBlockNumberAndIndex` و`eth_feeHistory` و`eth_maxPriorityFeePerGas`، وأصبح `eth_getBlockByNumber(..., true)` يعيد كائنات المعاملات الكاملة. `blockHash` في المعاملات والإيصالات والسجلات أصبح بادئة `0x`. كل الأخطاء الجديدة تحمل `error.data.reason` ثابتاً، والطرق ترفض على السلاسل غير المفعّلة لـEVM. التفاصيل في [../security/piece24-evm-completion.md](../security/piece24-evm-completion.md).

**تحديث Piece 24 (الجزء B):** معاملات EVM المعلقة (legacy وEIP-1559 وEIP-2930) تُحفظ الآن داخل لقطة `mempool.json` الدائمة الموجودة مع sidecar الارتفاع العالي، وتُستعاد بعد restart العادي أو crash قوي. تُرفض الملفات التالفة أو المقتطعة أو المرجعة بأكواد `MEMPOOL_*` ثابتة، وفشل الكتابة يوقف العقدة ولا يقبل المعاملة. لا توجد mempool ثانية ولا تخزين ثانٍ ولا رفع لحدود. التفاصيل في [../security/piece24-evm-completion.md](../security/piece24-evm-completion.md).

**ما بقي من Piece 24:** الجزء C (اختبار حتمي لعقدتين بلا مؤقتات أو عشوائية)، والجزء D (فحوصات برمجية وجدول توافق المحافظ).

**تحديث Piece 25:** أُضيف اختبار حتمية لعقدتين مستقلتين ببذور ثابتة وبلا مؤقتات أو ساعة جدارية: legacy وEIP-1559 وEIP-2930 وإنشاء عقود واستدعاءات وفشل/out-of-gas/revert، مع تكرار ثلاث مرات وتطابق جذور الحالة والإيصالات وlogsBloom وhashes، وتسليم كتل خارج الترتيب أو مكرر ينتهي لنفس الجذر، وانحراف جذر الحالة يفشل بـ`BAD_STATE_ROOT`. كما أُضيف اختبار توافق محافظ حتمي offline وجدول المدخلات/النتيجة/كود السبب/الملاحظات في [06-wallet-compatibility-conformance.md](06-wallet-compatibility-conformance.md). لا تغيير على السلوك الإنتاجي أو الحدود أو التوقيع أو الإجماع أو الاقتصاد؛ `EVM_TX_ENABLED` ما زال `false`. الفجوات المتبقية موثقة في نفس الملف.

**تحديث Piece 26:** أُضيفت أكواد `error.data.reason` ثابتة لأخطاء فك ترميز RPC المتبقية: `BAD_RAW` و`BAD_CHAIN` و`BAD_SIGNATURE` و`BAD_TYPE` و`BAD_DECODE` و`BAD_PRIORITY` و`BAD_FEE` و`BAD_GAS_PRICE` و`BAD_FILTER_ADDRESS`، مع التحقق من checksum EIP-55 للعناوين المختلطة الحروف ورفضها بـ`BAD_ADDRESS_CHECKSUM` وإبقاء العناوين lowercase/uppercase تعمل كما هي. توقيع EIP-191/EIP-712 ما زال غير مدعوم ويُرجع استجابة `METHOD_NOT_FOUND` مثبتة وموثقة. لا تغيير على `EVM_TX_ENABLED` أو Genesis أو الإجماع أو التوقيع أو الاقتصاد. التفاصيل في [06-wallet-compatibility-conformance.md](06-wallet-compatibility-conformance.md).

## ما يمنع الإكمال الآن

1. **قرارات المالك:** الرسوم (توزيع 85/10 مع الحرق، وحدود متحكم الرسوم)، ونسبة PoW/PoS، وطول الحقبة، وتمويل العجز، وتأكيد جدول الهاردفورك (`shanghai` وكلها عند الكتلة صفر).
2. **اختبار الشبكة الحقيقية:** عقد عمليات منفصلة تتبادل المعاملات عبر الشبكة، وهذا لم يُنجز بعد.
3. **تخزين حالة EVM:** الحالة تُعاد بناؤها من الكتل عند كل تشغيل، ولا يوجد تخزين دائم مصمم بعد.
4. **المحافظ الخارجية:** اختبار MetaMask وTrust Wallet وBinance Web3 يحتاج متصفحاً وإضافات وRPC عاماً، وهذا خارج البيئة الحالية.
5. **تعدد الأجهزة:** اختبار توافق المدققين يحتاج أجهزة مستقلة.

## ما لا يُعلن

- لا يُعلن نجاح ربط أي محفظة، لأنه لم يُختبر فعلياً.
- لا يُعلن أن Binance سيدعم العملة، فهذا قرار خارجي لا علاقة له بتوافق المحفظة.
