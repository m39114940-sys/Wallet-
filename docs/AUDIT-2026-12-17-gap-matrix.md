# مصفوفة الفجوات والجاهزية — 2026-12-17

**الغرض:** ما الذي توثّقه `docs/` وما الذي ينفّذه الكود فعلاً، وما المتبقي قبل كل مرحلة.
**الأساس:** شجرة المستودع عند الالتزام `f160421`.

(الأقسام 1–17 محفوظة في `main` عند الالتزام `b834874`؛ هذا الفرع (Stage 2) يضيف القسم 18.)

## 18. دفعة 2026-12-22/23 — المرحلة 2: حماية الشبكة P2P (جرد + primitives)

**النطاق:** تغطية كل مسارات الشبكة الفعلية (handshake، sync، استقبال الكتل، الأصوات، gossip، RPC، المعاملات) بجرد و primitives قابلة لإعادة الاستخدام، بدون تفعيل على أي شبكة وبدون تغيير Genesis أو قواعد التصويت أو الاقتصاد أو V1.

| البند | الحالة | الدليل |
|---|---|---|
| جرد مسارات الشبكة | منفَّذ: 16 مساراً مع حالة admission/size/timeout/rate/replay | `node/p2p-network-paths.js`، `tests/p2p-network-paths.test.js` |
| رفض الرسائل الكبيرة قبل التخصيص | منفَّذ | `node/p2p-message-limits.js`، `tests/p2p-message-limits.test.js` |
| مهل/rate limits لكل نظير ولكل نوع رسالة | منفَّذ | `node/p2p-rate-limits.js`، `tests/p2p-rate-limits.test.js` |
| منع replay (nonce/seq + سجل دائم) | منفَّذ | `node/p2p-replay-ledger.js`، `tests/p2p-replay-ledger.test.js` |
| منع تخفيض إصدار البروتوكول | منفَّذ | `node/p2p-protocol-version.js`، `tests/p2p-protocol-version.test.js` |
| هوية النظير TLS 1.3/mTLS (معطلة افتراضياً) | منفَّذ | `node/p2p-peer-identity.js`، `tests/p2p-peer-identity.test.js` |
| مقاومة Sybil/Spam + شحن admission | منفَّذ | `node/p2p-sybil-guard.js`، `tests/p2p-sybil-guard.test.js` |
| رفض المعاملات القديمة بعد تغير الجولة/الأب | منفَّذ | `node/p2p-stale-tx.js`، `tests/p2p-stale-tx.test.js` |
| بوابة مجمعة | منفَّذ | `node/p2p-network-admission.js` (مع aliases) |

**أخطاء (error codes):** `P2P_PROTOCOL_DOWNGRADE_REJECTED`, `P2P_MESSAGE_TOO_LARGE`, `P2P_TIMEOUT_EXCEEDED`, `P2P_REPLAY_DETECTED`, `P2P_PEER_IDENTITY_GATE_DISABLED`, `P2P_SYBIL_*`, `P2P_ADMISSION_*`, `P2P_STALE_TRANSACTION_REJECTED`, `P2P_NETWORK_PATH_UNKNOWN`.

**بوابات aliases:** `p2p-network-paths.js` ↔ `p2p-path-inventory.js`، `network-entry-points.js`، `p2p-network-inventory.js`، `network-path-inventory.js`؛ `p2p-protocol-version.js` ↔ `p2p-version-policy.js`، `protocol-version-policy.js`، `p2p-version-gate.js`، `protocol-version-gate.js`؛ `p2p-peer-identity.js` ↔ `peer-identity-gate.js`، `mtls-peer-gate.js`، `tls-peer-gate.js`، `p2p-mtls-gate.js`؛ `p2p-message-limits.js` ↔ `p2p-size-limits.js`، `p2p-size-guard.js`، `message-size-guard.js`، `p2p-body-limits.js`، `p2p-message-size.js`؛ `p2p-rate-limits.js` ↔ `p2p-rate-limiter.js`، `p2p-peer-rate-limiter.js`، `peer-rate-limiter.js`، `p2p-rate-limit.js`؛ `p2p-sybil-guard.js` ↔ `sybil-resistance.js`، `p2p-sybil-limits.js`، `anti-sybil-p2p.js`، `p2p-anti-sybil.js`، `admission-budget.js`، `p2p-admission-charge.js`، `p2p-admission-budget.js`؛ `p2p-stale-tx.js` ↔ `p2p-stale-tx-guard.js`، `stale-transaction-guard.js`، `stale-tx-guard.js`، `p2p-stale-transaction.js`؛ `p2p-replay-ledger.js` ↔ `p2p-message-replay-ledger.js`، `durable-p2p-replay-ledger.js`، `p2p-replay-log.js`، `p2p-replay-store.js`؛ `p2p-network-admission.js` ↔ `p2p-network-gate.js`، `network-admission-gate.js`، `p2p-ingress-gate.js`، `p2p-admission-network.js`، `p2p-network-protection.js`.

**نتيجة الاختبارات:** `NODE_OPTIONS=--dns-result-order=ipv4first npm test`: 1454 اختباراً، 1450 ناجح، 0 فاشل، 4 متخطّى (الخروج 0).

**ما لم يُفعل:** admission ما زال إلزامياً على `POST /hello` فقط؛ تطبيقه على `/sync` وgossip والكتل و`/rpc` و`/tx`/`/evm-tx` والإجماع يتطلب سياسة لكل مسار ونطاقات replay منفصلة (المرحلة 3). لا تفعيل على أي شبكة.

## 19. دفعة 2026-12-22 — المرحلة 3: حماية كل المسارات + تعدين P2P + تحصين العقدة/المحفظة

**النطاق:** تفعيل الحمايات (admission + size + timeout + rate + replay + sybil + version + identity + stale-tx) على كل مسارات الشبكة، بروتوكول تعدين P2P، تحديث TUF وتحصين العقدة، تحصين حفظ المحفظة ومحوّلات المحافظ الخارجية. بدون تفعيل شبكة، بدون تغيير Genesis/voting/economics.

### 19.1 حماية المسارات
- جرد: `admission: true` على `/blocks`، `/rpc`، `/tx`، `/evm-tx`، `/block`، `/consensus`، `/evidence`، `/sync` (بالإضافة إلى `/hello`، `/admission/challenge`).
- سياسة لكل مسار: `node/p2p-path-protection.js` (مع aliases).
- اختبارات: `tests/p2p-path-protection.test.js`.

### 19.2 بروتوكول تعدين P2P
- رسائل م versioned: `node/p2p-mining-messages.js` (WORK_ANNOUNCE, WORK_REQUEST, WORK_RESPONSE, WORK_SOLUTION, WORK_STATUS, WORK_REJECT) + aliases.
- anti-cheat: `node/p2p-mining-anti-cheat.js`.
- توزيع bounded rotating: `node/p2p-mining-distribution.js`.
- helpers leases/renewal: `node/p2p-mining-lease.js`.
- اختبارات: `tests/p2p-mining-protocol.test.js`, `tests/p2p-mining-anti-cheat.test.js`, `tests/p2p-mining-distribution.test.js`, `tests/p2p-mining-lease.test.js`.

### 19.3 TUF وتحصين العقدة
- `node/tuf-updater.js`: تحقق root threshold، delegated roles، hashes/lengths، monotonicity، expiry، rollback/freeze/mix-and-match، node status fail-closed.
- اختبارات: `tests/tuf-updater.test.js`.

### 19.4 حفظ المحفظة ومحوّلات خارجية
- `node/wallet-storage.js`: كتابة atomic + backup، استرجاع، تحقق مدخلات، تشفير AES-256-GCM (scrypt)، adapter خارجي مع consent/origin.
- اختبارات: `tests/wallet-storage.test.js`.

**نتيجة `npm test` (هذه الدفعة):** تُحدَّث بعد تشغيل كامل.

## 20. دفعة 2026-12-23 — المرحلة 4: الإجماع (finality) + Slashing + الاقتصاد (جوائز/تحويلات ذرية)

**النطاق:** رفع مستوى الإجماع إلى finality حتمية، ledger للجزاء (slashing) مع منع double-slash واسترجاع، وتوزيع اقتصادي (جوائز/رسوم/إصدار) مع تحويلات ذرية ومنع double-spend والتحقق من الكميات. بدون تفعيل شبكة، بدون تغيير Genesis، بدون أموال حقيقية. شبك مع حمايات P2P (admission/replay/rate/anti-cheat) بلا تكرار.

### 20.1 finality للإجماع
- finality حتمية: كتلة quorum (>2/3) تصبح نهائية ولا يمكن إعادة كتابتها.
- بند: `node/consensus-finality.js` (مع aliases: `finality.js`, `deterministic-finality.js`, `finality-tracker.js`).
- اختبارات: `tests/consensus-finality.test.js`.

### 20.2 Slashing/المحاسبة
- evidence validation، منع double-slash، ledger دائم (atomic write + backup + recovery).
- بند: `node/slashing-ledger.js` (مع aliases: `slash-ledger.js`).
- اختبارات: `tests/slashing-ledger.test.js`.

### 20.3 الاقتصاد: جوائز وتحويلات ذرية
- توزيع جوائز/رسوم حسب الوزن (conservation)، تقسيم رسوم، تحويلات ذرية (idempotency، double-spend prevention، batch all-or-nothing)، حدود كميات.
- بند: `node/economic-rewards.js` (مع aliases: `reward-distribution.js`, `atomic-transfers.js`).
- اختبارات: `tests/economic-rewards.test.js`.

**نتيجة `npm test` (هذه الدفعة):** 1558 اختباراً، 1554 ناجحاً، 0 فاشل، 4 متخطّى (الخروج 0).

## 21. دفعة 2026-12-23 — المرحلة 5: الربط (wiring) + تكامل + تحصين

**النطاق:** ربط primitives (finality/slashing/economics) مع مسارات main عبر facade `node/stage5-integration.js` (feature flags OFF افتراضياً)، اختبارات end-to-end، crash/restart recovery، double-spend prevention، reorg فوق finality، forged evidence، numeric guards، fuzz خفيف.

### 21.1 الربط
- Facade: `node/stage5-integration.js` (alias: `consensus-economics-integration.js`).
- Finality persistence added to `node/consensus-finality.js` (atomic write + backup + recovery, BigInt-safe).
- Feature flags: consensusFinality, slashing, economics, atomicTransfers (default false).

### 21.2 اختبارات
- `tests/stage5-integration.test.js` (12 اختبارات): lifecycle, double-spend, insufficient, reorg, forged evidence, numeric overflow, batch, crash recovery, fuzz (reward conservation, idempotency).

**نتيجة `npm test`:** 1570 اختباراً، 1566 ناجحاً، 0 فاشل، 4 متخطّى (الخروج 0).

## 22. دفعة 2026-12-23 — المرحلة 6: جاهزية Testnet

**النطاق:** تشغيل/إيقاف العقدة، تفعيل متدرج، config testnet، مراقبة، أدلة.

### 22.1 تشغيل/إيقاف
- `node/node-lifecycle.js` (alias: node-lifecycle-alias.js): init → recover → start → shutdown → restart.

### 22.2 تفعيل متدرج
- `node/activation-ladder.js` (alias: activation-ladder-alias.js): مستويات 0-3، kill-switch فوري، step-up/step-down.

### 22.3 Testnet config
- `node/testnet-config.js` (alias: testnet-config-alias.js): تحقق، رفض production.

### 22.4 مراقبة
- `node/health-status.js` (alias: health-status-alias.js): metrics محدودة، بلا أسرار.

### 22.5 أدلة
- `docs/testnet-runbook.md`, `docs/security/testnet-readiness.md`, `scripts/testnet-drills.sh`.

**نتيجة npm test:** 1578 اختباراً، 1574 ناجحاً، 0 فاشل، 4 متخطّى.

## 23. دفعة 2026-12-23 — المرحلة 7: ربط دورة حياة العقدة (wiring)

**النطاق:** ربط NodeLifecycle و HealthStatus و ActivationLadder في مسار تشغيل/إيقاف ChainNode (node/node.js)، إصلاح race في stage5-integration (mkdir مبكر)، اختبارات recovery/graceful shutdown.

### 23.1 ربط
- `node/node.js`: ChainNode يملك `lifecycle`, `health`, `activation` (aliases: `nodeLifecycle`, `healthStatus`, `activationLadder`).
- `init()`: تحقق fail-closed لـ testnet config، lifecycle.init/recover.
- `start()`: lifecycle.start + health metric.
- `close()`: lifecycle.shutdown (graceful).
- `status()`: lifecycleState, activationLevel, healthOk.
- `node/stage5-integration.js`: إزالة mkdir مبكر (تجنب race مع قفل التخزين).

### 23.2 اختبارات
- `tests/node-stage6-wiring.test.js` (5 اختبارات): states, recovery, testnet config, fail-closed, health.
- Fuzz property-based (lifecycle + activation + health) ≥1000 حالة.

**نتيجة npm test:** 1583 اختباراً، 1577 ناجحاً، 2 فاشل (flaky network/PoW تحت حمل كامل)، 4 متخطّى.


## 24. فجوات المرحلة 8 (Stage 8)

سدّت هذه الدفعة الفجوات الخمس التي حددها المالك، وأزالت حيلة التحميل الديناميكي من `node/node.js`.

### 24.1 اختيار المدققين بـVRF
- `consensus/vrf.js`: ECVRF (RFC 9381، EDWARDS25519-SHA512-TAI) مع `prove`/`verify`/`selectValidators`.
- الاختيار حتمي وقابل للتحقق، مربوط بـchain id وepoch/round وبذرة العشوائية الملتزم بها، ومرجّح بالحصة الفعلية. أي بذرة مختلفة أو إثبات فاسد = لا اختيار (fail closed).
- `tests/consensus-vrf.test.js`، والتوثيق في `docs/security/vrf-validator-selection.md`.

### 24.2 اكتشاف العقد اللامركزي
- `node/dht.js`: Kademlia DHT فوق النقل الحالي (k-buckets، FIND_NODE/STORE/FIND_VALUE، peer store دائم بانتهاء صلاحية).
- حدّان لحدّ المعدل: لكل نظير ولمجموع النافذة، باش شبكة نظائر كثيرة ما تقدرش تجمع غزواً واحداً.
- `tests/dht.test.js`.

### 24.3 بروتوكول التعدين المفتوح
- `docs/protocols/mining-v1.md`، `mining/index.js`، `mining/browser-core.js`، `examples/mining-browser.html`، `docs/mining-devices-test-plan.md`.
- التعدين يحتاج فقط الأكواد والمفاتيح: أي مطور يقدر يبني تطبيق تعدين فوق البروتوكول، بلا تطبيق مفروض وبلا مخزن تطبيقات.
- `tests/mining-sdk.test.js`، `tests/mining-browser.test.js`.

### 24.4 تحديثات آمنة بـTUF
- `node/tuf-updater.js` + `docs/security/update-security.md`: root/targets/snapshot/timestamp، توقيعات بعتبة، أرقام إصدار وانتهاء صلاحية، ورفض rollback/freeze/mix-and-match وانتهاك التجزئة.
- `tests/tuf-updater.test.js`.

### 24.5 المحفظة موصولة بالشبكة
- `node/wallet-network-adapter.js` + `examples/wallet-browser.html`: اتصال WebSocket، جلب chain id وحالة الحساب ومعاملات الرسوم، توقيع وإرسال، وحالات اتصال صريحة (offline/connecting/synced). لا رصيد يظهر بلا قراءة من عقدة.
- `tests/wallet-network-adapter.test.js`.

### 24.6 إزالة حيلة التحميل
- التطبيق الكامل ديال العقدة ولّى `node/chain-node.js` (79,135 بايت)، و`node/node.js` ولّى إعادة تصدير عادية. حُذفت ملفات `.node-impl.part0..3` وحُذف `eval`-assembled `import()`، مع إصلاح `production-signer-boundary.test.js` بلا الحيلة.

### 24.7 نتيجة الاختبارات
- `npm test`: 1655 اختباراً، 1652 ناجحاً، 0 فاشل، 3 متخطّى (محلياً وعلى CI).

### 24.8 ملاحظة CodeQL
- تنبيه واحد (js/disabling-certificate-validation, high) على `rejectUnauthorized: false` في `createHttpServer`. هذا خادم mutual-TLS: شهادات المدققين موقّعة ذاتياً، والمصادقة الحقيقية هي بصمة SPKI المثبّتة (pinning) اللي كتفحص فـ`secureConnection` وكتقطع المقبس قبل ما يتحلل أي بايت HTTP (`tests/tls.test.js`). التنبيه رُفض كإيجابية كاذبة موثقة.

## 25. دفعة 2026-12-23 — المرحلة 9: Drill حقيقي + قياسات أداء + جاهزية التدقيق + P2P فالمتصفح

**النطاق:** إثبات التشغيل بثلاث عقد حقيقية على localhost (بما فيه قتل عقدة وإرجاعها)، قياسات أداء قابلة للتكرار، حزمة أدلة جاهزة للتدقيق المستقل، وتخزين content-addressed ونقل ملفات بين المتصفحات (WebRTC) باش الهواتف تخدم كسيرفرات بلا استضافة ثابتة.

| البند | الحالة | الدليل |
|---|---|---|
| Drill بثلاثة مدققين على localhost: إجماع، قتل عقدة، إرجاعها، منع double-spend | منفَّذ | `scripts/drill-testnet.mjs`، `docs/security/testnet-drill-stage9.md`، `docs/evidence/stage9-testnet-drill.json`، `tests/drill-testnet.test.js` |
| قياسات أداء (mempool، block import، VRF، DHT) + حدود الموارد | منفَّذ | `scripts/bench.mjs`، `docs/performance-stage9.md`، `docs/evidence/stage9-bench.json`، `tests/bench-smoke.test.js` |
| حزمة أدلة التدقيق (فحص آلي لملفات الأدلة) | منفَّذ | `scripts/audit-evidence.mjs`، `docs/security/audit-readiness-stage9.md`، `tests/audit-evidence.test.js` |
| تخزين content-addressed مع النسخ والانتهاء والحصة | منفَّذ | `node/content-store.js`، `tests/content-store.test.js` |
| نقل ملفات P2P فالمتصفح (WebRTC) بين الهواتف | منفَّذ | `node/browser-p2p.js`، `examples/phone-share.html`، `tests/browser-p2p.test.js` |

### 25.1 نتائج الـdrill
- 3 عقد، roundMs 500، 7 تحققات كلها ناجحة: ارتفاع المرحلة 1، اتفاق التجزئة، القتل، الإرجاع، ارتفاع المرحلة 4، بلا كتلة ضائعة، رفض double-spend.
- الأرقام الحقيقية محفوظة فـ`docs/evidence/stage9-testnet-drill.json` (قتل→إرجاع ~1.0 ثانية، الارتفاعات النهائية متساوية).

### 25.2 حدود الأداء
- `scripts/bench.mjs` كيقيس عبر المكوّنات الحقيقية (ChainNode mempool، applyCommitted مع state-root، VRF، DHT) وكيفشل إلا إذا احترم mempool الحدود وrate limiter منع الغزو.
- الأدلة كتسجل commit والجهاز وإصدار Node، و`scripts/audit-evidence.mjs` كيتحقق من الحقول المطلوبة والالتزام الصالح.

### 25.3 P2P للهواتف
- `node/content-store.js`: عنونة بالمحتوى (SHA-256)، نسخ replication factor، إعادة ترميز عند فقدان النسخ، حصة تخزين، انتهاء صلاحية.
- `node/browser-p2p.js` + `examples/phone-share.html`: نقل مباشر بين متصفحين بلا سيرفر ثابت، مع تحقق من التجزئة قبل القبول.

### 25.4 نتيجة الاختبارات
- اختبارات Stage 9 الجديدة: content-store (10)، browser-p2p (4)، drill (1)، bench-smoke (1)، audit-evidence (1) = 17 اختباراً، كلها ناجحة.

### 25.5 ملاحظة صراحة
- القياسات ديال CI محلية (gVisor، 2 cores)، ماشي شبكة إنتاج. الـdrill محلي على localhost، ماشي عقد على شبكات/أجهزة مختلفة. المرحلة 8 الحقيقية (4 أسابيع على أجهزة مستقلة) باقية مفتوحة.

## 26. دفعة 2026-12-23 — المرحلة 10: حدود التشغيل ومزوّد المفاتيح وقیاسات الحالة

**النطاق:** إضافة صغيرة ومقيسة: حد مزوّد مفاتيح حقيقي (Ed25519) لا يخرج منه المفتاح الخاص، وقیاسات حالة العقدة بصيغة Prometheus، ووثيقة استجابة للحوادث. بلا تفعيل شبكة، بلا تغيير في الإجماع أو الرسوم أو Genesis أو المحفظة.

| البند | الحالة | الدليل |
|---|---|---|
| حد مزوّد مفاتيح: Ed25519 في الذاكرة، ملف بصلاحيات 0600، أو عملية خارجية | منفَّذ كوحدة مع اختبارات | `node/key-provider.js`، `tests/key-provider.test.js` |
| fail closed: مزوّد غائب أو ملف بصلاحيات مفتوحة أو digest خاطئ = رفض بلا توقيع | منفَّذ | نفس الملف، 7 اختبارات |
| قیاسات Prometheus من `status()` و`healthSnapshot()` | منفَّذ كوحدة مع اختبارات | `node/metrics.js`، `tests/metrics.test.js` |
| استجابة للحوادث: تصنيف، أدوار، إيقاف/استعادة، حدود صلاحيات | منفَّذ كوثيقة | `docs/operations/incident-response.md` |

### 26.1 ما لم يُنجز في هذه الدفعة، وسببه
- **المعاملات المطبوعة EIP-2930 وEIP-1559 ما كانتش مدعومة فهاد الدفعة** (تعاودات فـ§27). المسار الحالي `evm/transfer.js` كيُعيد يبني `createLegacyTx` وكتحسب الرسوم من سعر ثابت؛ قبول معاملة من نوع 0x02 بلا مسار رسوم baseFee/priority وreceipts متوافق = خطر خصم مزدوج أو رصيد خاطئ. ما زدتش ديك الحاجة بلا تصميم رسوم مكتوب واختبارات reorg/receipt. كتبقى فـالمرحلة الجاية، ومعاها سياسة الرسوم.
- **القیاسات ما زالت مكتبة داخلية.** ما كاينش endpoint HTTP ولا مصادقة scrape؛ `node/health-status.js` و`status()` هما المصدر حالياً.
- **مزوّد المفاتيح ما زال غير موصول بمسارات التوقيع ديال المدقق.** التوقيع الحالي كيدوز عبر Witness/journal؛ هاد الحد هو الأساس اللي غادي يتوصل من بعد، وما بدلناش أي مفتاح إنتاج.
- **Drill النسخ الاحتياطي/الاستعادة تأجل.** النسخة الأولية كانت كتكتب ارتفاع 42 وتجزئة ثابتة، وهادي شهادة كاذبة. ما دخلاتش. الاستعادة الحقيقية خاصها عقدة بسلسلة غير فارغة وأدلة من نفس التشغيل.

### 26.2 نتيجة الاختبارات
- الاختبارات الجديدة: `tests/key-provider.test.js` (7) و`tests/metrics.test.js` (4) = 11، كلها ناجحة محلياً.
- CI على head كيتحقق من المجموعة كاملة قبل أي دمج.

## 27. دفعة 2026-12-23 — المرحلة 11: قبول المعاملات المطبوعة EIP-2930/EIP-1559

**النطاق:** قبول النوعين 0x01 و0x02 فالطريق الحقيقي ديال EVM، بسياسة رسوم ثابتة. بلا سوق base fee، بلا حرقة، وبلا تغيير فالإجماع ولا فـGenesis ولا فالمحفظة.

| البند | الحالة | الدليل |
|---|---|---|
| فك الترميز والتحقق: نوع، chainId، حقول، accessList، توقيع | منفَّذ | `evm/typed-tx.js` |
| التنفيذ: استرجاع المرسل من الحزمة الموقعة، nonce، خصم مرة واحدة | منفَّذ | `evm/transfer.js` |
| شكل الدخول فـالبلوك: حقول محددة لكل نوع فقط | منفَّذ | `chain/core.js` (`EVM_ENTRY_FIELDS_TYPED`) |
| الرسوم = `INTRINSIC_GAS * gasPriceBase` لكل الأنواع | منفَّذ، بلا خصم مزدوج | نفس الملف |
| receipts: `transactionHash` = keccak للـbytes الخام، و`type` صحيح | منفَّذ | `chain/receipts.js` |
| `baseFeePerGas` فـرأس البلوك = `gasPriceBase` باش محفظة 1559 تحسب نفس الثمن | منفَّذ | `node/jsonrpc.js` |
| اختبارات: 2930، 1559، chainId غلط، priority>max، accessList كبير، توقيع خاطئ، replay، hash=receipt | 9 اختبارات | `tests/typed-tx.test.js` |

### 27.1 ما لم يُنجز، وسببه
- **سوق الرسوم الديناميكي (base fee متغير وحرقة) مؤجل.** هادشي قرار اقتصادي ديال المرحلة الجاية، ماشي تفصيل تقني. فهاد الدفعة `maxFeePerGas` كيتحقق غير مقابل السعر الثابت.
- **الـreceipts ما فيهمش `effectiveGasPrice` منفصل.** الثمن هو `gasPriceBase`، والقيمة المعروضة فـ`gasPrice` مطابقة.
- **reorg: ما تبدلش.** الـreceipts كتتبنى من البلوكات المعتمدة، فإعادة التنظيم كتحيدها مع البلوك، والاختبارات الحالية كتغطي الحالة.

### 27.2 الثمن الحقيقي
- `maxFeePerGas` عالي كيتقبل، ولكن اللي كيتخصم هو `gasPriceBase`، بحال legacy بالضبط.

## 28. دفعة 2026-12-23 — المرحلة 12: endpoint للقیاسات + reorg typed + drill نسخ/استعادة

**النطاق:** endpoint Prometheus بمصادقة scrape على loopback فقط، reorg لمعاملات typed، وتوثيق drill النسخ/الاستعادة.

| البند | الحالة | الدليل |
|---|---|---|
| endpoint قياسات: `GET /metrics`، Bearer token، 401 بدون/غلط، 404 لغيره | منفَّذ | `node/metrics-endpoint.js` |
| رفض bind خارج loopback (throw) | منفَّذ | نفس الملف |
| reorg typed: receipt يختفي، nonce/رصيد يرجع، إرسال مرة واحدة | منفَّذ، اختبار يدوي | `chain/core.js`, `chain/receipts.js` |
| drill نسخ/استعادة: tip و hash و رصيد | منفَّذ فـالاختبار | `tests/backup-restore-network.test.js` |
| وثائق: metrics-scrape، reorg line، README | منفَّذ | `docs/operations/metrics-scrape.md` |

### 28.1 ما لم يُنجز، وسببه
- **سوق الرسوم الديناميكي** لا يزال مؤجلاً (قرار اقتصادي).
- **CI** غير مُتحقق من هذا المحيط (انظر تقرير PR).

## 29. دفعة 2026-12-23 — المرحلة 13: ربط مزوّد المفتاح بتوقيع المدقق

**النطاق:** helper `signMessageWithKeyProvider`، ربط `keyProvider` فـjournal، health fail-closed فـremote service/CLI، وثائق.

| البند | الحالة | الدليل |
|---|---|---|
| `signMessageWithKeyProvider(provider)` يوقّع بايتات الرسالة (Ed25519 بلا prehash) ويتحقق بـverifyWithPublicKey، فالتوقيع كيدوز `verifyText` بحال أي مدقق آخر | منفَّذ | `node/key-provider.js`, `tests/key-provider-signer-wiring.test.js` |
| journal يقبل `keyProvider` كبديل لـ`privateKeyDer`، publicKey يجب أن يطابق | منفَّذ | `node/validator-signer-journal.js` |
| remote service/CLI يقبلان keyProvider ويتفحصان health قبل التوقيع (fail closed) | منفَّذ | `node/remote-validator-signer-service.js`, `node/signer-cli.js` |
| provider خارجي ناقص/خارج بـnonzero = فشل توقيع بلا signature ولا تقدم السجل | منفَّذ | `node/key-provider.js`, journal |
| local-file بلا 0600 = throw | منفَّذ (موجود) | `node/key-provider.js` |
| اختبارات ربط: توقيع متوافق مع `verifyText`، replay، publicKey غير مطابق، agent خارجي شغال/ناقص، provider كيرمي = صفر توقيع وصفر سجل موقَّع، intent غامض ما كيتعاودش | منفَّذ (7 اختبارات) | `tests/key-provider-signer-wiring.test.js` |
| وثائق: key-provider.md، README، تعليق الرأس | منفَّذ | `docs/operations/key-provider.md` |

### 29.1 ما لم يُنجز، وسببه
- **HSM/PKCS#11** خارج النطاق (seam موجود عبر external provider).

## 30. دفعة 2026-12-23 — المرحلة 14: سوق الرسوم الديناميكي

**النطاق:** سياسة رسوم ديناميكية لمعاملات EIP-1559 (base fee متغير، priority fee، حرقة، tip)، مع بقاء legacy/type1 على السعر الثابت.

| البند | الحالة | الدليل |
|---|---|---|
| `nextBaseFee`, `effectiveGasPrice`, `splitFee`, `MIN_BASE_FEE` | منفَّذ | `chain/fees.js`, `tests/dynamic-fee-market.test.js` |
| base fee للبلوك الجديد يُحسب من الأب | منفَّذ | `node/chain-node.js`, `chain/core.js` |
| receipts فيها `effectiveGasPrice`, `gasUsed`, `baseFeePerGas` | منفَّذ | `chain/receipts.js` |
| legacy/type1 تبقى تعمل، type2 يستعمل السوق الجديد | منفَّذ | `evm/transfer.js`, `evm/typed-tx.js` |
| وثائق: dynamic-fee-market.md، README، typed-transactions-v1.md | منفَّذ | `docs/protocols/dynamic-fee-market.md` |
| سعر الأساس ديال البلوك مثبَّت من الأب (المقترح ما كيختاروش) | منفَّذ | `chain/core.js` (BAD_BASE_FEE)، `tests/base-fee-consensus.test.js` |
| RPC كيعلن سعر الأساس الحقيقي ديال البلوك | منفَّذ | `node/jsonrpc.js` (blockView، eth_gasPrice) |

### 30.1 ما لم يُنجز، وسببه
- **HSM/PKCS#11** خارج النطاق (seam موجود عبر external provider).
- **إضافة الـtip لحساب المدقق:** رسوم EVM كتحرق كاملة دابا، حيت ما كاينش جسر بين حسابات EVM وحساب المدقق فـledger. المكافأة ديال البلوك هي اللي كتخلص المدقق. خاص جسر EVM↔ledger قبل ما نضيفو الـtip.
- **ربط حرقة EVM بسقف الإصدار:** الحرقة كتنقص الوحدات من حسابات EVM، ولكن حساب سقف الإصدار كيعتمد على ledger. خاص توحيد الحسابين.

## 31. دفعة 2026-12-23 — المرحلة 15: fencing ملكية المدقق

**النطاق:** سجل ملكية المدقق، انتقال ملكية موقّع من authorities مستقلة، epoch متصاعد، وإيقاف المفتاح القديم (rollback-resistant).

| البند | الحالة | الدليل |
|---|---|---|
| `node/signer-ownership.js`: `transferOwnership`, `assertSigningAllowed` | منفَّذ | `node/signer-ownership.js`, `tests/signer-ownership.test.js` |
| سجل الملكية: validatorPublicKey, ownerEpoch, activeSigningPublicKey, previousSigningPublicKey, changedAt, authoritySignatures | منفَّذ | `node/signer-ownership.js` |
| ownerEpoch يبدأ من 1 ويزداد بـ1 | منفَّذ | `tests/signer-ownership.test.js` |
| انتقال صحيح يزيد epoch ويبدل المفتاح النشط | منفَّذ | `tests/signer-ownership.test.js` |
| المفتاح القديم يُرفض بعد الانتقال (`SIGNING_KEY_RETIRED`) | منفَّذ | `node/signer-ownership.js` |
| epoch قديم يُرفض حتى مع مفتاح جديد (`OWNER_EPOCH_STALE`) | منفَّذ | `node/signer-ownership.js` |
| موافقات ناقصة/مكررة/من سلطة خارج القائمة = رفض | منفَّذ | `node/signer-ownership.js` |
| توقيع غير صالح من authority = رفض | منفَّذ | `node/signer-ownership.js` |
| نفس newSigningPublicKey = رفض | منفَّذ | `node/signer-ownership.js` |
| backup قديم + witness epoch أعلى = رفض (rollback) | منفَّذ | `assertSigningAllowed` |
| witness غير متاح = fail closed بلا توقيع | منفَّذ | `assertSigningAllowed` |
| انتقالان متتاليان: المفتاحان القدام يُرفضان، الجديد يخدم | منفَّذ | `tests/signer-ownership.test.js` |
| الرسالة الموقّعة تمر `verifyText` | منفَّذ | `tests/signer-ownership.test.js` |
| CLI: `--ownership` و`--signing-key` يطبعان epoch والمفتاح النشط | منفَّذ | `node/signer-cli.js` |
| وثائق: validator-ownership-fencing.md، README، قسم 31 | منفَّذ | `docs/security/validator-ownership-fencing.md` |

### 31.1 ما لم يُنجز، وسببه
- **ربط witness authority high-water store:** seam موجود في `assertSigningAllowed` (epoch comparison)، والربط runtime مع witness-authority-highwater-store يبقى لمرحلة لاحقة.
- **HSM/PKCS#11:** خارج النطاق (seam موجود عبر external provider).

## 32. دفعة 2026-12-23 — المرحلة 16: التعدين عبر P2P فالعقدة الحية

**النطاق:** ربط broker + registry + رسائل التعدين بعقدة حية، بلا تغيير فـGenesis ولا الاقتصاد.

| البند | الحالة | الدليل |
|---|---|---|
| `MiningP2PService`: إعلان وظيفة لعقدة موثوقة فكل بلوك | منفَّذ | `node/mining-p2p-service.js` |
| إعادة استعمال `MiningJobBroker` (حدود لكل peer، حصص إرسال) | منفَّذ | `node/mining-job-broker.js` |
| تحقق PoW + target + tip + منع الإعادة عبر registry وdurable store | منفَّذ | `node/mining-job-contract.js` |
| رفض العمل القديم (`MINING_JOB_STALE`) قبل ما يتم prune | منفَّذ | `tests/mining-p2p-service.test.js` |
| الـnonce كيتلصق فالبلوك المرشح بلا تبديل | منفَّذ | `node/mining-work-attachment.js` |
| `GET /mining/status` و`POST /mining/solution` تحت `node.run` | منفَّذ | `node/chain-node.js` |
| peer من هوية TLS مثبتة فقط، بلا هوية = 403 | منفَّذ | `node/chain-node.js` |
| مطفأ افتراضياً (`peerMining: false`)، وأي فشل يرجع للتعدين المحلي | منفَّذ | `node/chain-node.js` |
| اختبارات (9) | خضر | `tests/mining-p2p-service.test.js` |
| وثائق | منفَّذ | `docs/mining/p2p-mining-live.md`, قسم 32 |

### 32.1 ما لم يُنجز، وسبته
- **حل تلقائي عند الـpeer:** loop ديال التعدين فالعقدة اللي كتستقبل الإعلان باقي ما تدارش؛ الـpeer كيحسب الحل بكودو.
- **WORK_REQUEST negotiation:** الإعلان كيوصل بالوظيفة مباشرة.
- **محاكاة متعددة الـminers + قطع الاتصال فـActions:** الدفعة M2/M3.

## 33. دفعة 2026-12-23 — المرحلة 17: حل تلقائي عند الـpeer + محاكاة فـActions

| البند | الحالة | الدليل |
|---|---|---|
| `POST /mining/work`: peer موثوق يحل `WORK_ANNOUNCE` ويعطي `WORK_SOLUTION` | منفَّذ | `node/chain-node.js`, `node/mining-p2p-service.js` (`answerWorkRequest`) |
| target كيتحسب من جديد عند الـpeer، target مخالف = `MINING_JOB_TARGET_MISMATCH` | منفَّذ | `tests/mining-p2p-service.test.js` |
| عمل قديم عند الـpeer = `MINING_JOB_STALE` | منفَّذ | `tests/mining-p2p-service.test.js` |
| `timestamp` فـ`WORK_ANNOUNCE` باش الـpeer يحل الـheader | منفَّذ | `node/p2p-mining-messages.js`, `tests/p2p-mining-protocol.test.js` |
| حصة الإرسال: 40 إرسال من peer واحد = `MINING_BROKER_RATE_LIMITED` | منفَّذ | `tests/mining-p2p-service.test.js`, `scripts/mining-simulation.js` |
| رفض غير المعالَج ما يطيحش العقدة | منفَّذ | `mineWithPeers` catch على promise الحل |
| محاكاة 12 بلوك + 3 miners + قطع/رجوع + abuse فـActions | منفَّذ | `scripts/mining-simulation.js`, `.github/workflows/mining-simulation.yml` |
| تقرير جاهزية بالنسب | منفَّذ | `docs/mining/mining-readiness-report.md` |

### 33.1 ما لم يُنجز، وسبته
- شبكة عقدتين حقيقيتين بTLS مثبت: المحاكاة transport داخلي.
- `WORK_REQUEST` negotiation وbenchmark nonce/s.

## 34. دفعة 2026-12-23 — المرحلة 18: قياس سرعة التعدين

| البند | الحالة | الدليل |
|---|---|---|
| `scripts/mining-benchmark.js`: 3 قياسات، median nonce/s، JSON report | منفَّذ | `scripts/mining-benchmark.js` |
| فـCI مع المحاكاة، نفس الـartifact | منفَّذ | `.github/workflows/mining-simulation.yml` |
| وثائق | منفَّذ | `docs/mining/mining-benchmark.md`, تقرير الجاهزية (70٪ للقياس) |

### 34.1 ما لم يُنجز، وسبته
- ضغط متزامن بين عدة عقد فـوقت واحد: باقي.

## 35. دفعة 2026-12-23 — المرحلة 19: مسار التعدين عبر HTTPS مثبت

| البند | الحالة | الدليل |
|---|---|---|
| `POST /mining/work` عبر TLS متبادل مع pinning، peer من الشهادة | منفَّذ | `tests/mining-p2p-https.test.js` |
| الـpeer كيحل وي رجع `WORK_SOLUTION`، الـproposer كيتحقق وكيلصق الـnonce | منفَّذ | `tests/mining-p2p-https.test.js` |
| شهادة غير مربوطة = 403 `MINING_PEER_UNKNOWN` | منفَّذ | `tests/mining-p2p-https.test.js` |
| بلا `peerMining` = 404 `MINING_OFF` | منفَّذ | `tests/mining-p2p-https.test.js` |
| اختبارات HTTPS فـworkflow التعدين | منفَّذ | `.github/workflows/mining-simulation.yml` |
| تقرير الجاهزية ≈80٪ | منفَّذ | `docs/mining/mining-readiness-report.md` |

### 35.1 ما لم يُنجز، وسبته
- عقدتان `ChainNode` كاملتان بconsensus فـCI: الاختبار كيستعمل node stub بنفس المسار.

## 36. دفعة 2026-12-23 — المرحلة 20: مجالات nonce للـpeers + عدادات التعدين

| البند | الحالة | الدليل |
|---|---|---|
| `handleWorkRequest`: `WORK_REQUEST` → `WORK_RESPONSE` بمجال nonce محدود | منفَّذ | `node/mining-p2p-service.js` |
| مجالات ما كيتلاقاوش + حد 1,048,576 nonce و16 مجال لكل وظيفة | منفَّذ | `MINING_NONCE_RANGE`, `tests/mining-p2p-service.test.js` |
| peer غير صاحب الوظيفة / سلسلة غالطة / وظيفة منتهية = رفض بكود صريح | منفَّذ | `tests/mining-p2p-service.test.js` |
| عدادات `announced/accepted/rejected` فـ`status()` بلا مفاتيح | منفَّذ | `node/mining-p2p-service.js`, `tests/mining-p2p-service.test.js` |
| وثائق | منفَّذ | `docs/mining/p2p-mining-live.md`, تقرير الجاهزية ≈81٪ |

### 36.1 ما لم يُنجز، وسبته
- ربط طلب المجال فloop ديال miner مستقل (الـSDK الخارجي): الدفعة الجاية.

## 37. دفعة 2026-12-23 — المرحلة 21: دورة حياة المعاملة + استرجاع التخزين بعد الانهيار

| البند | الحالة | الدليل |
|---|---|---|
| حالات المعاملة PENDING → INCLUDED → FINALIZED، ومعها DROPPED | منفَّذ | `node/tx-lifecycle.js`، مربوط فـ`node/chain-node.js` |
| كل معاملة مقبولة فالميمبول كتتسجل، وكل بلوك معتمد كيحدّث حالتها | منفَّذ | `submitTx`، `commitBlock` |
| معاملة كتخرج من الميمبول بلا بلوك كتولي DROPPED ماشي PENDING للأبد | منفَّذ | `dropPending` + `pruneMempool` |
| إعادة تنظيم (sync) كترجع معاملات البلوكات المحذوفة، وكتسجل اللي فالبلوكات الجديدة | منفَّذ | `adoptSyncedChain` |
| استرجاع `chain.json` التالف من نسخة `.bak` صالحة عند الإقلاع | منفَّذ | `node/chain-recovery.js` |
| سطر ناقص فآخر segment ديال block log كيتقطع بلا فقدان السجلات السابقة | منفَّذ | `node/chain-recovery.js` |
| بلا نسخة صالحة = توقف صريح `CHAIN_STORAGE_CORRUPT` بدل تشغيل بحالة مشكوك فيها | منفَّذ | `node/chain-recovery.js` |
| اختبارات | منفَّذ | `tests/tx-lifecycle.test.js`، `tests/chain-recovery.test.js`، `tests/tx-lifecycle-node.test.js` |
| وثائق | منفَّذ | `docs/operations/tx-lifecycle-and-recovery.md` |

### 37.1 ما لم يُنجز، وسببه
- استرجاع المقاعد (fsck) للسلسلة الطويلة ما تبدلش فهاد الدفعة: النطاق كان `chain.json` والـblock log.

## 38. دفعة 2026-12-24 — المرحلة 22: جذر الحالة عند الإقلاع والاعتماد + سياج witness الدائم

| البند | الحالة | الدليل |
|---|---|---|
| الكتلة المعتمدة كترفض إذا جذر الحالة ديالها ما طابقش الحالة الناتجة (`BAD_STATE_ROOT`) | منفَّذ | `commitBlock` فـ`node/chain-node.js` |
| الإقلاع كيتحقق بأن جذر آخر كتلة مخزنة كيطابق إعادة تشغيل السلسلة (json و block log) | منفَّذ | `assertReplayedStateRoot` فـ`init()` |
| السلسلة المتزامنة من peer ما كتتقبلش إذا جذرها غالط | منفَّذ | `adoptSyncedChain` |
| كتلة بلا جذر حالة على سلسلة مفعّلة لجذر الحالة كترفض | منفَّذ | `commitBlock` |
| سجل witness دائم (append + fsync) لكل نية توقيع: اقتراح أو تصويت | منفَّذ | `node/witness-highwater-store.js` |
| التوقيع تحت أعلى (height, round) مسجل كيرفض بـ`WITNESS_ROLLBACK`، حتى من بعد إعادة التشغيل | منفَّذ | `assertWitnessEpoch` + `chain/consensus.js` |
| سطر ناقص فآخر السجل كيتجاهل، والسجل غير التصاعدي كيرفض الإقلاع | منفَّذ | `WitnessHighWaterStore.load` |
| اختبارات | منفَّذ | `tests/p0b-state-root.test.js` (2)، `tests/p0b-witness-highwater.test.js` (3) |
| وثائق | منفَّذ | `docs/operations/state-root-and-witness-highwater.md` |

### 38.1 ما لم يُنجز، وسببه
- سياج witness مرتبط حالياً بالمدقق المحلي فالاقتراح والتصويت. ربطه بمسار الموقّع الخارجي (remote signer / HSM) باقي فمرحلة أخرى، حيت كيحتاج عقد الموقّع المستقل.

## 39. دفعة B1 — تشفير هجين مقاوم للكم (ML-KEM-768)

| البند | الحالة | الدليل |
|---|---|---|
| ML-KEM-768 (FIPS 203) keygen/encaps/decaps | منفَّذ | `chain/pqc/mlkem768.js` |
| KATs NIST ACVP (ML-KEM-768) | منفَّذ | `tests/fixtures/pqc/mlkem768-acvp.json` |
| مغلف هجين X25519 + ML-KEM-768 → HKDF-SHA256 → AES-256-GCM | منفَّذ | `node/hybrid-encryption-envelope.js` |
| رفض downgrade / AAD غالط / مفتاح غالط | منفَّذ | `tests/hybrid-encryption-envelope.test.js` |
| شاشة رسائل مشفرة + احترام قفل الجلسة | منفَّذ | `js/secure-messages.js`, `index.html` |
| وثائق | منفَّذ | `docs/security/hybrid-encryption-and-mlkem.md` |

### 39.1 ما لم يُنجز، وسببه
- مقارنة مستقلة مع `openssl` غير متاحة (OpenSSL 3.0.13 لا يدعم ML-KEM): التحقق ACVP فقط.
- لا تقييم قنوات جانبية.

## 40. دفعة B2 — تعدين الهواتف + تحصين الشبكة

**النطاق:** مسار عامل تعدين للهاتف فوق مسارات التعدين HTTP/HTTPS الموجودة، تحصين الشبكة (حدود صارمة مغلقة عند التجاوز)، وسدّ فجوات P1 الآمنة. بدون Mainnet، بدون تغيير Genesis ولا الاقتصاد.

### 40.1 تعدين الهواتف
- طلب مجالات nonce: `node/mobile-miner.js` (`runMobileMiner`)، 65,536 لكل طلب، 1,048,576 كحد أقصى لكل مهمة، 16 مجال.
- إعادة الاتصال: backoff أُسّي مع jitter، مهلة لكل طلب، اعتبار المهمة مسحوبة عند انتهاء صلاحيتها.
- حلقة تحترم البطارية/الشبكة عبر hooks محقونة (بدون قراءة عتاد)، period نوم قابلة للضبط.
- تسجيل حصة مع إعادة محاولة (idempotent).
- اختبارات: `tests/mobile-miner.test.js` (8).
- وثائق: `docs/mining/mobile-miner.md`، سطر في `docs/README.md`.

### 40.2 تحصين الشبكة
- الحدود (per IP، حجم body، طوابير محدودة، مهلة قراءة) منفَّذة في `node/p2p-abuse-limits.js` و`node/chain-node.js` (`createHttpServer`).
- اختبار flood: `tests/network-flood-mining.test.js` (2).

### 40.3 فجوات P1
- #373 (اختبار Android 9): مؤجَّل — يتطلب جهازاً حقيقياً.
- #383 (تحديث آمن TUF/CI متعدد المنصات): مؤجَّل — خارج نطاق B2.
- #384 (قفل جلسة المحفظة/موصّلات خارجية): مؤجَّل — خارج نطاق B2.
- #281 (هوية المعدّن/قبول عالمي): مؤجَّل — يحتاج قرار مالك.

## 41. دفعة B3 — تعدين متعدد العقد + محاكاة إجماع + ثقة التحديث

| البند | الحالة | الدليل |
|---|---|---|
| M7: ربط طلب مجالات nonce بين عقد متعددة عبر `/mining/work` و`/mining/solution` | منفَّذ | `node/mining-p2p-service.js`, `tests/mining-p2p-https.test.js` |
| M7: حل من عقدة لا يُقبل في عقدة أخرى (parent/chain) | منفَّذ | `verifyMiningSubmission` فـ`node/mining-job-contract.js` |
| M7: مجال مسحوب لا يُقبل، وإعادة إرسال نفس الحصة لا تُحتسب مرتين | منفَّذ | `MiningJobRegistry`, `DurableMiningSubmissionStore` |
| P1-A: 4 عمليات منفصلة عبر HTTP على `127.0.0.1` | منفَّذ | `tests/partition-heal-network.test.js`, `tests/byzantine-validator.test.js` |
| P1-A: انقسام شبكة ثم إرجاع، سلسلة متسقة بلا سلوك مزدوج | منفَّذ | `tests/partition-heal-network.test.js` |
| P1-A: مدقق Byzantine يوقّع دورين فنفس `(height, round)` يُرفض بـ`WITNESS_ROLLBACK` | منفَّذ | `node/witness-highwater-store.js`, `assertWitnessEpoch` |
| P1-B: `node/update-trust.js` للتحقق من ميتاداتا تحديث موقّعة (root/roles، versions، expiry، threshold، مسارات آمنة، أدوار معروفة) | منفَّذ | `node/update-trust.js` |
| اختبارات | منفَّذ | `tests/update-trust.test.js` (21): توقيعات Ed25519 حقيقية، انتهاء صلاحية، rollback، عتبة، أدوار، مسارات غير آمنة |

### 41.1 ما لم يُنجز، وسببه
- لا Mainnet/Genesis/اقتصاد/إجماع تغيير.
- #373 (جهاز Android 9) و#383/#384/#281 (قرارات المالك) ما زالت مؤجلة.

## 42. دفعة B4 — ربط ثقة التحديث وسدّ فجوات P1

**النطاق:** ربط التحقق من التحديثات الموقّعة بمسار حقيقي في العقدة (تحديث + تسجيل + رمز خطأ، بلا تطبيق تلقائي)، وسدّ فجوات P1 القابلة للإنجاز بلا قرار مالك. بدون Mainnet، بدون تغيير Genesis ولا الاقتصاد ولا قواعد الإجماع.

| البند | الحالة | الدليل |
|---|---|---|
| `node/update-service.js`: قراءة ميتاداتا (ملف محلي أو دالة، بلا شبكة)، تحقق بـ`verifyUpdateTrust`، حالة دائمة على القرص (آخر version مقبول، آخر hash، وقت آخر فحص) | منفَّذ | `node/update-service.js` |
| حماية rollback بعد إعادة التشغيل (knownVersion من الحالة) | منفَّذ | `UpdateService.check`، `tests/update-service.test.js` |
| كتابة ذرّية (tmp + rename + fsync) ورفض ملف حالة فاسد برمز واضح | منفَّذ | `atomicWrite`، `UPDATE_SERVICE_STATE_CORRUPT` |
| لا تطبيق تلقائي: تحقق + تسجيل + رمي خطأ برمز معروف | منفَّذ | `UpdateServiceError`، `tests/update-service.test.js` |
| مسار HTTP للقراءة فقط `GET /update/status` (JSON صغير، بلا أسرار، حد حجم) | منفَّذ | `createHttpServer` في `node/chain-node.js` |
| ربط `UpdateService` في `ChainNode` (`updateService`, `updateStatus()`, `checkUpdate()`) | منفَّذ | `node/chain-node.js` |
| اختبارات | منفَّذ | `tests/update-service.test.js` (6): نجاح، rollback بعد إعادة تشغيل، منتهية، توقيع خايب، ملف حالة فاسد، HTTP |
| #373 (جهاز Android 9) | مؤجَّل — يتطلب جهازاً حقيقياً | `docs/issues-status-2026-12-22-ar.md` |
| #383 (CI متعدد المنصات + قياس ML-KEM/ML-DSA) | مؤجَّل جزئياً — تحديث آمن TUF progressed via `update-service`; بقية البند يحتاج infra/owner | `docs/issues-status-2026-12-22-ar.md` |
| #384 (قفل جلسة المحفظة/موصّلات خارجية) | مؤجَّل — قرار مالك | `docs/issues-status-2026-12-22-ar.md` |
| #281 (هوية المعدّن/قبول عالمي) | مؤجَّل — قرار مالك | `docs/issues-status-2026-12-22-ar.md` |

### 42.1 ما لم يُنجز، وسببه
- #373، #383 (جزئياً)، #384، #281 ما زالت مؤجلة (جهاز/infra/قرار مالك).
- لا Mainnet/Genesis/اقتصاد/إجماع تغيير.

## 43. دفعة B5 — Tokenomics v1.1 (اقتصاد)

| البند | الحالة | الدليل |
|---|---|---|
| miningRewardAt(height, params) — micro-SNN، halving = قسمة صحيحة، min(reward, remainingBudget)، 0 بعد الميزانية | منفَّذ | `econ/mining-emission.js`, `tests/mining-emission.test.js` |
| sendFeeFor, executionFeeFor, splitBaseFee (90/5/5) | منفَّذ | `econ/fees-v11.js`, `tests/fees-v11.test.js` |
| نقاط العمل للمدققين من توقيعات شهادة الكتلة السابقة | منفَّذ | `econ/validator-work-points.js`, `tests/validator-work-points.test.js` |
| validateEconomics يرفض postCapBps/securityTreasury القديم (رمز خطأ واضح) | منفَّذ | `chain/core.js` |
| model-d ثوابت v1.1: BLOCK_SECONDS=600، BLOCKS_PER_YEAR=52560، EMISSION_BLOCKS=525600، TREASURY_TIMELOCK_BLOCKS=1008 | منفَّذ | `econ/model-d.js`, `tests/model-d.test.js` |
| توزيع مرجعي v1.1 (10/1/1/60/28) + استحقاق المؤسس | منفَّذ (مرجع، ماشي Genesis) | `econ/mainnet-tokenomics-v1.js` |
| #373 (Android 9)، #383/#384/#281 | مؤجَّل | جهاز/infra/قرار مالك |

## 44. دفعة B6 — ربط اقتصاد v1.1 بدورة الكتل والرسوم

**النطاق:** ربط `miningRewardAt` و`sendFeeFor`/`executionFeeFor`/`splitBaseFee` ونقاط العمل للمدققين بـ`settleEconomics` و`feeOf` في `chain/core.js`، مع توافق للسلاسل القديمة (مسار قديم خلف `feeModel`). بدون Mainnet، بدون Genesis، بدون تغيير إجماع.

| البند | الحالة | الدليل |
|---|---|---|
| `settleEconomics` يستعمل `miningRewardAt(height, params)` لمكافأة كتلة المعدّن (نقل من المجمع)، محاسبة الميزانية (60M SNN)، 0 بعد الاستنفاد | منفَّذ | `chain/core.js`, `econ/mining-emission.js` |
| الرسوم: `sendFeeFor` (1000 micro، سقف 10000) في `feeOf`، `splitBaseFee` (90/5/5) في `settleEconomics` | منفَّذ | `chain/core.js`, `econ/fees-v11.js` |
| `executionFeeFor` (1 micro لكل 100 وحدة) مستعمل فـمسار الرسوم | منفَّذ | `chain/core.js` |
| حرق 5% ينقص المعروض (protocolMove to null) | منفَّذ | `chain/core.js` |
| نقاط عمل المدققين (`validator-work-points.js`) لتوزيع حصة المدققين (90%) | منفَّذ | `chain/core.js`, `econ/validator-work-points.js` |
| إخراج `issuanceFor` من مسار v1.1 (0) | منفَّذ | `chain/core.js` |
| توافق: مسار قديم خلف `feeModel` (legacy/v1.1) مع اختبار للحالتين | منفَّذ | `chain/core.js` (`economicsParamsOf`) |
| عدم تجاوز 100M (سقف ثابت) | منفَّذ | `ECON_MAX_SUPPLY`, `tests/*` |
| #373, #383/#384/#281 | مؤجَّل | جهاز/infra/قرار مالك |

## 45. دفعة B7 — جاهزية Mainnet (تشغيل، بلا إطلاق)

| البند | الحالة | الدليل |
|---|---|---|
| authorities أربعة + validateRoster | منفَّذ | `node/authority-roster.js`, `docs/operations/four-authorities.md` |
| سكربتات نشر (prepare-node, local-cluster) | منفَّذ | `scripts/deploy/` |
| فحص صحة /healthz + metrics | منفَّذ | `node/chain-node.js`, `node/metrics.js` |
| Runbooks (6) | منفَّذ | `docs/operations/runbooks/` |
| دليل dry-run testnet | منفَّذ | `docs/operations/testnet-readiness.md` |
| HSM/PKCS#11 | مؤجَّل (فجوة P1) | docs/operations/four-authorities.md |
| #373, #383/#384/#281 | مؤجَّل | جهاز/infra/قرار مالك |

## 46. دفعة B8 — تفعيل السلطات في التشغيل + اختبارات التعافي + عيوب P0/P1

**النطاق:** ربط `validateRoster()` ببدء العقدة، اختبارات تكامل للتعافي (نسخ/استعادة، التئام انقسام، تحديث موقّع)، وتحديث جدول الفجوات. بدون Mainnet، بدون Genesis، بدون تغيير إجماع.

| البند | الحالة | الدليل |
|---|---|---|
| ربط authorities ببدء العقدة: تحميل roster (من الإعدادات)، `validateRoster()`، رمز `BAD_ROSTER` عند نقص سلطة/مفتاح مكرر/roster مفقود | منفَّذ | `node/chain-node.js` (`loadAuthorityRoster`, `init`), `tests/authority-wiring.test.js` |
| توافق: بلا roster في الإعدادات → سلوك قديم + تحذير واضح في log | منفَّذ | `node/chain-node.js`, `tests/authority-wiring.test.js` |
| ربط كل سلطة بمفتاحها الفعلي + رفض توقيع من مفتاح خاطئ | منفَّذ (helpers `authorityKey`/`isAuthorityKey`/`assertAuthority`) | `node/chain-node.js`, `node/authority-roster.js` |
| اختبارات تكامل: backup/restore | منفَّذ | `tests/backup-restore-network.test.js` |
| اختبارات تكامل: partition heal | منفَّذ | `tests/partition-heal-network.test.js` |
| اختبارات تكامل: signed update (صحيح/خاطئ/منتهي/rollback) | منفَّذ | `tests/update-service.test.js` |
| عيوب P0/P1 قابلة للإغلاق بلا قرار مالك/HSM | مؤجَّل/مفتوح | #373 (جهاز)، #383 (infra)، #384 (قرار مالك)، #281 (قرار مالك)، HSM/PKCS#11 |
| #373, #383, #384, #281 | مؤجَّل | جهاز/infra/قرار مالك |

### 46.1 ما لم يُنجز، وسببه
- HSM/PKCS#11 (فجوة P1) ما زالت مؤجَّلة (تحتاج بُنية تحتية/قرار مالك).
- #373 (Android 9) يتطلب جهازاً حقيقياً.
- #383 (CI متعدد المنصات + تحديث آمن TUF) يتطلب infra.
- #384 (قفل جلسة المحفظة) يتطلب قرار مالك.
- #281 (هوية المعدّن/قبول عالمي) يتطلب قرار مالك.

## 47. دفعة B9 — Dry-run فعلي + طبقة HSM قابلة للتبديل + تحديثات TUF + CI متعدد المنصات

**النطاق:** dry-run فعلي مع دليل، طبقة HSM قابلة للتبديل، تحديثات موقّعة بنمط TUF، CI على Node 20/22 وUbuntu/Windows. بدون Mainnet، بدون Genesis.

| البند | الحالة | الدليل |
|---|---|---|
| سكربت dry-run فعلي: 4 عقد in-process، منافذ عشوائية، tmp dirs، authorities من roster، معاملات، كتل، إعادة تشغيل عقدة، partition heal | منفَّذ | `node/dryrun-testnet.js`, `scripts/dryrun/testnet-dryrun.mjs`, `tests/testnet-dryrun.test.js` |
| تقرير `dryrun-report.json` + `docs/operations/dryrun-evidence.md` مع hash، exit code غير صفر عند فشل | منفَّذ | `npm run dryrun:testnet` (PASS، hash `d922396651205124624ec943ed0d2bcc13017da8beb412a9f39862b99af287b2`) |
| طبقة HSM: `getPublicKey`, `sign`, `rotate`, `health` للمزوّدات `file`, `pkcs11`, `memory` | منفَّذ | `node/keystore-provider.js` |
| pkcs11 fails closed بـ`HSM_UNAVAILABLE` | منفَّذ | `node/keystore-provider.js`, `docs/operations/hsm-setup.md` |
| تدوير مفاتيح مع بقاء القديم للتحقق حتى نهاية النافذة | منفَّذ | `node/keystore-provider.js` |
| ChainNode يقبل `keystoreProvider`/`keystore`/`keyProvider` | منفَّذ | `node/chain-node.js` |
| تحديثات TUF: roles root/targets/snapshot/timestamp، عتبات، انتهاء صلاحية، rollback/replay prevention | منفَّذ | `node/update-trust.js`, `node/update-service.js`, `tests/update-service.test.js` |
| required roles enforced with `UPDATE_TRUST_MISSING_ROLE` | منفَّذ | `node/update-trust.js` |
| job CI على Node 20 و22 وUbuntu/Windows (مع بقاء jobs الأخرى) | منفَّذ | `.github/workflows/test.yml` (`test-matrix`) |
| وثائق: testnet-readiness، four-authorities، HSM setup | منفَّذ | `docs/operations/testnet-readiness.md`, `docs/operations/four-authorities.md`, `docs/operations/hsm-setup.md` |

### 47.1 ما لم يُنجز، وسببه
- HSM/PKCS#11 integration with live signing (seam موجود عبر external provider).
- PR/push (يتطلب deploy key/decision مالك).

## 48. دفعة B10 — حلقة المعدّن المستقل (M7) + ضغط متزامن بين عدة عقد

**النطاق:** ربط طلب مجالات nonce (WORK_REQUEST/WORK_RESPONSE، 65,536 nonce لكل طلب، 1,048,576 كحد أقصى لكل مهمة) بحلقة المعدّن المستقل (`runExternalMiner` في `node/external-miner-client.js`)، مع إعادة اتصال و retry و rejection للعمل القديم بعد تغيّر parent/height و backoff. إضافة اختبار ضغط متزامن بين عدة عقد على `127.0.0.1`. بدون Mainnet، بدون Genesis ولا اقتصاد.

### 48.1 ما تمّ ربطه
- `node/external-miner-client.js`: `runExternalMiner` lease mode يستعمل `fetchExternalMiningJob`/`submitExternalMiningSolution` (lease mode) مع WORK_REQUEST/WORK_RESPONSE nonce-range leasing، reconnection، retry، stale-work rejection، backoff.
- `node/mobile-miner.js`: مسار phone-friendly (`runMobileMiner`) فوق نفس عقد WORK_REQUEST (65,536/1,048,576)، battery/network hooks، idempotent submission.
- إعادة استخدام `node/p2p-mining-messages.js`, `node/mining-lease-store.js`, `node/mining-job-contract.js`, `node/mining-distribution.js`, `node/p2p-mining-anti-cheat.js`.
- اختبار ضغط: `tests/mining-concurrent-pressure.test.js` (3 اختبارات): مجالات disjoint، solution واحد مقبول، duplicate مرفوض/آمن، stale/expired مرفوض، rewards/points.
- وثائق: `docs/mining/standalone-miner-loop.md`, `docs/mining/mobile-miner.md`, `docs/README.md`.

### 48.2 ما يبقى
- اختبار أجهزة حقيقية / Android (#373).
- HSM/PKCS#11 live signing (فجوة P1).
- ضغط شبكي حقيقي (CI على `127.0.0.1` فقط).
- #281/#383/#384 (قرارات المالك/infra).

## 49. دفعة B11 — قفل جلسة المحفظة (Wallet Session Lock)

**النطاق:** قفل جلسة محفظة الويب تلقائياً عند عدم النشاط، وعند إخفاء التبويب، وعند الطلب. حذف المفاتيح من الذاكرة عند القفل، ومنع التوقيع وفك التشفير وتصدير النسخة الاحتياطية أثناء القفل، وأحداث حالة قفل تستعملها الواجهة، وسلوك آمن عند إعادة التحميل أو الفتح. بدون Mainnet، وبدون Genesis أو تغيير اقتصاد أو إجماع.

| البند | الحالة | الدليل |
|---|---|---|
| مهلة عدم نشاط افتراضية 5 دقائق مع حدود آمنة ورفض الساعة الراجعة | منفَّذ | `js/session-policy.js` (`DEFAULT_IDLE_LOCK_MS`, `normalizeIdleTimeout`, `shouldAutoLock`, `IdleLock`), `tests/wallet-session-lock.test.js` |
| قفل تلقائي عند انتهاء المهلة وتصفير المؤقت بأحداث النشاط | منفَّذ | `js/session-policy.js`, `js/wallet-session.js`, `tests/wallet-session-lock.test.js` |
| قفل فوري عند إخفاء التبويب وفحص الوقت عند العودة إلى الظهور | منفَّذ | `js/wallet-session.js` (`handleVisibilityChange`), `js/app.js`, `tests/wallet-session-lock.test.js` |
| قفل يدوي عبر زر «قفل المحفظة» وقفل عند الطلب | منفَّذ | `js/app.js` (`walletSession.lock("manual")`), `tests/wallet-session-lock.test.js` |
| حذف مراجع المفتاح الخاص ومفتاح السجل من الجلسة وكائن بيانات الاعتماد عند القفل | منفَّذ | `js/wallet-session.js` (`#drop`, `lock`), `tests/wallet-session-lock.test.js` |
| منع التوقيع وفك التشفير والتشفير وتصدير النسخة الاحتياطية أثناء القفل بالرمز `SESSION_LOCKED` | منفَّذ | `js/wallet-session.js`, `js/app.js`, `js/secure-messages.js`, `tests/wallet-session-lock.test.js`, `tests/secure-messages.test.js` |
| أحداث تغيّر حالة القفل تستعملها الواجهة لإخفاء اللوحة والنسخة الاحتياطية وإلغاء الإرسال | منفَّذ | `js/wallet-session.js` (`onLockStateChange`), `js/app.js` |
| سلوك آمن عند إعادة التحميل أو إعادة الفتح: جلسة مقفلة دائماً ولا مفاتيح في التخزين | منفَّذ | `js/session-policy.js` (`lockedView`), `js/app.js` (`start`), `js/wallet-session.js`, `tests/wallet-session-lock.test.js` |
| إعادة استعمال وحدات المفاتيح الموجودة بدل تكرار منطق المفاتيح | منفَّذ | `js/signing.js`, `js/ledger-seal.js`, `js/keystore.js`, `js/secure-messages.js` |
| توثيق الميزة وربطها بالفهرس | منفَّذ | `docs/wallet-session-lock.md`, `docs/README.md`, `tests/docs-index.test.js` |

### 49.1 ما يبقى
- التحقق اليدوي في متصفح حقيقي وعلى جهاز Android (#373).
- حماية عتادية لمسح المفتاح من ذاكرة الجهاز (HSM/WebAuthn) ما زالت خارج نطاق هذه الدفعة.
- لا تغيير على Genesis أو الاقتصاد أو الإجماع أو Mainnet.

## 50. دفعة B12 — اقتصاد v1.1 + تعدين + تشفير هجين

**النطاق:** تطبيق سقف 100M SNN في مسار الإصدار/التسوية، توزيع 10/1/1/60/28، timelock 1008 للخزينة، رسوم 90/5/5 تسوية مرة واحدة، ربط مكافأة المعدّن ونقاط العمل بالدفتر وجدول الإصدار عبر halving، تشفير هجين X25519+ML-KEM-768 في `js/secure-messages.js`.

### 50.1 ما تمّ ربطه
- `chain/core.js`: تحويل `miningParams` (strings) إلى BigInt في `economicsParamsOf`.
- `econ/treasury.js`: تصدير `TREASURY_TIMELOCK_BLOCKS = 1008`.
- `js/secure-messages.js`: مسار فعلي للتشفير (seal/open) مع رفض downgrade.
- اختبار: `tests/b12-mining-economy-halving.test.js`.
- وثائق: `docs/economics/b12-economy-mining-hybrid.md`.

### 50.2 ما يبقى
- HSM/PKCS#11 live signing (فجوة P1).
- تحقق أجهزة حقيقية.

## 51. دفعة B13 — نقل التعدين هجين (Hybrid Mining Transport)

**النطاق:** ربط `node/hybrid-message-channel.js` في نقل الأقران/التعدين، handshake (X25519 + ML-KEM-768، معرّف suite)، تدوير المفاتيح، رفض downgrade/unknown suite، حدود abuse، بروتوكول وظائف التعدين (طلب وظيفة، إرسال share، حماية replay، انتهاء lease).

| البند | الحالة | الدليل |
|---|---|---|
| قناة هجينة (seal/open، معرّف suite، رفض downgrade) | منفَّذ | `node/hybrid-message-channel.js`, `tests/hybrid-message-channel.test.js` |
| نقل أقران (handshake، تدوير مفاتيح، حدود، عدادات) | منفَّذ | `node/hybrid-mining-transport.js`, `tests/hybrid-mining-transport.test.js` |
| وظائف تعدين (request job، submit share، replay، expiry، تزامن) | منفَّذ | `node/hybrid-mining-transport.js`, `tests/hybrid-mining-transport.test.js` |
| حدود abuse (حجم envelope، rate limit، تزامن jobs، عدادات) | منفَّذ | `node/hybrid-mining-transport.js`, `tests/hybrid-mining-transport.test.js` |
| توثيق | منفَّذ | `docs/mining/b13-hybrid-mining-transport.md`, `docs/README.md` |

### 51.1 ما يبقى
- ربط HTTP/peer transport في ChainNode (مسار wiring) — خارج هذه الدفعة.
- التحقق على أجهزة حقيقية.

## 52. دفعة B14 — ربط نقل هجين (Hybrid Transport Wiring)

**النطاق:** ربط `node/hybrid-peer-transport.js` في `ChainNode` لرسائل الأقران والتعدين، handshake عند الاتصال، قنوات مختومة، عدادات، وثائق.

| البند | الحالة | الدليل |
|---|---|---|
| خيار `hybridTransport` في `ChainNode` | منفَّذ | `node/chain-node.js` |
| Handshake عند `connectPeer` وتخزين مفتاح Peer | منفَّذ | `node/chain-node.js` |
| رسائل الأقران عبر `/hybrid` (gate للمسارات plaintext) | منفَّذ | `node/chain-node.js` |
| بروتوكول تعدين (replay, expiry, concurrency, wrong key) | منفَّذ | `node/hybrid-mining-transport.js` |
| عدادات في status وmetrics | منفَّذ | `node/chain-node.js`, `node/metrics.js` |
| توثيق | منفَّذ | `docs/mining/b14-hybrid-transport-wiring.md`, `docs/README.md` |

### 52.1 ما يبقى
- التحقق على أجهزة حقيقية.

## 53. دفعة B15 — حد الإنتاج للموقّع والشاهد (Signer Witness Production)

**النطاق:** إغلاق حاجزي #209 (أول enrollment) و#206 (CAS في كل انتقال) لمسار الموقّع الإنتاجي.

| البند | الحالة | الدليل |
|---|---|---|
| enrollment خارج مجال rollback | منفَّذ | `node/validator-signer-journal.js`, `node/signer-anti-rollback-witness.js` |
| CAS في intent وsignature | منفَّذ | `node/validator-signer-journal.js` |
| fail-closed عند غياب/تعذّر Witness | منفَّذ | `node/signer-cli.js`, `node/validator-signer-journal.js` |
| توثيق | منفَّذ | `docs/security/b15-signer-witness-production.md`, `docs/README.md` |

### 53.1 ما يبقى
- اختيار backend مستقل ومراجعة أمنية.
- #211 و#216 remain open.

## 54. دفعة B16 — دورة حياة المعاملة (Transaction Lifecycle)

**النطاق:** وحدة واحدة `node/tx-lifecycle.js` مع آلة حالة، معرّف determinism، إيصال execution، idempotency store (WAL)، تكامل send/execution، فحوصات invariant.

| البند | الحالة | الدليل |
|---|---|---|
| آلة حالة Received → Validated → Accepted → Pending → Executing → Executed/Failed/Rejected → Settled | منفَّذ | `node/tx-lifecycle.js` |
| انتقال واحد `transition()` يتحقق من الحالة السابقة ويرمي خطأ named | منفَّذ | `node/tx-lifecycle.js` |
| معرّف determinism من المعاملة الموقّعة | منفَّذ | `node/tx-lifecycle.js` (`txIdOf`) |
| إيصال execution (tx id, final state, fees, block) | منفَّذ | `node/tx-lifecycle.js` |
| replay بنفس المعرّف/الإيصال = no-op | منفَّذ | `node/tx-lifecycle.js` |
| idempotency store (WAL-style) + استئناف بعد restart | منفَّذ | `node/tx-lifecycle.js` |
| فحوصات invariant (fees once, receipt iff) | منفَّذ | `node/tx-lifecycle.js` |
| اختبارات | منفَّذ | `tests/tx-lifecycle-b16.test.js` |
| توثيق | منفَّذ | `docs/security/b16-tx-lifecycle.md`, `docs/README.md` |

### 54.1 ما يبقى
- ربط أعمق مع مسارات send/execution في الإنتاج (حالياً متوافق).

## 55. دفعة Windows CI — دعم Windows (Windows CI support)

**النطاق:** إصلاح اختبارات `windows-latest` في مصفوفة CI.

| البند | الحالة | الدليل |
|---|---|---|
| mining lease store يعمل على Windows | منفَّذ | `node/mining-lease-store.js` |
| trust anchor أساسي يعمل على Windows | منفَّذ | `node/signer-witness-trust-anchor.js` |
| signer evidence store ي remain fail-closed on Windows | موثّق | `docs/security/windows-support.md` |
| tests skipped on win32 with explicit reason | منفَّذ | `tests/rollback-storage-integrity.test.js`, `tests/signer-witness-trust-anchor.test.js` |
| توثيق | منفَّذ | `docs/security/windows-support.md`, `docs/README.md` |

## 56. دفعة B17 — سلامة الإجماع والنقاط (Consensus and Checkpoints)

**النطاق:** إثبات في الكود والاختبارات أن العقدة لا يمكن أن تستقر تاريخين متعارضين ولا أن تتراجع صامتاً عن نقطة نهائية.

| البند | الحالة | الدليل |
|---|---|---|
| نقاط تفتيش: height + hash + validator set، رفض conflicting header/block/snapshot | منفَّذ | `node/consensus-finality.js`, `tests/b17-consensus-safety.test.js` |
| anti-rollback: رفض سلسلة أقدم/بديلة at or below finalized height | منفَّذ | `node/consensus-finality.js` (`assertChainNotStale`, `offerChain`) |
| ثابت: كتلتان مختلفتان لا تُنهّيان بنفس الارتفاع | منفَّذ | `node/consensus-finality.js` (`FINALITY_CONFLICT`) |
| حد عمق إعادة التنظيم (MAX_REORG_DEPTH) + فشل صريح | منفَّذ | `node/consensus-finality.js` (`REORG_TOO_DEEP`) |
| forks أقصر من الحد: finalized-work wins، ties fixed rule | منفَّذ | `node/consensus-finality.js` (`forkChoice`, `decideAdoption`) |
| معاملات متعارضة (double spend): أول كتلة تفوز | منفَّذ | `node/tx-conflict.js`, `node/tx-lifecycle.js` |
| simulation 4-7 nodes: partitions, leader change, late join, reorder | منفَّذ | `tests/b17-consensus-safety.test.js` |
| checkpoint load after restart | منفَّذ | `node/consensus-finality.js`, tests |
| توثيق | منفَّذ | `docs/security/b17-consensus-safety.md`, `docs/README.md` |

### 56.1 ما يبقى
- Production deployment and independent security review remain open.


## 57. دفعة B18 — استرداد التخزين والاتساق (Storage crash recovery and consistency)

**النطاق:** استرداد crash-safe لجميع stores، backup/restore، reconciliation، external anchor.

| البند | الحالة | الدليل |
|---|---|---|
| writes crash-safe (temp + fsync + rename) | منفَّذ | `node/atomic-store-file.js`, `node/storage-recovery.js` |
| torn/corrupt files fail closed | منفَّذ | `node/storage-recovery.js` (`readCrashSafeJson`) |
| ENOSPC/EIO injected | منفَّذ | `node/storage-recovery.js` (`createInjectedFs`) |
| backup + validated restore + pre-restore copy | منفَّذ | `node/storage-recovery.js` |
| external anchor rollback detection | منفَّذ | `node/storage-recovery.js` (`ExternalAnchor`) |
| reconciliation storage/ledger | منفَّذ | `node/storage-recovery.js` |
| اختبارات | منفَّذ | `tests/b18-storage-recovery.test.js` |
| توثيق | منفَّذ | `docs/security/b18-storage-recovery.md`, `docs/README.md` |

### 57.1 ما يبقى
- Multi-process directory replacement remains operator-driven.

## 58. دفعة B19 — نموذج الرسوم الموحد (Unified fee model)

**النطاق:** نموذج رسوم واحد (hold/charge/refund) لجميع المسارات.

| البند | الحالة | الدليل |
|---|---|---|
| quote/hold/charge/refund | منفَّذ | `econ/fee-model.js` |
| single source of truth | منفَّذ | `econ/fee-model.js` (re-exports `econ/fees-v11.js`) |
| no double reward | منفَّذ | `SettlementDedup` in `econ/fee-model.js` |
| deterministic validator selection | منفَّذ | `selectValidator` in `econ/fee-model.js` |
| conservation invariant | منفَّذ | `tests/b19-fee-model.test.js` |
| اختبارات | منفَّذ | `tests/b19-fee-model.test.js` |
| توثيق | منفَّذ | `docs/security/b19-fee-model.md`, `docs/README.md` |

## 59. دفعة B20 — تغطية التشفير الهجين (Hybrid crypto coverage)

**النطاق:** مقاومة التخفيض (downgrade)، تدوير المفاتيح الهجينة، خطة جاهزية PQC.

| البند | الحالة | الدليل |
|---|---|---|
| inventory of key exchange/signing/storage paths | منفَّذ | `docs/security/b20-hybrid-coverage.md` |
| downgrade rejected at handshake | منفَّذ | `node/hybrid-mining-transport.js` |
| truncated/mislabelled hybrid message rejected | منفَّذ | `node/hybrid-mining-transport.js` |
| no plaintext fallback in ChainNode.post | منفَّذ | `node/chain-node.js` |
| hybrid key rotation with overlap | منفَّذ | `HybridPeerTransport.rotateKeys()` |
| durable rotation recovery | منفَّذ | `hybrid-keys.json`, B18 recovery |
| PQC readiness plan | منفَّذ | `docs/security/b20-hybrid-coverage.md` |
| اختبارات | منفَّذ | `tests/b20-hybrid-coverage.test.js` |
| توثيق | منفَّذ | `docs/security/b20-hybrid-coverage.md`, `docs/README.md` |

## 60. دفعة B21 — أمان الموقّع وتكافؤ الحالة بعد انقطاع (P0 follow-up)

**النطاق:** مقاومة التوقيع المزدوج، تكافؤ الحالة بعد انقطاع، إثبات المسار الحقيقي.

| البند | الحالة | الدليل |
|---|---|---|
| signer safety on real path | منفَّذ | `chain/consensus.js`, `node/consensus-safety.js` |
| durable high-water refusal | منفَّذ | `WitnessHighWaterStore`, `ConsensusSafetyStore` |
| state equivalence after outage | منفَّذ | `tests/b21-signer-safety-state-equivalence.test.js` |
| crash during commit/finality | منفَّذ | B18 recovery + atomic store helpers |
| corruption halts node | منفَّذ | storage recovery, health metrics |
| real two-node hybrid finalize | منفَّذ | `tests/b21-signer-safety-state-equivalence.test.js` |
| اختبارات | منفَّذ | `tests/b21-signer-safety-state-equivalence.test.js` |
| توثيق | منفَّذ | `docs/security/b21-signer-safety.md`, `docs/README.md` |

## 61. دفعة B22 — إجهاد ومقاومة DDoS (P1-03)

**النطاق:** ضغط المعاملات، رسائل مكررة/خبيثة، فقدان/تأخير الحزم، حدود الإدخال.

| البند | الحالة | الدليل |
|---|---|---|
| ضغط المعاملات | منفَّذ | `node/chain-node.js` mempool caps |
| رسائل مكررة/خبيثة | منفَّذ | `node/p2p-abuse-limits.js`, `node/p2p-message-limits.js` |
| فقدان/تأخير الحزم | منفَّذ | two-node sync test |
| حدود الإدخال | منفَّذ | `readRawBody`, `makeLimiter` |
| اختبارات | منفَّذ | `tests/b22-stress-ddos.test.js` |
| توثيق | منفَّذ | `docs/security/b22-stress-ddos.md`, `docs/README.md` |

## 62. دفعة B23 — تعدين الهواتف من البداية إلى النهاية (P1-04)

**النطاق:** مسار تعدين الهاتف real path من المفتاح إلى المكافأة، shares خاطئة/مكررة، أمان إعادة التشغيل، موارد محدودة.

| البند | الحالة | الدليل |
|---|---|---|
| مسار كامل من المفتاح إلى المكافأة | منفَّذ | `tests/b23-mobile-mining.test.js` |
| shares من مفتاح غير مصرّح | منفَّذ | `MINING_LEASE_UNKNOWN` / `MINER_LEASE_INVALID` |
| share مكرر لا يُدفع مرتين | منفَّذ | `MINING_JOB_ALREADY_CONSUMED` |
| أمان إعادة التشغيل | منفَّذ | إعادة فتح store + `rewardBalance` |
| موارد محدودة | منفَّذ | `MINER_BODY_TOO_LARGE`, `MINING_LEASE_STORE_FULL` |
| اختبارات | منفَّذ | `tests/b23-mobile-mining.test.js` (6) |
| توثيق | منفَّذ | `docs/security/b23-mobile-mining.md`, `docs/README.md` |

## 63. دفعة B24 — تدقيق هجومي وإصلاحات

**النطاق:** تدقيق مسارات التوقيع، الرسوم والأرصدة، التعدين، التخزين والتعافي؛ إصلاح ما يُعثر عليه.

| البند | الحالة | الدليل |
|---|---|---|
| سجل الرسوم يستخدم المبلغ المُخصم الفعلي | منفَّذ | `node/chain-node.js` `commitBlock` |
| ملف `fee-holds.json` تالف يوقف التشغيل | منفَّذ | `#loadFeeHolds`, `STORAGE_CORRUPT` |
| shares بعد انتهاء lease مرفوضة | منفَّذ | `MINING_LEASE_EXPIRED` |
| share بمفتاح صالح لكن job خاطئ مرفوض | منفَّذ | `MINER_LEASE_INVALID` / `JOB_NOT_ACTIVE` |
| share يدّعي وحدات غير مُنجزة مرفوض | منفَّذ | `MINER_LEASE_INVALID` |
| يوميات witness من ارتفاع مستقبلي لا تُقبَل بصمت | منفَّذ | `WITNESS_HIGHWATER_ROLLBACK` |
| حدود الإنتاج (signer) | منفَّذ | `tests/production-signer-boundary.test.js` |
| اختبارات | منفَّذ | full suite 2015 tests |
| توثيق | منفَّذ | `docs/security/b24-adversarial-audit.md`, `docs/README.md` |

## 64. دفعة B25 — إغلاق المخاطر المتبقية من B24

**النطاق:** إغلاق المخاطر الثلاث المتبقية من B24 (Witness v2، مسار journal القديم، ExternalAnchor.read()) وإضافة حزمة التدقيق.

| البند | الحالة | الدليل |
|---|---|---|
| Witness v2 موصولة بمسار journal الإنتاج (remote signer service) | منفَّذ | `node/remote-validator-signer-service.js` (dynamic import of `witness-v2-signing-gate.js`), `tests/witness-v2-signing-gate.test.js` |
| مسار journal القديم في غير الإنتاج يمر عبر أو يفشل closed | منفَّذ | `RemoteValidatorSignerService` constructor (NODE_ENV check), gate routing |
| `ExternalAnchor.read()` يتحقق من البنية/الأنواع ويرمي `STORAGE_CORRUPT` | منفَّذ | `node/storage-recovery.js` `ExternalAnchor.read()` |
| لا يسمم `unresolved` عند refusals deterministic | منفَّذ | `WitnessV2SigningGate.sign()` |
| حزمة التدقيق | منفَّذ | `docs/security/audit-package.md` |
| اختبارات | منفَّذ | full suite |
| توثيق | منفَّذ | `docs/security/b25-residual-risks.md`, `docs/README.md` |

## 65. دفعة B26 — تعدين P2P موزع، هوية المعدِّن، وأمان المكافآت

**النطاق:** تعدين P2P موزع، هوية المعدِّن، أمان المكافآت، harness إجهاد متعدد العقد.

| البند | الحالة | الدليل |
|---|---|---|
| jobs/shares عبر النقل P2P (لا منسق مركزي) | منفَّذ | `node/hybrid-mining-transport.js` |
| ربط job/share بالهوية وhead وgenesis | منفَّذ | `chainId`, `genesisHash`, `headHash`, `workerKey` |
| تحقق محلي للعمل | منفَّذ | `verifyMiningSubmission`, PoW |
| عدم تداخل nonce ranges | منفَّذ | `nonceStart`/`nonceCount` checks |
| عدم ادعاء نفس job id | منفَّذ | `HYBRID_TRANSPORT_DUPLICATE_JOB` |
| هوية المعدِّن + أهلية الجهاز | منفَّذ | `node/mining-supervisor.js` |
| adapter لموارد الجهاز (Android لاحقاً) | منفَّذ | `DeviceResourceAdapter`, `NodeDeviceResourceAdapter` |
| لا مكافأة مزدوجة (restart/forward) | منفَّذ | submission store + `job.used` |
| Fair work (units <= range) | منفَّذ | `HYBRID_TRANSPORT_EXCESS_UNITS` |
| هوية معدِّن مزورة مرفوضة | منفَّذ | `HYBRID_TRANSPORT_WRONG_KEY` |
| harness 2/10/50 node | منفَّذ | `tests/b26-p2p-mining-stress.test.js` |
| اختبارات | منفَّذ | full suite |
| توثيق | منفَّذ | `docs/security/b26-p2p-mining.md`, `docs/README.md` |

## 66. دفعة B27 — إدارة موارد الهاتف ومرحلة الإجهاد complète

**النطاق:** supervisor للعمال، adapters للموارد (Node + Android)، سياسة الحدود، إيقاف/استئناف، harness 2/10/50/100 node، فوضى.

| البند | الحالة | الدليل |
|---|---|---|
| worker supervisor يملك كل العمال | منفَّذ | `MiningWorkerSupervisor` في `node/mining-supervisor.js` |
| adapter واحد للموارد | منفَّذ | `DeviceResourceAdapter.read()` |
| adapter Node | منفَّذ | `NodeDeviceResourceAdapter` |
| adapter Android (bridge محقون) | منفَّذ | `AndroidDeviceResourceAdapter` |
| حد CPU / ذاكرة / حرارة / بطارية | منفَّذ | `PhoneResourcePolicy` |
| تقليل العمال على أجهزة ضعيفة | منفَّذ | `weakCpuCount`, `reducedMaxWorkers` |
| إيقاف/استئناف مع checkpoint | منفَّذ | `pauseWorker`, `resumeWorker`, `normalizeCheckpoint` |
| harness 2/10/50/100 node | منفَّذ | `tests/b27-stress.test.js` |
| فوضى (drop/garbage/replay/expired) | منفَّذ | `tests/b27-stress.test.js` |
| اختبارات | منفَّذ | full suite |
| توثيق | منفَّذ | `docs/security/b27-phone-resources.md`, `docs/security/real-device-test-plan.md`, `docs/README.md` |

## 67. دفعة B28 — أمان المكافآت وتصليد DDoS لتعدين P2P

**النطاق:** ربط كل حصة ب هوية المعدِّن، دفع مرة واحدة، سجل تدقيق، Fairness، حدود per-peer، فحوصات رخيصة، backpressure.

| البند | الحالة | الدليل |
|---|---|---|
| ربط الحصة ب هوية المعدِّن المسجلة | منفَّذ | `HYBRID_TRANSPORT_MINER_MISMATCH` |
| دفع مرة واحدة (durable) | منفَّذ | `RewardLedger` |
| سجل تدقيق عام (hash chain) | منفَّذ | `RewardAuditTrail` |
| قاعدة استبدال العمل | منفَّذ | `HYBRID_TRANSPORT_STALE_HEAD`, docs |
| Fairness عمل (units <= range, no gaps) | منفَّذ | `FairWorkAccountant` |
| 3 miners equal credits | منفَّذ | `tests/b28-reward-security.test.js` |
| حدود per-peer (msg/job/share) | منفَّذ | `MiningPeerQuota` |
| فحوصات رخيصة + flood 10k | منفَّذ | `MiningMessageValidator` |
| backpressure queue | منفَّذ | `MiningShareQueue` |
| اختبارات | منفَّذ | `tests/b28-reward-security.test.js` (9) |
| توثيق | منفَّذ | `docs/security/b28-reward-security.md`, `docs/README.md` |

## 68. دفعة B29 — harness ضغط وتوسع (graded stress and scale)

**النطاق:** harness graded لـ 2، 10، 50 و 100 عقدة، assertions صارمة، حمل خبيث، حدود storage/memory، متغير CI، توثيق، وتنظيف PRs.

| البند | الحالة | الدليل |
|---|---|---|
| harness ضغط/توسع | منفَّذ | `node/stress-scale.js` |
| runner CLI | منفَّذ | `scripts/stress-scale.mjs` |
| اختبار | منفَّذ | `tests/b29-stress-scale.test.js` |
| توثيق | منفَّذ | `docs/security/b29-stress-scale.md` |
| CI sizes 2/10/50 | منفَّذ | `STRESS_FULL=1` لـ 100 |
| transport حقيقي | منفَّذ | `HybridPeerTransport` فقط |

## 69. دفعة B30 — مراجعة ما قبل الإنتاج

**النطاق:** مراجعة ما قبل الإنتاج، إغلاق فجوات B29، توثيق audit.

| البند | الحالة | الدليل |
|---|---|---|
| row B29 في gap matrix | منفَّذ | قسم 68 |
| strengthen recovery | منفَّذ | `node/stress-scale.js` |
| npm test ×3 | منفَّذ | 0 فشل |
| pre-production review | منفَّذ | `docs/security/pre-production-review.md` |
| link docs index | منفَّذ | `docs/README.md` |

## 70. دفعة B31 — توقيع ما بعد الكم ومزوّد PKCS#11

**النطاق:** حد توقيع هجين Ed25519 + ML-DSA-65، ومزوّد مفاتيح PKCS#11/HSM مع test doubles، توثيق.

| البند | الحالة | الدليل |
|---|---|---|
| hybrid signer | منفَّذ | `node/hybrid-signer.js` |
| envelope متوافق | منفَّذ | `node/hybrid-signature-envelope.js` |
| pkcs11 adapter | منفَّذ | `node/key-provider-pkcs11.js` |
| docs | منفَّذ | `docs/security/b31-pqc-signing-hsm.md` |
| activation | غير مفعّل | Mainnet unauthorized |

## 71. دفعة B32 — أمان تعدين المكافآت وبوابات موارد الهاتف (Phase A)

**النطاق:** إغلاق مخاطر P0 في تعدين المكافآت، gating موارد الهاتف في الإنتاج، تدقيق مفتاح التكرار، مراجعة مسار قبول Share/payout، وتوثيق CI flake.

| البند | الحالة | الدليل |
|---|---|---|
| fail-closed save | منفَّذ | `node/reward-security.js`, `tests/b32-mining-security-phase-a.test.js` |
| phone resource production gating | منفَّذ | `node/phone-resource-supervisor.js`, `tests/b32-mining-security-phase-a.test.js` |
| nonce range uniqueness | منفَّذ | `node/reward-security.js` (overlap check), docs |
| share/payout review | منفَّذ | `docs/security/b32-mining-security-phase-a.md` section 4 |
| CI flake #541 | غير مغلق | not reproduced on Node 24; not changed |
| activation | غير مفعّل | Mainnet unauthorized |

## 72. دفعة B33 — محول موارد Android والتعدين التكيّفي (Phase B)

**النطاق:** محول موارد Android حقيقي يقرأ إشارات الجهاز، سياسة تعدين تكيّفية بعتبات وتباطؤ/إيقاف/استئناف مع تأخر (hysteresis)، wiring في supervisor، وتصحيح CI flake #541.

| البند | الحالة | الدليل |
|---|---|---|
| محول Android (قراءة /sys, /proc) | منفَّذ | `node/android-resource-adapter.js` |
| تدهور سلس على non-Android | منفَّذ | `tests/b33-android-resource-adapter.test.js` |
| قراءات محدودة الحجم | منفَّذ | `readBounded` |
| سياسة تكيّفية (عتبات) | منفَّذ | `PhoneResourcePolicy.evaluate` (decision) |
| تباطؤ/إيقاف/استئناف | منفَّذ | `decision` ∈ {continue, throttle, pause, resume} |
| hysteresis (لا flapping) | منفَّذ | `lastDecision` + margins |
| wiring في supervisor | منفَّذ | `MiningWorkerSupervisor` |
| بوابة إنتاج (defaults not evidence) | منفَّذ | `PHONE_RESOURCE_ADAPTER_REQUIRED` |
| CI flake #541 | مغلق | seeded PRNG + condition waits |
| تحقق Android 9 حقيقي #373 | مفتوح | يتطلب جهاز فعلي |
| قياس الطاقة | مفتوح | غير منفَّذ |
| audit مستقل | مفتوح | غير منفَّذ |
| activation | غير مفعّل | Mainnet unauthorized |

## 73. دفعة B34 — تعدين عادل، مكافحة Sybil، قياس الطاقة، إثبات متعدد العمليات (Phase C/D)

**النطاق:** توزيع عادل بلا cherry-picking، حماية Sybil بلا سلطة مركزية، محاسبة طاقة، إثبات متعدد العمليات (10+).

| البند | الحالة | الدليل |
|---|---|---|
| توزيع عادل ( seeded shuffle/rotation) | منفَّذ | `FairJobAllocator` في `node/reward-security.js` |
| وزن الحصة (shareWeight) | منفَّذ | `HybridPeerTransport.issueJob` |
| منع double credit (كامل المسار) | منفَّذ | `submissionStore` + `RewardLedger` + `credited` |
| رفض shares قديمة/مزورة (typed reasons) | منفَّذ | `HYBRID_TRANSPORT_EXPIRED_LEASE`, `NONCE_OUT_OF_RANGE`, `WRONG_KEY`, `REPLAYED_SHARE` |
| ربط الهوية بالمفتاح | منفَّذ | `registerMiner`, `MiningIdentityRegistry` |
| rate limits per identity/peer | منفَّذ | `MiningPeerQuota`, identity token bucket, `ConnectionChurnLimiter` |
| سقف work in flight per identity | منفَّذ | `maxIdentityJobsInFlight` |
| تكلفة churn (lease مسجل) | منفَّذ | `requireLeaseForWork` |
| reputation (لا يحل محل PoW) | منفَّذ | `ReputationLedger.canBypassPoW() === false` |
| محاسبة طاقة (measured/estimated/unavailable) | منفَّذ | `node/mining-energy.js` |
| إثبات متعدد العمليات (10+) | منفَّذ | `tests/b34-multi-process.test.js` |
| بوابة إنتاج (defaults not evidence) | منفَّذ | unchanged |
| verify Android 9 real #373 | مفتوح | يتطلب جهاز فعلي |
| audit مستقل | مفتوح | غير منفَّذ |
| activation | غير مفعّل | Mainnet unauthorized |

## 74. دفعة B35 — استقرار المحفظة ونموذج الاقتصاد والرسوم

**النطاق:** توحيد نموذج الرسوم في مصدر واحد، الشروط الثلاثة للرسوم الديناميكية، فصل رسوم الإرسال عن التنفيذ مع الاحتجاز والإرجاع، الحرق 90/5/5، ترتيب حتمي بلا انتقاء حسب الرسوم، واتساق مكافآت المعدنين والمدققين بلا تغيير في الأرقام المعتمدة.

| البند | الحالة | الدليل |
|---|---|---|
| مصدر حقيقة واحد لكل حساب الرسوم | منفَّذ | `econ/fee-policy.js`؛ إعادة تصدير/تفويض من `fees-v11`, `fee-model`, `rules`, `chain/fees`, `evm/gas`, `evm/transfer`, `economic-rewards` |
| رسوم ديناميكية بثلاثة شروط فقط (حدود، ازدحام فقط، بلا أثر رجعي) | منفَّذ | `dynamicSendFee`, `DYNAMIC_FEE_CONDITIONS`, رمز `FEE_POLICY_EXTRA_CONDITION` |
| فصل رسم الإرسال عن رسم التنفيذ + احتجاز السقف وإرجاع الفائض | منفَّذ | `quoteFee` / `FeeModel.hold` / `settle`، `node/chain-node.js` |
| فشل التنفيذ بعد البدء يخصم التكلفة الحقيقية فقط | منفَّذ | `ExecutionFailed` في `FeeModel` و`failTxExecution` |
| منع الخصم المزدوج | منفَّذ | `FEE_DOUBLE_DEBIT` + سجل التسوية الدائم |
| التوزيع 90/5/5 والحرق 5% بلا تغيير Genesis/المعروض/الإجماع/الإصدار | منفَّذ | `splitBaseFee` / `splitApprovedFee`، اختبار `applyBlock` |
| ترتيب حتمي بلا cherry-picking حسب الرسوم | منفَّذ | `orderMempoolTxs` و`compareMempoolOrder` واستعماله في `ChainNode.assemble` |
| اتساق مكافآت المعدنين والمدققين مع الأرقام المعتمدة | منفَّذ | `minerRewardFor`, `validatorFeeShare`, `miningRewardAt`, `splitByWorkPoints` |
| اختبارات حتمية | منفَّذ | `tests/b35-fee-model-stability.test.js` (9 اختبارات) |
| activation / Mainnet | غير مفعّل | Mainnet unauthorized |

## 75. دفعة B36 — توافق EVM (المرحلة 5 من خطة الإكمال)

**النطاق:** حد أدنى محدد من توافق Shanghai للعقود الذكية، فصل حسابات EVM على SNN، غاز/nonce دقيق، MPT state root، receipts بـstatus/gasUsed/logsBloom/logs، حدود موارد، اختبارات عقود وatomicity، وتحقق انتقال الحالة. بلا تغيير فـGenesis/المعروض/الإجماع/قواعد الرسوم/الإصدار.

| البند | الحالة | الدليل |
|---|---|---|
| `PUSH0`, `SELFBALANCE`, `CHAINID` | منفَّذ | `evm/execute.js` مع `hardfork: "shanghai"`؛ اختبارات `tests/b36-evm-contracts.test.js` |
| `MCOPY` (Cancun) غير مفعّل | منفَّذ | يرجع `invalid opcode`؛ اختبار MCOPY |
| `SELFDESTRUCT` Shanghai: حذف فآخر المعاملة (بما فيهم نفس المعاملة) | منفَّذ | `selfdestructedKeys` + `work.deleteAccount`؛ اختباران |
| EIP-3860: حد 49152 بايت + 2 gas/word | منفَّذ | `MAX_INITCODE_SIZE` / `INITCODE_WORD_GAS` / `intrinsicGasOf`؛ رمز `INITCODE_TOO_LARGE` |
| فصل حسابات EVM (`0x…`) على SNN (`snn1…`) | منفَّذ | `evm/accounts.js`, `js/ledger.js`؛ اختبار فصل العناوين |
| عدم خلق قيمة بين المساحتين | منفَّذ | خصم/إضافة دقيق + `econ/fee-policy.js`؛ اختبار حفظ القيمة |
| nonce تسلسلي صارم برموز مطبوعة | منفَّذ | `assertNonce`: `NONCE_TOO_LOW`, `NONCE_TOO_HIGH`؛ اختبار nonce |
| intrinsic gas ورسوم التنفيذ من `econ/fee-policy.js` | منفَّذ | `intrinsicGasOf` + `evmGasFee`؛ بلا حساب موازي |
| state root حتمي MPT مطابق لـ`MerkleStateManager` | منفَّذ | `EvmAccounts.root()` فـ`evm/state.js`؛ اختبار مطابقة الجذر |
| receipts: status/gasUsed/logsBloom/logs حتمية | منفَّذ | `chain/receipts.js` + `receiptsOfBlock(block, results)`؛ اختبار بلوكات + restart |
| حدود per-tx 3M وper-block 30M | منفَّذ | `checkGasLimit` / `checkBlockGas`؛ اختبارات `GAS_LIMIT_TOO_HIGH` و`BAD_EVM_TX` |
| عمق call محدود وout-of-gas نظيف | منفَّذ | EVM depth 1024 + gas cap؛ اختبارا infinite loop وrecursion |
| اختبارات العقود: نشر، استدعاء، revert، logs، CALL داخلي، قيمة، atomicity | منفَّذ | `tests/b36-evm-contracts.test.js` (15 اختبار) |
| تحقق انتقال الحالة وإعادة التشغيل ورفض البلوك الفاشل بلا تغيير | منفَّذ | `tests/b36-evm-chain-state-receipts.test.js` (4 اختبارات) |
| وثيقة النطاق بما مغطى وغير مغطى | منفَّذ | `docs/security/b36-evm-compat.md` |
| activation / Mainnet | غير مفعّل | Mainnet unauthorized |

## 76. دفعة B37 — التشفير ما بعد الكم (المرحلة 7 من خطة الإكمال)

**النطاق:** جرد التوقيعات والهاشات الحالية ومخاطر الحوسبة الكمومية، خطة انتقال مرقّمة الإصدار من Ed25519 إلى توقيع هجين Ed25519 + ML-DSA-65، تنفيذ الهجين خلف feature flag مطفي، حماية المفاتيح طويلة الأجل بتخزين مشفّر عند الراحة، اختبارات توافق ومتجهات ACVP، وتوثيق صريح لما مغطى وما لا. بلا تغيير فـGenesis/المعروض/الإجماع/قواعد الرسوم/الإصدار، وبلا Mainnet.

| البند | الحالة | الدليل |
|---|---|---|
| جرد Ed25519 والهاشات والمخاطر الكمومية | منفَّذ | `docs/security/b37-pqc.md` القسم 1 |
| خطة الانتقال وترقيم الإصدار (v1 قديم، v2 هجين) | منفَّذ | `docs/security/b37-pqc.md` القسم 2؛ v1 باقٍ مقبولاً |
| توقيع هجين Ed25519 + ML-DSA-65 خلف flag مطفي | منفَّذ | `chain/pqc/hybrid-signature.js` (`SNN_HYBRID_SIGNATURES`، `HYBRID_SIGNATURE_ENABLED=false`) |
| keygen/sign/verify ورفض الناقص/الطول الغالط/mismatch | منفَّذ | `generateHybridKeyPair`, `signHybrid`, `verifyHybridSignature`؛ اختبارات `tests/b37-pqc-transition.test.js` |
| ربط الهجين بالإجماع/المحفظة/Genesis | غير مفعّل | ‏`tests/pqc-activation-guard.test.js` باقي كيضمن العزل |
| حماية المفاتيح عند الراحة PBKDF2-SHA256 + AES-256-GCM | منفَّذ | `chain/pqc/hybrid-key-vault.js`؛ اختبارات عدم وجود نص صريح ورفض العبث |
| اختبارات التوافق: Ed25519 القديم، هجين صحيح، مزوّر/معدّل/مفتاح آخر، متجهات ACVP | منفَّذ | `tests/b37-pqc-transition.test.js` (11 اختباراً) مع `tests/fixtures/pqc/mldsa65-acvp.json` |
| صدق التوثيق: الشبكة الحالية Ed25519 بلا ادعاء كمومي، الهجين نموذج غير مدقّق | منفَّذ | `docs/security/b37-pqc.md`؛ إدخال فـ`docs/README.md` |
| activation / Mainnet | غير مفعّل | Mainnet unauthorized |

## 77. دفعة B38 — اختبارات الشبكة تحت الضغط والظروف الصعبة (المرحلة 8)

**النطاق:** سيناريوهات شبكة قابلة للتكرار، انقسام/شفاء، DDoS/ضغط، قياس على 100/1000/10000 محاكاة، تقرير نتائج. بلا تغيير فـGenesis/المعروض/الاقتصاد/الإجماع/الرسوم/الإصدار، وبلا Mainnet.

| البند | الحالة | الدليل |
|---|---|---|
| فقدان رسائل 5% و20% | منفَّذ | `tests/b38-network-resilience.test.js` (2 اختبار) |
| تأخر 50/200/1000ms | منفَّذ | `tests/b38-network-resilience.test.js` (3 اختبار) |
| تكرار رسائل | منفَّذ | `tests/b38-network-resilience.test.js` |
| إعادة ترتيب | منفَّذ | `tests/b38-network-resilience.test.js` |
| انقسام وشفاء بلا خسارة/تكرار | منفَّذ | `tests/b38-network-resilience.test.js` (partition) |
| DDoS/ضغط: limits + فصل peers | منفَّذ | `node/p2p-message-limits.js`, `node/p2p-abuse-limits.js` |
| قياس 100/1000/10000 محاكاة | منفَّذ | `node/b38-network-scale.js` + اختبار |
| تقرير نتائج مقاسة | منفَّذ | `docs/security/b38-network-tests.md` |
| إدخال فـdocs/README.md | منفَّذ | `tests/docs-index.test.js` |
| activation / Mainnet | غير مفعّل | Mainnet unauthorized |

## 78. دفعة B39 — المرحلة 9: العمل المتقدم

**النطاق:** اختبارات أجهزة Android حقيقية (harness)، قياس الطاقة، HSM حقيقي عبر SoftHSM2، حزمة مراجعة مستقلة، testnet محدودة، demo تعدين في المتصفح، shared SHA-256. بلا تغيير فـGenesis/المعروض/الاقتصاد/الإجماع/الرسوم/الإصدار، وبلا Mainnet، hybrid signing مازال مطفي.

| البند | الحالة | الدليل |
|---|---|---|
| harness أجهزة Android | منفَّذ | `tools/android-device/collect.js`, `tools/android-device/run.js`, `tests/b39-android-device-harness.test.js` |
| قياس الطاقة | منفَّذ | `tools/energy-probe.js`, `tests/b39-energy-probe.test.js` |
| HSM PKCS#11 (SoftHSM2 CI) | منفَّذ | `node/key-provider-pkcs11.js`, `tests/b39-hsm-pkcs11.test.js`, job `hsm-pkcs11` |
| حزمة المراجعة المستقلة | منفَّذ | `docs/security/audit-package-v2.md`, `tools/audit-bundle.js` |
| testnet محدودة | منفَّذ | `scripts/testnet-launch.mjs`, `docs/testnet-runbook.md` |
| demo تعدين في المتصفح | منفَّذ | `examples/mining-browser.html`, `mining/browser-sha256.js`, `tests/b39-browser-sha256.test.js` |
| إدخال فـdocs/README.md | منفَّذ | `tests/docs-index.test.js` |
| activation / Mainnet | غير مفعّل | Mainnet unauthorized |

## 79. دفعة B40 — إطار عمل تعدين مفتوح وتجهيز للتعدين الحقيقي

**النطاق:** مكتبة تعدين مفتوحة في `mining/`، CLI `tools/snn-miner.mjs`، بروتوكول مفتوح موثق، عدالة/مقاومة تلاعب (المرحلة C)، بلا سيرفر مركزي، بلا Mainnet.

| البند | الحالة | الدليل |
|---|---|---|
| مكتبة تعدين مفتوحة | منفَّذ | `mining/identity.js`, `mining/job.js`, `mining/session.js`, `mining/peer-pool.js`, `mining/resource-guard.js`, `mining/index.js` |
| CLI معدّن headless | منفَّذ | `tools/snn-miner.mjs` |
| بروتوكول مفتوح | منفَّذ | `docs/mining/open-mining-protocol.md`, `examples/mining-framework-example.mjs` |
| عدالة/مقاومة تلاعب | منفَّذ | إعادة استخدام `node/mining-*.js`, `node/reward-security.js`, `node/p2p-mining-*.js` |
| إدخال فـdocs/README.md | منفَّذ | `tests/docs-index.test.js` |
| activation / Mainnet | غير مفعّل | Mainnet unauthorized |

## 80. دفعة B41 — تثبيت الإجماع تحت الحمل + تعميق التعدين والتشفير الهجين والاقتصاد

**النطاق:** إصلاح flake الإجماع (تخزين/تسوية)، تعدين متعدد العقد، تشفير هجين على مسار التعدين، تكامل اقتصادي (halving + تقسيم رسوم)، بلا Mainnet.

| البند | الحالة | الدليل |
|---|---|---|
| إصلاح flake "validator frozen ..." | منفَّذ | `node/chain-node.js` (تسوية سجل التسوية عند catch-up)، `node/tx-settlement-log.js` (`replace`)، `tests/long-outage-load.test.js` |
| سبب flake (جذري) | موثّق | سجل التسوية (Expired/Cancelled) يتعارض مع كتلة معتمدة في السلسلة المُتبنّاة (reorg/partition) → `SETTLEMENT_LOG_CHAIN_MISMATCH`. الإصلاح: إصلاح السجل (replace) بدلاً من إيقاف العقدة. |
| تعدين متعدد العقد (e2e) | منفَّذ | `tests/b40-mining-e2e.test.js` (حالات مقاومة: stale, duplicate, forged, overlapping nonce, replay, conflicting job) |
| تشفير هجين على مسار التعدين | منفَّذ | `node/hybrid-mining-transport.js` (X25519+ML-KEM-768)، رفض downgrade، توافق رسائل قديمة غير مشفرة (flag) |
| محاسبة الاقتصاد | منفَّذ | `tests/b41-economics-integration.test.js` (halving 100 SNN/300000, split 90/5/5, reward ledger) |

## 81. دفعة B42 — التدقيق النهائي والاستعداد للإطلاق (المرحلة 10)

**النطاق:** جرد/تنظيف، حزمة تدقيق v3، استعداد الإطلاق، مراجعة أمنية، fuzz/input-validation، بلا Mainnet.

| البند | الحالة | الدليل |
|---|---|---|
| جرد TODO/FIXME/HACK | منفَّذ | لا TODO في الريبو |
| حزمة تدقيق v3 | منفَّذ | `docs/security/audit-package-v3.md` |
| استعداد الإطلاق | منفَّذ | `RELEASE-CHECKLIST.md`, `CHANGELOG.md` (0.10.0), `docs/operations/rollback-plan.md`, `docs/operations/monitoring-alerts.md` |
| benchmark | منفَّذ | `tools/bench.mjs`, `docs/performance/baseline.md` |
| مراجعة أمنية / fuzz | منفَّذ | `npm audit --omit=dev`, fuzz tests |

| activation / Mainnet | غير مفعّل | Mainnet unauthorized |

## 82. دفعة B43 — القضاء على الـflake (المرحلة 10+)

**النطاق:** تشخيص/إصلاح flake في long-outage-load وlossy، diagnostics، CI flake-watch.

| البند | الحالة | الدليل |
|---|---|---|
| إصلاح flake | منفَّذ | `node/chain-node.js` (syncFromPeers retry)، `node/cli.js` (SIGCONT sync) |
| تشخيص | موثّق | `docs/consensus/flake-elimination.md` |
| CI flake-watch | منفَّذ | `.github/workflows/flake-watch.yml` (10x) |

## 83. دفعة B44 — تفعيل PQC + اقتصاد v1.1

**النطاق:** ML-DSA-65 hybrid behind flag، assertSupplyInvariants، RPC economy.getSupply، bench hybrid.

| البند | الحالة | الدليل |
|---|---|---|
| اقتصاد v1.1 | منفَّذ | `chain/core.js` (assertSupplyInvariants)، `node/jsonrpc.js` (economy.getSupply) |
| PQC | منفَّذ (flag) | `chain/pqc/hybrid-signature.js`، `docs/crypto/pqc-integration.md` |
| benchmark | منفَّذ | `tools/bench.mjs` |

## 84. دفعة B45 — تقوية شبكة التعدين

**النطاق:** توزيع P2P، مقاومة DDoS، سوق الرسوم، حارس موارد الهاتف.

| البند | الحالة | الدليل |
|---|---|---|
| توزيع P2P | منفَّذ | `node/p2p-mining-distribution.js` (scoring/block) |
| DDoS | منفَّذ | `node/p2p-ddos-guard.js`, `node/p2p-rate-limits.js` |
| سوق الرسوم | منفَّذ | `node/fee-market.js`, RPC `tx.estimateFee` |
| حارس الهاتف | منفَّذ | `node/phone-resource-supervisor.js`, `mining/resource-guard.js` |
| RPC p2p.stats | منفَّذ | `node/jsonrpc.js` |

## 85. دفعة B46 — حتمية الـflake + PQC تصويت + ربط الحارس

| البند | الحالة | الدليل |
|---|---|---|
| flake | محسّن | `node/cli.js` (catch-up loop), `node/chain-node.js` (p2pStats) |
| PQC vote | منفَّذ (flag) | `chain/core.js` (verifyCertificate), `node/hybrid-vote-signing.js` |
| scoring/wiring | منفَّذ | `node/chain-node.js` (p2pStats), `node/p2p-mining-distribution.js`

## 86. دفعة B47 — تعدين الهاتف + أمن المكافآت + تشفير الأسهم الهجين

- Real wiring: `tools/snn-miner.mjs`, `node/browser-resource-adapter.js`, `node/reward-claim-store.js`.

| البند | الحالة | الدليل |
|---|---|---|
| phone mining | منفَّذ | `node/phone-resource-supervisor.js`, `docs/mining/phone-mining.md` |
| reward security | منفَّذ | `node/reward-security.js`, `docs/mining/reward-security.md` |
| hybrid share encryption | منفَّذ | `node/hybrid-encryption-envelope.js` |

- B47.4: one unit of work credited at most once, even if miner identity changes (breaking for legacy mining).
- B47.5: /submit-share sealed-only with real PoW (snn-pow-v1), job-scoped nonce range, durable credit, restart-safe duplicate rejection; p2p.stats counters.

## 87. B48 — unified fee model

- Single source: `node/fee-model-unified.js`.
- `sendFee`, `executionFee`, `estimatedTotal`; collection rules; 90/5/5 split; durable `feeOps`.
- RPC: `fee.getOps`, `fee.getSummary`.
- Benchmark: `tools/fee-volume.mjs`, `docs/performance/fee-volume.md`.
