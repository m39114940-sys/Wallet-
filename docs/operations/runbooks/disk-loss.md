# Runbook: فقدان قرص

## العَرَض
أخطاء I/O، chain DB تالف.

## الأثر
فقدان حالة العقدة.

## الخطوات
1. أوقف العقدة.
2. استعد من snapshot/backup.
3. تحقق من checksums.
4. أعد التشغيل وتحقق من /status.

## معيار النجاح
height يستأنف من backup، /healthz ok.
