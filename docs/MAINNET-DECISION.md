# وثيقة قرار Mainnet (مسودة للمالك)

## الحالة الحالية

Mainnet غير مفعّل وغير مصرّح به. هذه الوثيقة تجمع ما يلزم قبل أي قرار، ولا
تمنح أي إذن. القرار قرار محمد وحده، ولا يُنفَّذ قبل تدقيق خارجي مستقل.

## شروط لا تُتجاوز

1. تدقيق خارجي مستقل مكتمل، ونتائجه الحرجة مغلقة.
2. لا تغيير في Genesis ولا في اقتصاد mainnet (100 SNN/بلوك، halving كل 300,000،
   ميزانية 60M، سقف 100M، split 90/5/5) بلا موافقة صريحة منفصلة.
3. HSM حقيقي في مسار الإنتاج: `node/signer-cli.js --production` مع PKCS#11،
   واختبار فشل التوقيع يوقف العقدة فعلاً.
4. شبكة اختبار محدودة ناجحة بـevidence على أجهزة التشغيل
   (`node scripts/testnet-limited.mjs`).
5. نسخة احتياطية واستعادة متحققة على جهاز التشغيل
   (`docs/operations/backup-retention.md`).
6. مراقبة تعمل وسكراب حقيقي لـ`/metrics` مع token
   (`docs/operations/monitoring.md`).
7. قائمة `RELEASE-CHECKLIST.md` مكتملة بنسختها المرشحة.
8. محاكاة إجراء الحوادث مرة واحدة على الأقل
   (`docs/operations/incident-response.md`).

## قرارات معلّقة عند المالك

كل بند هنا له قيمة افتراضية مختارة ومطبقّة في الكود. محمد يقدر يبدّلها بقرار
مكتوب.

| البند | القيمة الحالية | ملاحظة |
| --- | --- | --- |
| سعر الحرق (burn) | 5% (`DEFAULT_BURN_RATE_BPS = 500n`) | يُملّأ من treasury وإلا يفشل الفتح بـ`REWARD_SPLIT_BURN_UNFUNDED` |
| حدود الرسوم | 1 .. 10,000,000 micro-SNN | `node/protocol-config.js` |
| قبول legacy `{message, signature}` | مقبول | مسار التوقيع الجديد `signatureVersion` |
| `/consensus` نص plain | مقبول | مع down-grade rejection على التصويتات |
| قفل عند نفس الارتفاع | `CONSENSUS_LOCK_CONFLICT` | سياسة B124 |
| hybrid افتراضي للمحافظ/الأقران الجدد | متوقف خلف flag | `defaultForNewWallets`/`defaultForNewPeers` |
| احتفاظ النسخ الاحتياطية | 5 نسخ / 7 أيام | قابلة للتغيير بالأعلام |
| CodeQL `js/app.js:56` | تصنيف false positive موثّق | يحتاج dismissal في GitHub |

## ما ينقص قبل طلب التدقيق الخارجي

- تشغيل `node scripts/audit-package.mjs build` على commit الإصدار (ينتج
  `evidence/audit-package.json` و`evidence/audit-handoff.md`) وإرسالهما مع رابط
  التدقيق.
- تحديث جدول القرارات أعلاه بعد ردود المالك.
- إغلاق PRs/issues القديمة أو تأجيلها كتابةً حتى لا تختلط على المدقق.

## ما لا تقوله هذه الوثيقة

لا تقول إن النظام آمن. نجاح الاختبارات لا يكفي. الحكم للمدقق المستقل، والقرار
للمالك.
