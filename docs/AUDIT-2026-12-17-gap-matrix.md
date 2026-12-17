# مصفوفة الفجوات والجاهزية — 2026-12-17

**الغرض:** هذه الوثيقة تجيب على سؤال واحد: ما الذي توثّقه `docs/` وما الذي ينفّذه الكود فعلاً، وما المتبقي قبل كل مرحلة.
**الأساس:** شجرة المستودع كاملة (406 ملفاً) عند الالتزام `f160421`، مع قراءة الوثائق المرجعية لكل مجال.
**حالة CI عند المراجعة:** Test suite، CodeQL، Semgrep، OSV Dependency Scan — ناجحة على `f160421`.
**قاعدة القراءة:** `منفَّذ` تعني وجود وحدة واختبارات لها في الشجرة؛ ولا تعني اعتماداً أمنياً مستقلاً ولا تفعيلاً على شبكة.

## 1. التشفير الكمومي الهجين (Ed25519 + ML-DSA-65)

| البند | الحالة | الدليل في الكود |
|---|---|---|
| مغلف التوقيع الهجين | منفَّذ | `node/hybrid-signature-envelope.js`، `tests/hybrid-signature-envelope.test.js` |
| التحقق من التوقيع الهجين | منفَّذ | `node/hybrid-signature-verifier.js`، `tests/hybrid-signature-verifier.test.js` |
| مغلف المدقق الهجين | منفَّذ | `node/hybrid-validator-envelope.js`، `tests/hybrid-validator-envelope.test.js` |
| تحقق مستقل عبر Bouncy Castle | منفَّذ في CI | `.github/workflows/test.yml` (وظيفة hybrid-crypto)، `tools/pqc-bc-oracle`، `tools/hybrid-interop` |
| متجهات ACVP/KAT ومسبار وقت التشغيل | أدوات موجودة | `scripts/pqc-acvp-mldsa65-bc.mjs`، `scripts/pqc-runtime-probe.mjs`، `docs/security/pqc-acvp-kat-report.md` |
| بوابات التفعيل | قائمة كحاجز | `tests/pqc-activation-guard.test.js`، `tests/production-signer-boundary.test.js` |

**الفجوة:** لا تفعيل على Testnet أو Mainnet، ولا اعتماد أمني مستقل لمسار ML-DSA-65. وجود اختبارات بوابة التفعيل يعني أن التفعيل قرار منفصل يحتاج قرار المالك ومراجعة، لا مجرد كود.

## 2. محرك التعدين

منفَّذ فعلاً (وفق `docs/mining-engine-hardening-v1.md` ووحداته):

- تعدين تعاوني غير حاصر مع إلغاء عبر AbortSignal: `chain/pow.js` (mineAsync).
- عقد مهمة صارم للتعدين الخارجي وسجل قبول: `node/mining-job-contract.js`، `node/mining-submission-store.js`، `node/mining-work-attachment.js`.
- مزوّد ونقل HTTPS للمعدّن الخارجي داخل دورة حياة العقدة: `node/external-mining-provider.js`، `node/external-miner-https-transport.js`.
- تأكيد الحل فقط بعد قبول دائم: الالتزام `5377c7a`.

**الفجوات المتبقية بالترتيب:**

1. بروتوكول P2P موثّق لبث المهام واستقبال الحلول، بحصص لكل نظير وضغط عكسي — غير منفَّذ.
2. رفض العمل القديم عند تغيّر الجولة أو الأب: الوثيقة تصرّح بأن إلغاء تغيّر الجولة واستبدال العمل القديم غير منفَّذين.
3. سجل منع الإعادة دائم لكنه محلي لعقدة واحدة (RecordLog) وليس مشتركاً بين النسخ.
4. قياسات CPU والذاكرة وتأخير حلقة الأحداث عند صعوبة واقعية: وظيفة benchmark في CI لا تعمل إلا في طلب دمج عنوانه يحتوي benchmark.

## 3. توقيعات المدققين وشهود التوقيع

منفَّذ: واجهة توقيع غير متزامنة تفشل مغلقة (`chain/consensus.js` و`docs/security/validator-signing-interface.md`)، خدمة توقيع عن بُعد (`node/remote-validator-signer-service.js`، `node/remote-validator-signer-https.js`)، سجل نوايا دائم (`node/validator-signer-journal.js`)، وقراءات مؤرشفة محدودة (`node/bounded-file.js` مستخدم فعلاً في سجل النوايا وسجل أمان الإجماع).
شهود: خدمة عقد (`node/signer-witness-service.js`)، عميل HTTPS (`node/signer-anti-rollback-witness.js`)، مرساة ثقة (`node/signer-witness-trust-anchor.js`)، ومخططات PostgreSQL (`migrations/postgresql/001..006`).

**الفجوة الكبرى:** لا يوجد Backend إنتاجي لخدمة الشاهد. `docs/security/remote-signer-integration-gap-matrix.md` يعدد البوابات غير القابلة للتفاوض: معاملة ذرّية واحدة تربط الحجز في الشاهد والنية المحلية واستدعاء المفتاح وحفظ التوقيع؛ بوابة بدء تشغيل توفّق المصادر الأربعة قبل تفعيل أي مسار توقيع؛ اختبار حقن أعطال على كل حد حفظ؛ وفصل مرساة الثقة عن مشغّل العقدة.

## 4. المحفظة وواجهة JSON-RPC

- محفظة المتصفح (`js/signing.js`، `js/keystore.js`، `js/ledger.js`، `js/app.js`) منفَّذة مع تحقق صارم.
- واجهة JSON-RPC: أُكملت في هذه الدفعة (انظر القسم 6).
- **فجوة متبقية:** `eth_getTransactionByHash` غير منفَّذ، فلا تستطيع المحفظة تتبّع معاملتها حتى التأكيد. معاملات EIP-1559 وEIP-2930 مرفوضة بقرار منتج، والعقود الذكية غير مدعومة.

## 5. VRF والاقتصاد

- VRF: تنفيذ RFC 9381 مع متجهات اختبار (`chain/vrf.js`، `tests/vrf.test.js`)، لكنه **غير موصول** باختيار المُقترح، و`docs/hybrid-mainnet-report.md` يذكر أن الحساب بـ BigInt متغير الزمن وغير معتمد للإنتاج.
- الاقتصاد: قواعد وخزينة مع اختبارات (`econ/rules.js`، `econ/treasury.js`)، لكن معاملات Mainnet وتوزيع الرموز والحوكمة غير معتمدة.

## 6. ما تغيّر في هذه الدفعة

| الملف | التغيير |
|---|---|
| `node/jsonrpc.js` | أربع دوال جديدة: `eth_getBlockByNumber` (رأس فقط)، `eth_getCode`، `eth_accounts`، `eth_syncing` |
| `tests/wallet-compat.test.js` | تحديث مصفوفة التوافق وإضافة اختبار للدوال الجديدة |
| `docs/wallet-compatibility.md` | تحديث المصفوفة وقسم MetaMask |
| `docs/README.md` | فهرس الوثائق |
| `tests/docs-index.test.js` | فحص أن كل رابط في الفهرس موجود وأن كل وثيقة مذكورة |

**قيد مقصود:** لا تغيير في قواعد الإجماع ولا في Genesis ولا في الاقتصاد ولا في التفعيل. `eth_getBlockByNumber` يعيد الرأس فقط ويرفض كائنات المعاملات الكاملة بدل تلفيقها، ولا يعيد `baseFeePerGas` حتى تبقى المحافظ على تسعير قديم مدعوم.

## 7. الأولويات

**P0 — تحجب أي تفعيل:** اعتماد أمني مستقل؛ مرساة ثقة مستقلة وBackend إنتاجي للشاهد؛ بوابة بدء تشغيل موحّدة؛ حماية مفاتيح بـ HSM.
**P1 — تحجب التعدين المستقل:** بروتوكول P2P للمهام والحلول؛ رفض العمل القديم عند تغيّر الجولة؛ قياسات أداء واقعية.
**P2 — تجربة المستخدم:** `eth_getTransactionByHash`؛ ربط VRF باختيار المُقترح بعد تأمين حساب ثابت الزمن.

## 8. ما لم يُنفَّذ هنا ولماذا

كل بند في P0 وP1 يغيّر سلوك الإجماع أو يفترض بنية تحتية غير موجودة في المستودع، ووثائق المستودع نفسها تمنع تنفيذه قبل قرار المالك والمراجعة المستقلة. تنفيذها دون اختبار محلي كامل ودون مراجعة يخالف قواعد المستودع نفسها، لذلك بقيت موثّقة كفجوات مقيسة لا كعمل منجَز.
