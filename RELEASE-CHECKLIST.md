# Release Checklist (1.0.7)

Owner rules that never change: no Genesis change, no mainnet economy change, no
Mainnet activation, no new cryptography without approval.

- [x] `git fetch origin && git status` clean on the release branch.
- [ ] `npm test` passes (0 failures) on CI for the release commit.
- [ ] `npm run test:ci`/`run-tests --verify` shows no duplicate test files.
- [ ] `npm audit --omit=dev` reviewed (no high/critical).
- [x] Secret scan clean (no keys in repo).
- [x] Genesis/economics/consensus unchanged in this release.
- [ ] Mainnet remains unauthorized.
- [x] Docs index (`tests/docs-index.test.js`) passes.
- [ ] Benchmarks recorded in `docs/performance/baseline.md`.
- [ ] Rollback plan reviewed (`docs/operations/rollback-plan.md`).
- [ ] Monitoring alerts configured (`docs/operations/monitoring-alerts.md`).
- [ ] Metrics endpoint started with `--metrics-port` and `--metrics-token-file`
      and scraped once from the deployment host (`docs/operations/monitoring.md`).
- [ ] Backup created and a restore verified on the deployment host
      (`docs/operations/backup-retention.md`).
- [ ] Limited testnet runbook passed with evidence on the deployment host
      (`node scripts/testnet-limited.mjs`, evidence kept).
- [ ] Signer started with `--production` against a real PKCS#11 HSM, and a
      signing failure confirmed to stop signing (`docs/operations/hsm-pkcs11-runbook.md`).
- [ ] Incident runbook rehearsed by a person (`docs/operations/incident-response.md`).
- [ ] Peer reputation store inspected and unban path checked (`docs/operations/peer-reputation.md`).
- [ ] Automated operational drills passed with evidence (`npm run drills`, `docs/operations/drills.md`).
- [ ] Independent external audit completed or explicitly deferred by the owner.
- [ ] Owner approval recorded for the release tag.
