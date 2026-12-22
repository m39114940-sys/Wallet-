# جرد الـissues المفتوحة مقابل كود `main` — 2026-12-22

**الفرع المرجعي:** بدأ الجرد على `main` عند الالتزام `9fdcbfd` («Merge pull request #432»)، ثم دُمج PR #433 في `main` (الالتزام `a98f47b`: إصلاح الجولات الخاملة، تعطيل صنبور الاختبار افتراضياً، ترخيص MIT)؛ روجعت تغييراته ولا تغيّر أي حالة من حالات هذه المسائل، والفرع مبني على `a98f47b`.
**المصدر:** GitHub Issues المفتوحة على `m39114940-sys/Wallet-` (22 مسألة) مقابل ملفات واختبارات `main` الحالية.
**الغرض:** معرفة الحالة الحقيقية لكل مسألة مفتوحة بدل الاعتماد على عنوانها أو تاريخها. هذه الوثيقة لا تغلق ولا تعدّل أي مسألة؛ القرار للمالك.
**قاعدة القراءة:** «منفَّذ بالكامل» تعني أن نطاق الكود والاختبارات المذكور في المسألة موجود في `main`. لا تعني اعتماداً أمنياً مستقلاً ولا تفعيلاً على Testnet أو Mainnet. «منفَّذ جزئياً» تعني وجود لبنات حقيقية مع بقاء جزء محدد. «غير منفَّذ» تعني أن نطاق المسألة نفسه لم يُبنَ.

## ملاحظة على العدد

قائمة المسائل المفتوحة تضم 22 مسألة، منها 21 وردت في الطلب. المسألة الإضافية هي **#396** (مدفوعات المعدّنين بعد قرارات الاقتصاد)، وأُدرجت في الجرد.

## جدول الملخّص

| # | العنوان | الحالة | الجهد المتبقي |
|---|---|---|---|
| 63 | جذر الحالة الكامل (`stateRootV2`) | منفَّذ بالكامل | صغير |
| 124 | موقّع مدقق بعيد للإنتاج + تدقيق مستقل | منفَّذ جزئياً | كبير |
| 190 | ربط شاهد الأغلبية بسجل الموقّع وبدء التشغيل المغلق | منفَّذ جزئياً | كبير |
| 206 | إدخال Witness CAS في كل انتقالات سجل الموقّع | منفَّذ جزئياً | كبير |
| 207 | حماية `main` بمراجعات إلزامية وفحوص CI | منفَّذ بالكامل | صغير |
| 209 | تثبيت أول تسجيل للموقّع خارج نطاق تراجع السجل | منفَّذ جزئياً | متوسط |
| 211 | إبقاء توقيع المدقق مغلقاً حتى تركيب Witness | منفَّذ جزئياً | كبير |
| 216 | نقل ملكية الموقّع واستعادته مع سياج (fencing) | منفَّذ جزئياً | كبير |
| 236 | آلة حالة PostgreSQL محلية للشاهد (بدون أغلبية) | منفَّذ بالكامل | متوسط (تشغيلي) |
| 239 | إلزام Witness v2 رباعي السلطات في مسار الموقّع | منفَّذ جزئياً | كبير |
| 281 | توزيع مهام المعدّن الخارجي وقبول التقديم الدائم | منفَّذ جزئياً | متوسط |
| 310 | ربط PoW بترويسة الكتلة الكاملة | منفَّذ جزئياً | متوسط |
| 349 | خطة الدمج وموجات إغلاق PRs والفروع | غير منفَّذ | متوسط |
| 372 | تحصين ملفات الشاهد ضد symlink والتراجع المحلي | منفَّذ بالكامل | صغير |
| 373 | اختبار توافق Android 9 على جهاز حقيقي | غير منفَّذ | صغير (يتطلب جهازاً) |
| 374 | حفظ nonce leases وقبول التقديم عبر إعادة تشغيل المُقترح | منفَّذ جزئياً | متوسط |
| 377 | تعدين P2P لامركزي على الهاتف وتحقق متعدد الأقران | غير منفَّذ | كبير |
| 380 | قبول موحّد للأجهزة ونقل PQC هجين ومستويات ثقة وتعدين | منفَّذ جزئياً | كبير |
| 381 | مشاركة الحواسيب/الخوادم بثقة صفر واحتواء الاختراق وهجرة PQC | منفَّذ جزئياً | كبير |
| 383 | تحصين العقدة متعدد المنصات وتحديث آمن وحدود موارد | منفَّذ جزئياً | كبير |
| 384 | تحصين محفظة SNN وموصّلات محافظ خارجية آمنة | منفَّذ جزئياً | متوسط |
| 396 | مدفوعات معدّنين حتمية بإصدار واحتياطيات مستقلة | غير منفَّذ | كبير |

**العدد:** 4 منفَّذة بالكامل، 14 منفَّذة جزئياً، 4 غير منفَّذة.

---

## التفصيل

### #63 — تصميم واختبار التزام كامل لحالة الإجماع (`stateRootV2`)
- **الحالة:** منفَّذ بالكامل.
- **الدليل:** `chain/stateroot-v2.js`، `chain/core.js` (اختيار `stateRootVersion: 2` في Genesis)، `docs/state-root-v2-proposal.md`، `tests/stateroot-v2.test.js`، `tests/stateroot-v2-chain.test.js`، `tests/stateroot-v2-fuzz.test.js`، `tests/stateroot-v2-peer-sync.test.js`، `tests/stateroot-v1-compat.test.js`، `tests/stateroot-chain.test.js`، `tests/stateroot-determinism.test.js`، `tests/stateroot-node.test.js`.
- **ملاحظة:** المواصفة العربية `docs/state-root-v2-spec-ar.md` واختبار التغطية `tests/stateroot-v2-issue63.test.js` والسلسلة الذهبية `tests/fixtures/stateroot-v1-golden-chain.json` موجودة في PR #434 المفتوح وغير مدموجة في `main` بعد.
- **الناقص:** لا كود. V1 بقي الافتراضي وV2 غير مفعّل على أي شبكة. يبقى قرار تفعيل من المالك ومراجعة بروتوكول/أمان مستقلة. جذر EVM ليس MPT ولا يغطي كود العقود أو تخزينها (موثّق في الوثيقة الإنجليزية).
- **الجهد:** صغير (قرار ومراجعة، لا تنفيذ).

### #124 — موقّع مدقق بعيد للإنتاج مع تدقيق مستقل
- **الحالة:** منفَّذ جزئياً.
- **الدليل:** `node/validator-signer-protocol.js`، `node/remote-validator-signer-service.js`، `node/remote-validator-signer-https.js`، `node/remote-validator-signer-client.js`، `node/validator-signer-journal.js`، `node/signer-cli.js`، `tests/remote-validator-signer-service.test.js`، `tests/remote-validator-signer-https.test.js`، `tests/remote-signer-consensus-v2.integration.test.js`، `tests/signer-cli.test.js`، `tests/signer-cli-integration.test.js`، `docs/security/remote-validator-signer-implementation-plan.md`.
- **الناقص:** حماية المفاتيح بـ HSM/PKCS#11 أو مخزن نظام التشغيل (المفتاح الحالي ملف مشفّر أو مزوّد يحقن بالوحدة)؛ تشغيل الإنتاج مغلق عمداً: `node/signer-cli.js` يرفض مسار الشاهد القديم إلا بعلم صريح و`NODE_ENV=test` ويرفض الإنتاج؛ اختبارات أعطال وعمليات على أجهزة متعددة؛ إجراءات التزويد وتدوير المفاتيح والإبطال والنسخ الاحتياطي المشفّر والاستعادة؛ مراجعة مستقلة. يتطلب قرار مالك وبينة تحتية وجهازاً حقيقياً ومراجعة خارجية.
- **الجهد:** كبير.

### #190 — ربط شاهد الأغلبية بسجل الموقّع وبداية تشغيل مغلقة
- **الحالة:** منفَّذ جزئياً.
- **الدليل:** `node/signer-startup-reconciliation.js`، `node/signer-startup-evidence-gate.js`، `node/signer-witness-service.js`، `node/validator-signer-journal.js` (`attachWitness`)، `node/witness-v2-intent-authorization.js`، `node/witness-v2-result-authorization.js`، `node/witness-v2-key-invocation.js`، `node/witness-independent-quorum-coordinator.js`، `tests/signer-startup-reconciliation.test.js`، `tests/validator-signer-witness.test.js`، `tests/witness-v2-intent-authorization.test.js`، `tests/witness-v2-result-authorization.test.js`، `tests/witness-v2-key-invocation.test.js`، `tests/witness-v2-signing-pipeline.test.js`، `docs/security/witness-v2-signer-integration-contract.md`.
- **الناقص:** تركيب مسار Witness v2 (3 من 4) داخل `node/signer-cli.js` و`RemoteValidatorSignerService.sign()`؛ مصالحة بدء تشغيل تتحقق من إثبات إغلاق الأغلبية، لا من سجل شاهد واحد فقط؛ نشر backend دائم وسلطات منفصلة؛ مراجعة مستقلة. يتطلب بنية تحتية ومراجعة خارجية.
- **الجهد:** كبير.

### #206 — إدخال Witness CAS الخارجي في كل انتقالات سجل الموقّع
- **الحالة:** منفَّذ جزئياً.
- **الدليل:** `node/validator-signer-journal.js` (يستدعي `witness.advance` قبل استخدام المفتاح و`witness.updateDigest` بعد حفظ التوقيع عند تكوين `witness`)، `node/signer-anti-rollback-witness.js`، `node/witness-v2-key-invocation.js`، `tests/validator-signer-witness.test.js`، `tests/witness-v2-key-invocation.test.js`، `docs/security/signer-anti-rollback-witness-contract.md`.
- **الناقص:** هذا هو مسار witness الواحد القديم (v1)، ومتاح فقط عبر علم توافق صريح و`NODE_ENV=test`. لا CAS رباعي السلطات (v2) داخل كل انتقال في السجل؛ لا مسار إنتاجي؛ لا backend مستقل منشور؛ لا اختبارات حقن أعطال على كل حدود الحفظ مع backend حقيقي؛ لا تدقيق مستقل.
- **الجهد:** كبير.

### #207 — حماية `main` بمراجعات مطلوبة وبوابات CI على الرأس الدقيق
- **الحالة:** منفَّذ بالكامل.
- **الدليل:** واجهة GitHub تُعيد `protected: true` للفرع `main`؛ `docs/AUDIT-2026-12-17-gap-matrix.md` القسم 11 يذكر أن الحماية مفعّلة وتشترط طلب دمج ومراجعة وفحوصاً خمسة وأن أول التزام مباشر رُفض بسببها؛ `.github/CODEOWNERS`؛ ملفات العمل `.github/workflows/test.yml` و`codeql.yml` و`semgrep.yml` و`osv-scanner.yml`.
- **الناقص:** توثيق إجراء التجاوز الطارئ وتدقيقه (بند في المسألة)؛ التحقق الدوري من إعدادات الحماية. إجراء حوكمة فقط، لا كود منتج.
- **الجهد:** صغير.

### #209 — تثبيت أول تسجيل للموقّع خارج نطاق تراجع السجل
- **الحالة:** منفَّذ جزئياً.
- **الدليل:** `node/validator-signer-journal.js` (`onMissingJournal: "halt" | "create"`)، `node/signer-cli.js` (يرفض غياب السجل، ويشترط `--initialize-signer-journal` للتسجيل الأول وبعد شاهد عند generation 0)، `node/signer-witness-service.js`، `tests/validator-signer-journal-missing.test.js`، `tests/signer-cli.test.js`، `docs/security/signer-first-enrollment-recovery-reference.md` (القسم «Implemented fail-closed default (issue #209, partial)»).
- **الناقص:** شاهد مُدار بشكل مستقل فعلاً؛ حفل تسجيل أولي موثّق بسيطرة مزدوجة (dual control) للمشغّل؛ استعادة عند فقد التخزين المحلي دون كسر تاريخ منع الازدواج؛ مصفوفة اختبارات الغموض/عدم توفر الشاهد على backend حقيقي. يتطلب بنية تحتية وقرار مالك ومراجعة مستقلة.
- **الجهد:** متوسط.

### #211 — إبقاء توقيع المدقق مغلقاً حتى تركيب Witness على حدود الموقّع الإنتاجي
- **الحالة:** منفَّذ جزئياً.
- **الدليل:** `node/signer-cli.js` يرفض الإقلاع برمز `SIGNER_WITNESS_V2_RUNTIME_REQUIRED` إلا بعلم توافق صريح `--allow-legacy-witness-v1`، ويرفض الإنتاج بـ`LEGACY_WITNESS_V1_FORBIDDEN_IN_PRODUCTION`، ويقبل المسار القديم فقط مع `NODE_ENV=test`؛ `tests/production-signer-boundary.test.js`؛ `tests/signer-cli.test.js`؛ `node/witness-v2-signing-pipeline.js`؛ `node/witness-v2-signing-gate.js`؛ `tests/witness-v2-signing-pipeline.test.js`.
- **الناقص:** البوابة المغلقة موجودة ومختبرة، لكن مسار التوقيع الإنتاجي المصرّح به عبر Witness v2 غير موصول؛ خط التوقيع المُركّب مكتبة فقط؛ سياج الحقوق (fencing) عند حدود المفتاح غير منفَّذ؛ لا اختبارات مضيفين مستقلين أو انقسام؛ لا مراجعة مستقلة. هذا حاجز إطلاق لـMainnet.
- **الجهد:** كبير.

### #216 — نقل ملكية موقّع المدقق واستعادته مع سياج
- **الحالة:** منفَّذ جزئياً.
- **الدليل:** `docs/security/validator-scoped-signer-fencing-design.md`، `docs/security/validator-scoped-signer-fencing-reference.md`، `witness/state_machine.go` (نموذج أولي تجريبي يدعم `CommandTransfer` و`OwnershipEpoch`)، `tests/validator-scoped-signer-fencing.test.js`، `tests/signer-witness-record-proof.test.js` (حقل `ownershipEpoch`).
- **الناقص:** لا عملية نقل ملكية (`ownershipEpoch` منفصل عن generation) في مخزن سلطة Node (`node/witness-authority-postgres-local-store.js`) ولا في خدمة الشاهد؛ لا تفويض مشغّل بسيطرة مزدوجة؛ المفتاح القديم القابل للتصدير لا يمكن سياجه عند حدود المفتاح؛ لا اختبارات عدائية متعددة المضيفين؛ لا قرار سياسة مالك ولا مراجعة مستقلة. النموذج الموجود في Go تجريبي وغير موصول بالإنتاج.
- **الجهد:** كبير.

### #236 — آلة حالة PostgreSQL محلية للشاهد (بدون أغلبية)
- **الحالة:** منفَّذ بالكامل.
- **الدليل:** `node/witness-authority-postgres-local-store.js` (`reserve`، `commitIntent`، `commitResult`، `status`)، `node/witness-authority-receipts.js`، `node/witness-authority-transition.js`، `node/witness-authority-transition-expectation.js`، `migrations/postgresql/004_witness_authority_local_signing_journal.sql` إلى `006`، `tests/witness-authority-local-schema.test.js`، `tests/witness-authority-postgres-issuer.test.js`، `tests/witness-authority-postgres-sequence.test.js`، `tests/witness-four-authority-postgres.integration.test.js`، `.github/workflows/test.yml` (أربع قواعد PostgreSQL منفصلة في الخدمات) و`.github/workflows/witness-four-authority.yml`.
- **الناقص:** لا كود. يبقى نشر أربع سلطات على مضيفات منفصلة بمفاتيح ونسخ احتياطية وصلاحيات مستقلة (عمل تشغيلي وقرار مالك).
- **الجهد:** متوسط (تشغيلي).

### #239 — إكمال إلزام Witness v2 رباعي السلطات في موقّع المدقق
- **الحالة:** منفَّذ جزئياً.
- **الدليل:** `node/witness-authority-preflight.js`، `node/witness-authority-highwater-store.js`، `node/witness-authority-state.js`، `node/witness-v2-intent-authorization.js`، `node/witness-v2-key-invocation.js`، `node/witness-v2-result-authorization.js`، `node/witness-v2-signing-pipeline.js`، `node/witness-independent-quorum-coordinator.js`، `tests/witness-authority-preflight.test.js`، `tests/witness-authority-highwater-store.test.js`، `tests/witness-independent-quorum-coordinator.test.js`، `tests/witness-v2-intent-authorization-certificate.test.js`، `tests/witness-v2-key-invocation.test.js`، `tests/witness-v2-result-authorization.test.js`، `tests/witness-v2-signing-pipeline.test.js`، `docs/security/witness-v2-signer-integration-contract.md`.
- **الناقص:** الجاد: ربط الخط في `ValidatorSignerJournal.signOne()` أو بديل يستخدمه كل مدخل توقيع؛ مرساة متسلسلة أحادية مقاومة للتراجع (TPM/HSM/خدمة خارجية) — الحالية واجهة محقونة فقط؛ إلزام preflight وINTENT/RESULT على كل توقيع إنتاجي؛ idempotency وسياج عند مزوّد المفتاح؛ اختبارات حقن أعطال لكل الانتقالات؛ نشر أربع سلطات مستقلة؛ مراجعة أمنية مستقلة.
- **الجهد:** كبير.

### #281 — توزيع مهام المعدّن الخارجي وقبول التقديم الدائم
- **الحالة:** منفَّذ جزئياً.
- **الدليل:** `node/mining-job-contract.js`، `node/mining-job-broker.js`، `node/mining-submission-store.js`، `node/mining-lease-store.js`، `node/lease-miner-node.js`، `node/mining-work-attachment.js`، `node/external-miner-https-transport.js`، `node/external-mining-provider.js`، `node/external-miner-client.js`، `docs/mining/external-provider.md`، `docs/mining/mining-job-broker.md`، `tests/mining-job-contract.test.js`، `tests/mining-job-broker.test.js`، `tests/mining-submission-store.test.js`، `tests/mining-submission-store-compaction.test.js`، `tests/mining-work-attachment.test.js`، `tests/external-miner-https-transport.test.js`، `tests/external-mining-provider.test.js`، `tests/mining-lease-store.test.js`، `tests/mining-lease-wiring.test.js`، `tests/mining-cross-replica-two-process.test.js`.
- **الناقص:** النقل الحالي مجهول الهوية ويعتمد حدوداً لكل عنوان IP، لا هوية معدّن موثّقة ولا حصص لكل عميل؛ القبول الدائم محلي لعقدة/مُقترح واحد ولا يوجد اتفاق عالمي بين النسخ لمنع القبول المزدوج؛ الوسيط `node/mining-job-broker.js` غير موصول بواجهة HTTP للعقدة ولا بدورة الإغلاق؛ لا قياسات أداء/حمل بإعدادات إنتاجية؛ مراجعة أمنية مستقلة. يتطلب قرار مالك حول الهوية/الحصص ومراجعة.
- **الجهد:** متوسط.

### #310 — ربط PoW بترويسة الكتلة الكاملة
- **الحالة:** منفَّذ جزئياً.
- **الدليل:** `chain/pow-commitment-v2.js`، `chain/pow-header-v2.js`، `tests/pow-commitment-v2.test.js`، `tests/pow-header-v2.test.js`، `docs/security/pow-header-commitment-v2.md` (الحالة: منفَّذ خلف بوابة تفعيل، غير موصول بتحقق الكتل).
- **الناقص:** التفعيل: `POW_V2_ACTIVATION = "inactive"`؛ لا تفعيل عبر إصدار بروتوكول/Genesis ولا خطة ترحيل مصادق عليها؛ لا ربط لـ`buildBlock` والتحقق وعقد مهمة التعدين والمزوّد الخارجي بالالتزام الجديد في تغيير واحد؛ لا اختبارات fork/reorg/replay على شبكة متعددة العقد بإصدارين؛ لا قياس كلفة. يتطلب قرار مالك ومراجعة مستقلة.
- **الجهد:** متوسط.

### #349 — خطة دمج: موجات الدمج وترتيب إغلاق PRs وإنهاء الفروع
- **الحالة:** غير منفَّذ.
- **الدليل:** لا توجد خطة الدمج ضمن `docs/` الحالية (بحث في `docs/` لم يجد الملف أو الموجات). الواقع الحالي: 107 طلبات دمج مفتوحة و22 مسألة مفتوحة، بينما الخطة مبنية على 68 PR و80 مسألة. بعض الموجات نُفّذت فعلاً (مثل #430/#432 و#426 وغيرها)، لكن الخطة نفسها ليست ملفاً في المستودع.
- **الناقص:** إعادة توليد الخطة على الأعداد والـPRs الحالية، ومراجعة الفروقات فعلاً، وتشغيل الدمج بواسطة المالك؛ إغلاق PRs/الفروع القديمة؛ لا يمكن أن ينفّذها وكيل دون قرار المالك.
- **الجهد:** متوسط (تنسيق ومراجعة، ليس كود منتج).

### #372 — تحصين حالة نظام ملفات الشاهد ضد symlink والتراجع المحلي
- **الحالة:** منفَّذ بالكامل.
- **الدليل:** `node/witness-file-backend.js`، `node/witness-safe-record.js`، `node/witness-server.js`، `tests/witness-file-backend.test.js` (رفض دليل حالة symlink، رفض سجل symlink، رفض hard link، رفض صلاحيات group/other، رفض مالك مختلف عند توفر chown، رفض استبدال مسار الدليل، قفل حصري)، `docs/security/witness-server-runtime.md`.
- **الناقص:** لا كود. البند 6 (إجراء تراجع/استعادة صريح) موثّق كحدود: الملفات المحلية ليست مرساة أحادية وتحتاج أغلبية شاهد مستقلة؛ النشر الإنتاجي يحتاج مراجعة مستقلة.
- **الجهد:** صغير.

### #373 — اختبار توافق Android 9 على جهاز منخفض المواصفات
- **الحالة:** غير منفَّذ.
- **الدليل:** `docs/mining/external-provider.md` يصرّح: «Android-specific battery, thermal, and device compatibility testing has not yet been performed». لا تقرير جهاز في `tests/` ولا `docs/`.
- **الناقص:** اختبار فعلي على CAMELEON C5 Plus (Android 9، 2GB RAM): إصدار المتصفح، سياق HTTPS وWeb Crypto وBigInt وWorker وIndexedDB، بدء/إيقاف/خلفية/استئناف/إعادة تحميل، الذاكرة والحصص والاستعادة، البطارية وحرارتها، معدل التجزئة والحرارة واستهلاك البطارية، ورسالة «متصفح غير مدعوم». يتطلب جهازاً حقيقياً.
- **الجهد:** صغير (يتطلب جهازاً واختباراً يدوياً).

### #374 — حفظ nonce leases وقبول التقديم عبر إعادة تشغيل المُقترح
- **الحالة:** منفَّذ جزئياً.
- **الدليل:** `node/mining-lease-store.js`، `node/lease-miner-node.js`، `node/mining-submission-store.js`، `docs/security/mining-lease-store-v1.md`، `tests/mining-lease-store.test.js`، `tests/mining-lease-wiring.test.js`، `tests/mining-cross-replica-two-process.test.js`، وآخر دمج #432 لربط المخزن اختيارياً بمسار المعدّن الخارجي.
- **المنفَّذ:** تخصيص nonce غير متداخل ذرياً لكل مهمة/عصر مُقترح، idempotency للإيجار والتقديم برد نهائي ثابت بعد إعادة التشغيل، رفض التعارض، fsync وسلسلة تجزئة، قفل حصري يرفض كاتباً ثانياً على المسار نفسه، استعادة الجداول والمؤشرات بعد إعادة التشغيل، رفض الإيجارات المنتهية.
- **الناقص:** لا يمنع تراجع نسخة احتياطية قديمة (لا مرساة خارجية)؛ لا مخصّص مشترك خطّي أو تقسيم فضاء nonce بين مقترحين مستقلين على مسارات منفصلة؛ لا تنظيف/تقليم تلقائي للانتهاء والاحتفاظ (يفشل مغلقاً عند الامتلاء)؛ القبول عالمي فقط ضمن كاتب واحد. يتطلب تصميم بروتوكول متعدد المقترحين وقرار مالك.
- **الجهد:** متوسط.

### #377 — تعدين P2P لامركزي على الهاتف وتحقق متعدد الأقران
- **الحالة:** غير منفَّذ.
- **الدليل:** `docs/mining/mining-job-broker.md` (وسيط لكل قرين ومهام محدودة، غير موصول بواجهة العقدة)، `docs/mining/external-provider.md` (مستمع HTTPS لمُقترح واحد، غير موزّع)، لا توجد رسائل `WORK_ANNOUNCE`/`WORK_REQUEST`/`WORK_RESPONSE`/`WORK_SOLUTION`/`WORK_STATUS`/`WORK_REJECT` ولا معالجات gossip لها في `node/`. المسودات المعمارية (#376/#371/#370) مفتوحة وغير مدموجة.
- **الناقص:** مخططات رسائل P2P بإصدار ومفاتيح ربط؛ أهلية المرشح؛ gossip موثّق؛ عميل هاتف متعدد الأقران؛ نشر الحلول متعدد الأقران مع تحقق مستقل؛ منع التكرار والتكرار الضار وحصص لكل هوية/جلسة وعدالة NAT مشترك؛ اختبارات متعددة العقد وفشل الأقران؛ اختبار جهاز Android؛ قرار مالك وقرارات سياسة ومراجعة بروتوكول مستقلة.
- **الجهد:** كبير.

### #380 — قبول موحّد للأجهزة ونقل PQC هجين ومستويات ثقة وتعدين حواسيب/هواتف
- **الحالة:** منفَّذ جزئياً.
- **الدليل:** لبنات موجودة: `node/p2p-admission-gate.js`، `node/p2p-admission-hashcash.js`، `node/durable-admission-replay-ledger.js`، `node/peerbook.js` (حصص لكل مصدر، #428)، `chain/pqc/`، `node/hybrid-signature-envelope.js`، `node/hybrid-signature-verifier.js`، `node/hybrid-validator-envelope.js`، `node/mining-lease-store.js`، `docs/security/durable-admission-replay-ledger-v1.md`، `docs/security/p2p-admission-hashcash-v1.md`، `tests/p2p-admission-gate.test.js`، `tests/p2p-admission-hashcash.test.js`، `tests/durable-admission-replay-ledger.test.js`، `tests/hybrid-signature-envelope.test.js`، `tests/hybrid-signature-verifier.test.js`، `tests/hybrid-validator-envelope.test.js`.
- **الناقص:** جرد مسارات التشفير وتصنيفها؛ بناء ML-KEM-768 هجين مُنتقى ومراجَع مع تفاوض إمكانات ورفض تخفيض؛ هوية عقدة بإصدار تربط Ed25519 وML-DSA-65 بإثبات حيازة مزدوج؛ تدوير وإبطال واستعادة؛ فئات أجهزة وأدوار وصلاحيات رسائل صارمة؛ احتواء اختراق (فصل مفاتيح المعدّن/المحفظة/المدقق/الشاهد، IPC محلي مقيّد، حجر وإعادة قبول)؛ نقل تعدين متعدد الأقران؛ قيود طاقة/حرارة للهاتف؛ تحقق على أجهزة حقيقية؛ مراجعة تشفيرية مستقلة. وثيقة PR #379 غير مدموجة.
- **الجهد:** كبير.

### #381 — مشاركة الحواسيب/الخوادم بثقة صفر واحتواء الاختراق وهجرة PQC
- **الحالة:** منفَّذ جزئياً.
- **الدليل:** لبنات موجودة: `node/tls.js` (TLS 1.3 + mTLS)، `node/handshake.js`، `node/identity.js`، `node/p2p-admission-gate.js`، `node/p2p-admission-hashcash.js`، `node/durable-admission-replay-ledger.js`، `chain/pqc/`، `node/hybrid-validator-envelope.js`، `node/peerbook.js`، `node/external-miner-https-transport.js`، `tests/p2p-admission-gate.test.js`، `tests/p2p-admission-hashcash.test.js`، `tests/durable-admission-replay-ledger.test.js`، `tests/security.test.js`، `tests/separation.test.js`.
- **الناقص:** وثيقة `docs/security/zero-trust-computer-p2p-pqc-v1.md` (PR #382) غير موجودة في `docs/`؛ لا معالجات gossip مصادق عليها ولا مخططات/معالجات رسائل تعدين حقيقية؛ لا إبطال/تدوير لهوية العقدة بتفويض مشغّل؛ لا إثبات أن المعدّن/المرحّل لا يصل لمفاتيح المدقق/الشاهد؛ لا شبكة تعدين P2P؛ تقييم ML-KEM هجين TLS غير منفَّذ؛ لا اختبارات طوبولوجيا متعددة المشغّلين والشبكات؛ لا قياس أداء على أجهزة منخفضة الذاكرة؛ مراجعة مستقلة.
- **الجهد:** كبير.

### #383 — تحصين العقدة متعدد المنصات وتحديث آمن وحدود موارد
- **الحالة:** منفَّذ جزئياً.
- **الدليل:** حدود موارد منفَّذة: `chain/blocklimits.js`، ميزانية بايتات mempool في `node/node.js` وموثقة في `docs/scaling/mempool-resource-budgets-v1.md`، `node/bounded-file.js`، `node/p2p-admission-gate.js` و`node/p2p-admission-hashcash.js` و`node/durable-admission-replay-ledger.js`، حصص peerbook لكل مصدر (`node/peerbook.js`)، `node/mining-lease-store.js`؛ اختباراتها (`tests/mempool.test.js`، `tests/bounded-file.test.js`، `tests/p2p-admission-gate.test.js`، `tests/p2p-admission-hashcash.test.js`، `tests/durable-admission-replay-ledger.test.js`، `tests/peerbook.test.js`).
- **الناقص:** تحديث آمن بنمط TUF (لا وحدة ولا إعداد)؛ مصفوفة CI لأنظمة Linux/Windows/macOS — كل ملفات العمل الحالية `runs-on: ubuntu-latest`؛ مستويات دعم ومنتجات ومحاكاة/تحقق على أجهزة Android/iOS حقيقية؛ إثبات فصل صلاحيات عامل التعدين عن مفاتيح المحفظة/المدقق؛ تدوير/إبطال هوية العقدة؛ قياس ML-KEM/ML-DSA على الأجهزة والهواتف؛ مراجعة مستقلة.
- **الجهد:** كبير.

### #384 — تحصين محفظة SNN وموصّلات محافظ خارجية آمنة
- **الحالة:** منفَّذ جزئياً.
- **الدليل:** `js/keystore.js` (PBKDF2-SHA256 افتراضي 600,000 دورة وحدود دنيا/عليا، AES-256-GCM، حدود حجم وترويسة صارمة، تصفير مؤقت للمفاتيح)، `js/signing.js`، `js/txsummary.js` (ملخص توقيع مقروء وربط chainId)، `js/app.js` (شاشة تأكيد قبل التوقيع)، `js/node-client.js`، `node/wallet-api.js` (ربط بالـorigin نفسه)، `tests/keystore.test.js`، `tests/txsummary.test.js`، `tests/wallet-api.test.js`، `tests/wallet-network-integration.test.js`، `tests/wallet-compat.test.js`، `docs/wallet-compatibility.md`، `docs/security/wallet-temporary-key-bytes.md`.
- **الناقص:** سياسة قفل عدم النشاط/قفل الجلسة الصريح (غير موجود: لا `inactivity`/auto-lock في الكود)؛ تحذيرات النسخ الاحتياطي والتصدير وإجراء الاستعادة؛ تحقق الحافظة ومكافحة التصيّد؛ موصّلات محافظ خارجية (استيراد watch-only، WalletConnect/EIP-1193) بموافقة origin وإلغاء؛ تخزين مفاتيح مدعوم بالعتاد؛ اختبارات تلاعب origin وحمولات خبيثة؛ اختبار متصفحات سطح المكتب وAndroid على أجهزة حقيقية؛ تدقيق أمني مستقل للمحفظة. قسم منفصل: EIP-1559 والعقود قرار منتج.
- **الجهد:** متوسط.

### #396 — مدفوعات معدّنين حتمية بإصدار واحتياطيات مستقلة بعد قرارات الاقتصاد
- **الحالة:** غير منفَّذ.
- **الدليل:** `econ/rules.js` و`econ/treasury.js` موجودان لقواعد وخزينة قائمتين، ولا يوجد فيهما دفع لمعدّن ولا احتياطي تعدين مستقل (بحث `miner` في `econ/` فارغ)؛ المسودة المرجعية PR #394 مفتوحة وغير مدموجة؛ `node/mining-job-contract.js` يقبل jobId وnonce فقط ولا يحمل عنوان دفع.
- **الناقص:** خمسة قرارات مالك محجوبة (تقسيم الإصدار بين التعدين والمدققين، تقسيم حصة الرسوم 85%، كتالوج مهام المدققين والأوزان والحدود، محاسبة مجمع المعدّنين ودفعاته، قواعد الترجيح/الانتهاء)؛ مخطط اقتصادي/عمل بإصدار جديد لـGenesis جديد فقط؛ التزام عمل موقّع كانوني يربط chain ID وGenesis وjob وheight والأب والتعهدات والمعدّن وعنوان الدفع؛ دفاتر احتياطي حتمية ودفع بعد شهادة الإجماع؛ تقريب وعدم وجود مستفيد؛ اختبارات عدائية؛ CI ومراجعة اقتصادية/أمنية مستقلة.
- **الجهد:** كبير.

---

## الخطوة التالية المقترحة (مرتّبة بالأولوية)

1. **P0 — إكمال Witness v2 في مسار التوقيع ثم مراجعته مستقلاً** (المسائل #239، #216، #206، #190، #211، #209، #124): توحيد مخزن نقاط الحفظ الدائم، ربط `node/witness-v2-signing-pipeline.js` بـ`ValidatorSignerJournal.signOne()` و`node/signer-cli.js` مع إبقاء الإنتاج مغلقاً، نشر مرساة أحادية (TPM/HSM/خدمة خارجية) وأربع سلطات على مضيفات منفصلة، ثم مراجعة أمنية مستقلة. هذا أكبر حاجز لـMainnet ولا يُغلق بوكيل وحده.
2. **P0/P1 — قرار مالك ثم تنفيذ بروتوكول تعدين P2P موثّق** (المسائل #377، #281، #380، #374): تحديد هوية المعدّن والحصص، رسائل WORK_* وإصداراتها، نشر الحلول متعدد الأقران، ومخصّص nonce مشترك أو فضاء nonce مقسّم. اللبنات الحالية (عقد المهمة، الوسيط، مخزن الإيجار، النقل HTTPS) جاهزة للتوسيع.
3. **P1 — تحصين العقدة وتحديثها الآمن** (المسألة #383 مع ما بقي من #381): تحديث TUF، مصفوفة CI لأنظمة سطح المكتب، فصل صلاحيات المعدّن/المدقق، وقياس ML-KEM/ML-DSA على الأجهزة. بعدها تحصين جلسة المحفظة وموصّلاتها الخارجية (#384).
4. **P2 — مهام صغيرة يمكن إنجازها بلا قرارات كبيرة:** اختبار جهاز Android 9 (#373) عند توفر الجهاز؛ تحديث خطة الدمج (#349) على الأعداد الحالية؛ قرار تفعيل `stateRootV2` وPoW v2 (#63، #310) بعد المراجعة؛ نشر أربع سلطات PostgreSQL على مضيفات منفصلة (#236). مدفوعات المعدّنين (#396) تنتظر قرارات المالك أولاً.

---

**حدود هذه الوثيقة:** الجرد يعتمد على قراءة ملفات واختبارات `main` وتاريخ الدمج، لا على تشغيل الاختبارات في هذه المهمة. لم تُعدّل أي مسألة GitHub ولم تُغلق. لا كود منتج ولا اختبارات تغيّرت في هذه المهمة.
