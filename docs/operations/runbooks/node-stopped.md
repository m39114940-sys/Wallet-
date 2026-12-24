# Runbook: عقدة توقفت

## العَرَض
لا استجابة على /status، height لا يتحرك.

## الأثر
توقف إنتاج/تحقق الكتل على هذه العقدة.

## الخطوات
1. تحقق من service: `systemctl status snn-node`.
2. اعرض logs: `journalctl -u snn-node -n 200`.
3. تحقق من القرص والذاكرة.
4. أعد التشغيل: `systemctl restart snn-node`.
5. راقب /healthz.

## معيار النجاح
/healthz returns ok=true و height يتحرك خلال 60s.
