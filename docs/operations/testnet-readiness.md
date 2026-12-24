# دليل إطلاق (Dry-run) — Testnet Readiness

قائمة تحقق قابلة للتنفيذ على شبكة اختبار محلية. لا إطلاق Mainnet.

## checklist

- [x] 4 authorities مستقلة (validateRoster) — B8: ربط ببدء العقدة (BAD_ROSTER).
- [ ] Genesis template valid (genesis-roster).
- [ ] local cluster: 4 nodes (scripts/deploy/local-cluster.sh).
- [ ] healthz ok على كل عقدة.
- [ ] metrics scrape works.
- [ ] backup/restore drill.
- [ ] partition heal test.
- [x] signed update trust (UpdateService + UpdateTrust).
- [ ] HSM/PKCS#11 (طبقة provider + fail-closed; integration seam) — docs/operations/hsm-setup.md.
- [ ] security review independent.

## dry-run

`npm run dryrun:testnet` يشغّل 4 عقد in-process (منافذ عشوائية، tmp dirs، authorities من roster when configured)،
ويتحقق من: إنتاج أول كتلة، تضمين المعاملة، إعادة تشغيل عقدة، التئام انقسام، ويُنشئ
`dryrun-report.json` + `docs/operations/dryrun-evidence.md` (مع hash).

`bash scripts/deploy/local-cluster.sh` يشغّل 4 عقد ويتحقق من التوافق.
