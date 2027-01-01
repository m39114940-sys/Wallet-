# النسخ الاحتياطي والاحتفاظ (Backup & retention)

## ما يُنسخ

ملفات حالة العقدة التي لا يمكن إعادة بنائها:

- `chain.json` (أو ملف الحالة في `--data`).
- `validator-signer-journal.json` عند تشغيل موقّع.
- أي ملف evidence أو checkpoint يحتاجه التشغيل.

لا تُنسخ مفاتيح HSM ولا ملفات PIN. المفتاح يبقى داخل الجهاز.

## إنشاء نسخة

```
node scripts/backup-node.mjs create --backup-dir /var/lib/snn/backups \
  --file /var/lib/snn/data/chain.json \
  --file /var/lib/snn/data/validator-signer-journal.json \
  --label nightly --keep 5 --max-age-days 7
```

كل نسخة مجلد `backup-<UTC timestamp>` فيه `manifest.json` ونسخة من كل ملف مع
SHA-256 وحجمه. النسخة تُكتب في مجلد مؤقت ثم تُعاد تسميتها، فأي انقطاع يترك
مجلداً مؤقتاً لا يُحسب نسخة.

## القيم الافتراضية

- `keep` = 5 نسخ.
- `max-age-days` = 7 أيام.
- النسخة الأحدث تبقى دائماً حتى لو تجاوزت العمر.

هذه قيم يمكن للمشغّل تغييرها. ليست ثوابت بروتوكول.

## التحقق والاستعادة

```
node scripts/backup-node.mjs list   --backup-dir /var/lib/snn/backups
node scripts/backup-node.mjs verify --backup-dir /var/lib/snn/backups --id backup-<timestamp>
node scripts/backup-node.mjs restore --backup-dir /var/lib/snn/backups --id backup-<timestamp> --target /var/lib/snn/restore
```

`restore` يتحقق من كل SHA-256 أولاً. إذا تغيّر بايت واحد يفشل بـ`BACKUP_CORRUPT`
ولا يكتب شيئاً. إذا وُجد ملف في الهدف يفشل بـ`BACKUP_RESTORE_CONFLICT` إلا مع
`--overwrite`.

## بعد الاستعادة

1. أوقف العقدة.
2. استعد إلى مجلد منفصل، لا فوق البيانات الحية.
3. راجع `validator-signer-journal.json` مقابل الشاهد (anti-rollback witness).
4. شغّل العقدة وراقب `snn_block_height` و`last_block_age_seconds`.

## أخطاء معروفة

- `BACKUP_SOURCE_MISSING`: ملف مصدر غير موجود.
- `BACKUP_MANIFEST_INVALID`: manifest تالف أو غير مطابق للمخطط.
- `BACKUP_CORRUPT`: بصمة ملف لا تطابق الـmanifest.
- `BACKUP_RESTORE_CONFLICT`: ملف موجود في الهدف بلا `--overwrite`.
- `BACKUP_NOT_FOUND`: المعرف غير موجود.

## ما لا يغطيه هذا

- النسخ إلى جهاز آخر أو إلى تخزين بعيد: خطوة يدوية عند المشغّل.
- نسخ أثناء الكتابة النشطة: شغّل النسخ على وقفة قصيرة أو بعد `SIGTERM`.
- تشفير النسخ على القرص: يعتمد على نظام الملفات.
