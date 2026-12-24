# scripts/deploy

## prepare-node.sh

يحضّر عقدة من الصفر: يتحقق من Node، يثبت الحزم، ينشئ مفاتيح (عبر node/ tools)، يكتب إعدادات نموذجية، و unit لـ systemd. يدعم TLS. `--help`.

## local-cluster.sh

يشغّل 4 عقد محلياً (dry-run) ويتحقق من التوافق. `--help`.

## TLS

ضع cert/key في `/opt/snn/tls/` وفعّل `tls.enabled` في config.
