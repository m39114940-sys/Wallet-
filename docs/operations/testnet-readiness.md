# دليل إطلاق (Dry-run) — Testnet Readiness

قائمة تحقق قابلة للتنفيذ على شبكة اختبار محلية. لا إطلاق Mainnet.

## checklist

- [ ] 4 authorities مستقلة (validateRoster).
- [ ] Genesis template valid (genesis-roster).
- [ ] local cluster: 4 nodes (scripts/deploy/local-cluster.sh).
- [ ] healthz ok على كل عقدة.
- [ ] metrics scrape works.
- [ ] backup/restore drill.
- [ ] partition heal test.
- [ ] signed update trust.
- [ ] security review independent.

## dry-run

`bash scripts/deploy/local-cluster.sh` يشغّل 4 عقد ويتحقق من التوافق.
