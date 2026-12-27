# Release Checklist (v0.10.0)

- [ ] `git fetch origin && git status` clean.
- [ ] `npm test` passes (0 failures).
- [ ] `npm audit --omit=dev` reviewed (no high/critical).
- [ ] Secret scan clean (no keys in repo).
- [ ] Genesis/economics/consensus unchanged.
- [ ] Hybrid signing stays disabled.
- [ ] Mainnet remains unauthorized.
- [ ] Docs index (`tests/docs-index.test.js`) passes.
- [ ] Benchmarks recorded in `docs/performance/baseline.md`.
- [ ] Rollback plan reviewed (`docs/operations/rollback-plan.md`).
- [ ] Monitoring alerts configured (`docs/operations/monitoring-alerts.md`).
EOF