# Release Checklist (1.0.19)

Owner rules that never change: no Genesis change, no mainnet economy change, no
Mainnet activation, no new cryptography without approval.

- [ ] `npm run release:gate` passes (version-consistency, economy-baseline, no-skipped-tests, no-secret-material, docs-index, audit-package).
- [ ] `npm test` passes (0 failures) on CI for the release commit.
- [ ] `node scripts/run-tests.mjs --verify` proves the shard partition covers every test file.
- [ ] `npm audit --omit=dev` reviewed (no high/critical).
- [ ] `npm run status` regenerates `docs/STATUS.md` and `npm run status:check` passes.
- [ ] `npm run audit:package` passes.
- [ ] `npm run drills` passes with evidence (`docs/operations/drills.md`).
- [ ] Genesis/economics/consensus unchanged in this release.
- [ ] Mainnet remains unauthorized.
- [ ] Docs index (`tests/docs-index.test.js`) passes via `npm run release:gate`.
- [ ] Independent external audit completed or explicitly deferred by the owner.
- [ ] Owner approval recorded for the release tag.
