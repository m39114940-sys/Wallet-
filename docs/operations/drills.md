# تدريبات التشغيل (Operational drills)

## الغرض

أمر واحد يشغّل الفحوصات التشغيلية المتاحة اليوم ويكتب evidence. يستعمله المشغّل
قبل كل إصدار، ونتيجته مكتوبة لا محفوظة في الرأس.

```
npm run drills
# أو
node scripts/drills.mjs --evidence ./evidence
```

`--skip-testnet` يشغّل الفحوصات السريعة فقط (backup، metrics، HSM).

## ما يفحصه

| التدريب | ما يثبته |
| --- | --- |
| `testnet-restart` | مدقق يُعاد تشغيله ويعود إلى التوافق |
| `testnet-partition` | شبكة منقسمة تعود وتتوافق |
| `backup-restore` | نسخة تتحقق، تُستعاد بايت ببايت، ونسخة معدّلة تُرفض |
| `metrics-auth` | السكراب يُرفض بلا token ويُقبل معه |
| `hsm-fail-closed` | التوقيع الإنتاجي يرفض مفتاحاً برمجياً وHSM مريضاً |

كل تدريب مستقل. فشل واحد لا يوقف الباقي. الأمر يخرج بالكود 1 إذا فشل أي تدريب،
ويسمّي الفاشل.

## المخرجات

- `evidence/drills-<UTC>.json`: كل نتيجة مع تفصيلها.
- `evidence/drills-<UTC>.md`: ملخص للقراءة.

## ما لا يغطيه

- HSM حقيقي (hardware): الفحص يستعمل fake provider.
- Mainnet: لا يلمسه.
- مراجعة بشرية لكل runbook: تبقى على المشغّل.
- Windows وsoak طويل.
