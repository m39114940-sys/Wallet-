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
- **فجوة متبقية:** معاملات EIP-1559 وEIP-2930 مرفوضة بقرار منتج، والعقود الذكية غير مدعومة. (أُنجز `eth_getTransactionByHash`، فتتبع المحفظة معاملتها من الذاكرة المؤقتة حتى التأكيد.)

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
**P2 — تجربة المستخدم:** ربط VRF باختيار المُقترح بعد تأمين حساب ثابت الزمن.

## 8. ما لم يُنفَّذ هنا ولماذا

كل بند في P0 وP1 يغيّر سلوك الإجماع أو يفترض بنية تحتية غير موجودة في المستودع، ووثائق المستودع نفسها تمنع تنفيذه قبل قرار المالك والمراجعة المستقلة. تنفيذها دون اختبار محلي كامل ودون مراجعة يخالف قواعد المستودع نفسها، لذلك بقيت موثّقة كفجوات مقيسة لا كعمل منجَز.


## 9. ما أُغلق بعد المراجعة (مدموج في `main`)

أُضيفت هذه الوثيقة عند الالتزام `f160421`. بعدها دُمجت ستة طلبات دمج في `main` وأغلقت الفجوات التالية:

| البند | طلب الدمج | الدليل |
|---|---|---|
| `eth_getTransactionByHash` في JSON-RPC وتتبّع المعاملة من الذاكرة المؤقتة حتى التأكيد | #331 | `node/jsonrpc.js`، `tests/evm-transaction-by-hash.test.js` |
| سقف 100,000,000 SNN الصارم على الإصدار بعد فترة الإصدار | #332 | `chain/core.js`، `tests/economics-max-supply.test.js` |
| اختبار حيّ لانقسام الشبكة 2-2 وإعادة التوحيد إلى سلسلة واحدة | #333 | `tests/partition-heal-network.test.js` |
| ضغط سجل قبول التعدين مع حارس تراجع الساعة | #334 | `node/mining-submission-store.js`، `node/node.js`، `tests/mining-submission-store-compaction.test.js` |
| قبول المهمة نفسها في عمليتين مستقلتين (بوابة §6 من عقد القبول عبر النسخ) | #335 | `tests/mining-cross-replica-two-process.test.js` |
| خطة الإطلاق: تدقيق مستقل، Testnet طويل، بوابات Mainnet | #336 | `docs/mainnet-launch-plan.md` |

**حالة الاختبارات على `main` بعد الدمج:** 1152 ناجح، 0 فاشل، 3 متخطّى.

## 10. الفجوات التي تبقى مفتوحة فعلاً

لا شيء منها يُغلق بكود فقط:

1. **حماية إعادة التشغيل الموزعة للتعدين** — منفَّذ حاجز محلي لكل عقدة فقط؛ لا حاجز عالمي بين النسخ.
   العقد في `docs/mining-cross-replica-acceptance-contract.md` (مسودة #308) والتغطية في #335.
2. **بوابة بدء التشغيل الموحّدة للشاهد** — Backend إنتاجي لخدمة الشاهد غير موجود (القسم 3).
3. **VRF غير موصول باختيار المُقترح** — تنفيذ RFC 9381 موجود لكن الحساب بـ BigInt غير حتمي زمنياً (القسم 5).
4. **معاملات EIP-1559/2930 والعقود الذكية** — مرفوضة بقرار منتج (القسم 4).
5. **التفعيل على Testnet/Mainnet** — يحتاج قرار المالك ومراجعة مستقلة، لا كوداً.
6. **التدقيق الأمني المستقل** — لم يبدأ؛ بوابته الأولى في `docs/mainnet-launch-plan.md`.

## 11. دفعة 2026-12-18 — ما دخل `main` فعلاً

| البند | الحالة | الدليل |
|---|---|---|
| تشغيل ML-DSA-65 محلياً | مدموج | `chain/pqc/mldsa65.js`، `chain/pqc/provider.js`، `tests/pqc-mldsa65.test.js`، `docs/security/pqc-ml-dsa-65-runtime.md` |
| التزام رأس الكتلة الكامل (PoW v2) | مدموج وغير مفعّل | `chain/pow-commitment-v2.js`، `chain/pow-header-v2.js`، `docs/security/pow-header-commitment-v2.md` |
| وسيط مهام التعدين الخارجي | مدموج | `node/mining-job-broker.js`، `tests/mining-job-broker.test.js`، `docs/mining/mining-job-broker.md` |
| بوابة توقيع Witness v2 | مدموج وغير موصول | `node/witness-v2-signing-gate.js`، `node/witness-v2-key-invocation.js`، خط التوقيع المُركَّب `node/witness-v2-signing-pipeline.js` (#346)، `docs/security/witness-v2-signing-gate.md` |
| مالكو المسارات الحساسة | مدموج | `.github/CODEOWNERS` |

**حماية الفرع:** مفعّلة فعلاً على `main` وتشترط طلب دمج ومراجعة وفحوصاً خمسة؛ رُفض أول التزام مباشر بسببها، فكل تغيير يمرّ بطلب دمج.

**ما تغيّر في التقييم:** الفجوة الأولى في القسم 3 (لا بوابة تُلزم مسار التوقيع بالنصاب) صار لها تنفيذ مُختبر: مكوّن `witness-v2-key-invocation.js` فوق مكوّني تفويض INTENT وRESULT، وخط التوقيع المُركَّب `witness-v2-signing-pipeline.js` (#346)، لكنها لا تُغلق إلا بعد توصيل خط التوقيع بمخزن نقاط حفظ دائم ونشر سلطات الشاهد. البوابة القديمة `witness-v2-signing-gate.js` لا تصلح للتركيب في `signer-cli` كما هي (انظر `docs/security/witness-v2-signing-gate.md`). PoW v2 يبقى مقيّداً بـ`inactive` حتى قرار تفعيل مستقل.

**ما بقي مفتوحاً بعد هذه الدفعة:**

1. مراجعة خط Witness v2 المُرَّكب (`node/witness-v2-signing-pipeline.js`، #346) ومكوّن `node/witness-v2-key-invocation.js` مع تفويضي INTENT وRESULT كحدّ تكامل البروتوكول، وإسقاط مسار الشاهد الواحد من التشغيل الإنتاجي. لا تُوصل البوابة القديمة `witness-v2-signing-gate.js` في `signer-cli` ولا تُستخدم كبوابة CLI (انظر `docs/security/witness-v2-signing-gate.md`).
2. تغذية نتائج مصالحة بدء التشغيل في مخزن نقاط الحفظ الدائم الذي يعتمد عليه خط التوقيع، وفتح التوقيع فقط على دليل دائم.
3. نشر أربع سلطات شاهد مستقلة على مضيفات منفصلة، بقواعد بيانات ومفاتيح ونسخ احتياطية منفصلة.
4. VRF: موقوف بتصميم موثّق في `docs/vrf-proposer-safety-gate.md`؛ لا يُوصل بـ`proposerFor` قبل بروتوكول قائد فريد ومفاتيح منفصلة وتنفيذ ثابت الزمن.
5. جذر الحالة الموحد، والاقتصاد، وواجهة EVM، والمدفوعات: بلا تغيير في هذه الدفعة.

## 12. دفعة 2026-12-20

| البند | الحالة | الدليل |
|---|---|---|
| فتح التوقيع فقط على دليل دائم (البند 2 في القسم 11) | مُنفَّذ كوحدة مُختبَرة، مع مخزن ملفات مُختبَر (`node/signer-evidence-file-store.js`) وكتابة مشروطة؛ غير موصول بمسار الإنتاج | `node/signer-startup-evidence-gate.js`، `tests/signer-startup-evidence-gate.test.js`، `docs/security/signer-startup-evidence-gate.md` |
| قياسات أداء ليلية بلا حيلة عنوان الطلب (القسم 2، البند 4) | لم يُنفَّذ: تعديل ملفات سير العمل يتطلب صلاحية `workflow` لا يملكها الموصّل؛ يحتاج سطر `schedule` واحداً في `.github/workflows/test.yml` | — |
| تغطية حكم الساعة عند الانحراف والتراجع واختلاف النسخ | مدموج في #351 | `tests/consensus-clock-bounds.test.js` |

**ما بقي مفتوحاً بعد هذه الدفعة:** وصل البوابة بمسار توقيع الإنتاج بعد مراجعة مستقلة، نشر مخزن دائم وخادم شاهد إنتاجي، أربع سلطات شاهد على مضيفات منفصلة، VRF (موقوف بتصميم في `vrf-proposer-safety-gate.md`)، تفعيل PoW v2 وML-DSA-65 على شبكة، معاملات EIP-1559/2930 والعقود الذكية (قرار منتج)، والتدقيق الأمني المستقل.

## 13. دفعة 2026-12-22 — مراجعة وتقليل المخاطر

| البند | الحالة | الدليل |
|---|---|---|
| تعطيل صنبور الاختبار في المتصفح افتراضياً | منفَّذ: لا يُمنح أي رصيد عند إنشاء المحفظة المحلية؛ التفعيل للتطوير المحلي فقط عبر `?demoFaucet=1`، ولا يعمل عند ربط عقدة. `Ledger.credit` وسلوك Genesis/Testnet بلا تغيير | `js/faucet-policy.js`، `js/app.js`، `index.html`، `tests/demo-faucet-policy.test.js` |
| مراجعة state-root والترحيل (issue #63) | V2 منفَّذ ومُختبَر باختبارات ثبات ومكوّنات وتوافق V1، وبقاء V1 وGenesis دون تغيير؛ التفعيل ما زال قرار مالك ومراجعة مستقلة | `chain/stateroot-v2.js`، `tests/stateroot-v2*.test.js`، `tests/stateroot-v1-compat.test.js`، `docs/state-root-v2-proposal.md` |
| تحصين ملفات الشاهد (issue #372) | منفَّذ في `main`: رفض الروابط الرمزية والصلاحيات/المالكية، O_NOFOLLOW، فحص هوية المجلد، واختبارات الاستبدال | `node/witness-file-backend.js`، `tests/witness-file-backend.test.js` |
| عقود nonce في التعدين (مسألة #374) | الجزء المتاح داخل المستودع منفَّذ ومُختبَر (تخصيص nonce غير متداخل، idempotency بعد إعادة التشغيل)؛ المكوّن الاختياري غير موصول بالنشر الإنتاجي | `node/mining-lease-store.js`، `tests/mining-lease-store.test.js`، `tests/mining-lease-wiring.test.js` |
| الترخيص | أُضيف MIT | `LICENSE`، قسم الترخيص في `README.md` |
| إصلاح فشل `long-outage-load` (التحصين والإجماع) | منفَّذ: المدقق الخامل لم يعد يستهلك جولات الإجماع بالمؤقتات؛ كان كل مدقق يتقدم بجولات مختلفة أثناء الخمول، فلا تتفق الأغلبية عند وصول معاملة بعد عودة مدقق متأخر. أُضيف اختبار خاص، وعُدّل `tests/partition-heal-network.test.js` ليتوقع بقاء الجانب الخامل في جولته | `chain/consensus.js` (`isIdle`)، `tests/consensus-idle-rounds.test.js`، `tests/partition-heal-network.test.js` |

**نتيجة الاختبارات المحلية على هذه الدفعة:** `npm test` كامل: 1371 اختباراً، 1367 ناجح، 0 فاشل، 4 متخطّى. هذا لا يغيّر Genesis ولا قواعد التصويت أو الأقفال.

**ما بقي مفتوحاً بعد هذه الدفعة (لا يُغلق بكود فقط):** Backend وشاهد إنتاجي وأربع سلطات على مضيفات منفصلة، HSM، ربط VRF، تفعيل PoW v2 وML-DSA-65 وstateRootV2 على شبكة، معاملات EIP-1559/2930 والعقود الذكية، اختبار على أجهزة/شبكات حقيقية، والتدقيق الأمني المستقل.

## 14. دفعة 2026-12-22 — stateRootV2 (issue #63)

| البند | الحالة | الدليل |
|---|---|---|
| جذر الحالة V2 الكامل (issue #63) | V2 منفَّذ على `main` كوحدة مستقلة اختيارية (`stateRootVersion: 2` في Genesis فقط). هذه الدفعة أضافت مواصفة عربية للنطاق والترميز الكانوني والإصدارات وخطة الترحيل وما لا يغطيه V2 (جذر EVM ليس MPT ولا يغطي كود/تخزين العقود)، واختبارات تغطية لكل مكوّن (رصيد، nonce، stake، jailed، حساب EVM، وسم الإصدار)، وفصل المجال عن V1، وبقاء V2 اختيارياً، ورفض جذر V1 على سلسلة V2، وإعادة replay لسلسلة V1 ذهبية ملتقطة من الالتزام `b8cc774` (قبل V2) دون تغيير. V1 وGenesis وقواعد التصويت والاقتصاد بلا تغيير؛ تفعيل V2 على أي شبكة ما زال قرار مالك ومراجعة مستقلة | `chain/stateroot-v2.js`، `docs/state-root-v2-spec-ar.md`، `tests/stateroot-v2-issue63.test.js`، `tests/fixtures/stateroot-v1-golden-chain.json`، `tests/stateroot-v2.test.js`، `tests/stateroot-v2-chain.test.js`، `tests/stateroot-v2-fuzz.test.js`، `tests/stateroot-v2-peer-sync.test.js`، `tests/stateroot-v1-compat.test.js` |

**ملاحظة على الدمج:** كان هذا الفرع يحمل نسخة مؤقتة من إصلاح الجولات الخاملة في `chain/consensus.js` واختباراته (PR #433) لأن `tests/long-outage-load.test.js` كان يفشل على `main` بدونه. بعد دمج PR #433 في `main` (الالتزام `a98f47b`) صار `main` يحمل الإصلاح نفسه، والدمج يعتمد نسخة `main` ولا يعدّل هذا القسم ملفات الإجماع أو التصويت.

**نتيجة الاختبارات المحلية على هذه الدفعة:** `npm test` كامل: 1376 اختباراً، 1372 ناجح، 0 فاشل، 4 متخطّى. لا تفعيل لـV2 ولا تعديل على V1 أو Genesis.

## 15. دفعة 2026-12-22/23 — المرحلة 1: ربط Witness v2 بمسار التوقيع الإنتاجي

**النطاق:** إغلاق أول ثغرة P0 في خطة الإنهاء V1.0 (Witness والتوقيع) بتوصيل خط التوقيع المركب بمسار `signer-cli` و`RemoteValidatorSignerService`، بلا تفعيل على mainnet أو testnet وبلا تغيير في Genesis أو قواعد التصويت أو الاقتصاد.

| البند | الحالة | الدليل |
|---|---|---|
| توصيل خط التوقيع المركب بمسار التوقيع الإنتاجي (البند 1) | منفَّذ: `node/witness-v2-signer-runtime.js` يبني `createWitnessV2SigningPipeline` فوق تفويضي INTENT/key وRESULT؛ `signer-cli --witness-v2-module` ينشئ التشغيل ويستدعي `restore()` قبل فتح المستمع؛ `RemoteValidatorSignerService` يستخدم `signer` المحقون لكل توقيع ويرفض مغلقاً بلا توقيع عند رفض INTENT أو RESULT أو نقص النصاب. لا يُستخدم `witness-v2-signing-gate.js` القديم | `node/witness-v2-signer-runtime.js`، `node/witness-v2-signing-pipeline.js`، `node/signer-cli.js`، `node/remote-validator-signer-service.js`، `tests/witness-v2-signer-runtime.test.js`، `tests/production-signer-boundary.test.js` |
| فتح التوقيع فقط على دليل دائم (البند 2) | منفَّذ: `restore()` يمر عبر `openSigningOnDurableEvidence` فوق `FileEvidenceStore`؛ غياب الدليل أو رفض المصالحة أو فشل الكتابة يُبقي التشغيل مغلقاً و`sign()` يرفض بـ`WITNESS_V2_RUNTIME_NOT_RESTORED` قبل أي استدعاء لبوابة INTENT أو المفتاح | `node/signer-startup-evidence-gate.js`، `node/signer-evidence-file-store.js`، `tests/witness-v2-signer-runtime.test.js` |
| منع إعادة استخدام التوقيع (nonce/replay) عند نفس الارتفاع والجولة (البند 3) | منفَّذ: مخزن ملفات دائم `node/witness-v2-file-checkpoint-store.js` يحفظ نقطة الحفظ بمقارنة ومبادلة (CAS) ويحجز كل ثلاثية `chainId|validator|height|round|operationType` حجزاً حصرياً قبل INTENT أو المفتاح؛ التكرار يُرفض بـ`WITNESS_V2_REPLAY_DETECTED` (وفي الخدمة `SIGNER_WITNESS_V2_REPLAY_REJECTED`)، والسجل يصمد بعد إعادة التشغيل، والملف التالف يبقي التشغيل مغلقاً | `node/witness-v2-file-checkpoint-store.js`، `tests/witness-v2-signer-runtime.test.js` |
| اختبارات إعادة التشغيل/الاستعادة (البند 4) | منفَّذ: لا توقيع قبل `restore()`؛ بعد إعادة التشغيل تُستأنف بوابة الدليل دون سجل ثانٍ، ويُرفض تكرار الطلب القديم من السجل الدائم، وتلف السجل يمنع الفتح | `tests/witness-v2-signer-runtime.test.js` |

**نتيجة الاختبارات على هذه الدفعة:** `tests/witness-v2-signer-runtime.test.js` (7 اختبارات) و`tests/production-signer-boundary.test.js` (4) ناجحة؛ الاختبارات المستهدفة المجاورة (`signer-cli` و`remote-validator-signer-service`) ناجحة. `npm test` كامل مع `NODE_OPTIONS=--dns-result-order=ipv4first`: **1383 اختباراً، 1379 ناجح، 0 فاشل، 4 متخطّى** (الخروج 0).

**ما لم يُفعل وما بقي مفتوحاً:** لا تفعيل على أي شبكة؛ المسار القديم (شاهد واحد) بقي كما هو، اختبارياً فقط ومرفوضاً في الإنتاج، ولا يمكن جمعه مع `--witness-v2-module`. لم تُغيَّر ملفات Genesis أو الإجماع/التصويت أو الاقتصاد أو V1. لا يزال النشر الإنتاجي يحتاج: أربع سلطات شاهد على مضيفات مستقلة، مرساة أحادية مقاومة للتراجع (TPM/HSM/خدمة خارجية)، idempotency وسياج (fencing) عند مزوّد المفتاح، اختبارات أعطال على backend حقيقي، ومراجعة أمنية مستقلة. المخزن الملفي المحلي ليس مرساة أحادية.

**تحديث حدود الاستيراد:** أُضيفت إلى قائمة السماح في `tests/production-signer-boundary.test.js` فقط الوحدات الأربع التي يستوردها مسار v2 (`witness-v2-signer-runtime.js`، `witness-v2-signing-pipeline.js`، `witness-v2-file-checkpoint-store.js`، `witness-safe-record.js`)، وزاد عدد الاستيراد الديناميكي في `signer-cli` إلى 3 (وحدة البوابات التي يزوّدها المشغّل). البوابة القديمة `witness-v2-signing-gate.js` ما زالت خارج الرسم الإنتاجي.
