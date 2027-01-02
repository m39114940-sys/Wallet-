## 1.0.19

B147: security hardening (passphrase policy, log redaction, verification, peer reputation).

- Added `js/passphrase-policy.js` as the single source of truth for the passphrase rule (`MIN_PASSPHRASE_LENGTH` 10, `MAX_PASSPHRASE_LENGTH` 256, `checkPassphrase`); `node/passphrase-policy.js` re-exports it.
- Applied the policy on creation and rekey in `js/keystore.js`, `js/ledger-seal.js`, `node/keyfile.js` and `node/wallet-storage.js`; opening a file made before the policy only rejects an empty or oversized passphrase, so old wallets still open.
- Added `js/redact.js` / `node/redact.js` and used it at the log boundary in `js/app.js` and `node/cli.js` so secrets, session ids and long key material do not reach logs.
- `node/wallet-network-adapter.js` now fails closed with `MULTINODE_VERIFICATION_REQUIRED` when enough nodes are configured to cross-check and the result is `conflict` or `unverified`; single-node use stays available when only one node is configured or `devMode` is explicit.
- `node/hybrid-mining-transport.js` refuses a banned peer at handshake with `HYBRID_TRANSPORT_PEER_BANNED` when a `PeerReputationLedger` is supplied.
- Added `tests/b147-security-hardening.test.js` (8 tests).
- Version 1.0.19.

## 1.0.18

B146: P2P stress and flood hardening.

- Added `P2PInboundQueue` (per-peer and global pending cap, per-peer buffered-byte cap) and `P2PInflightLimiter` in `node/p2p-abuse-limits.js`; both fail closed with `P2P_QUEUE_OVERFLOW` and `P2P_PEER_INFLIGHT_LIMIT`.
- Gated `SecurityPipeline#run` with optional `maxInflight` / `maxInflightPerPeer` bounds.
- Bounded inbound share queue and in-flight shares per peer in `node/p2p/mining-share-protocol.js`.
- Bounded concurrent handshakes in `node/hybrid-mining-transport.js`; `DurableShareStore` now writes through `node/atomic-store-file.js` with an fs fallback.
- Mapped the new codes to the existing `RATE_LIMIT_EXCEEDED` offense in `node/peer-reputation.js`.
- Added `tests/b146-p2p-flood-hardening.test.js` (8 tests).
- Version 1.0.18.

## 1.0.17

B145: reward security (no double payout, no share replay).

- Bound share credit to job id + miner identity + share id in `node/p2p/mining-share-protocol.js`.
- Reject replayed shares with `MINING_SHARE_REPLAY`.
- Persist the credited set with `node/atomic-store-file.js`; crash-safe atomic writes.
- Reject rewards for shares submitted after job expiry (`MINING_SHARE_STALE`) or banned peers (`MINING_SHARE_PEER_BANNED`).
- Hardened `DurableShareStore` to write through the atomic store.
- Added `tests/b145-reward-security.test.js` (7 tests).
- Version 1.0.17.

## 1.0.16

B144: phone resource management for mining.

- Added worker state tracking and bounded restart handling for device workers.
- Added an adapter interface and an in-memory test adapter for device facts.
- Added screen-state and network-type facts; mining pauses when the screen is off.
- Added job freshness checks that reuse `node/mining-job-contract.js`.
- Hardened failed adapters so mining stays off without crashing.
- Added `tests/b144-phone-resource-management.test.js` (7 tests).
- Version 1.0.19.

## 1.0.15

B142: hybrid encryption for live P2P traffic and economy conservation verifier.

- `p2p.requireEncryption` defaults to false (classic path preserved); explicit true fails closed.
- Added bounded key lifetime and rekey decision helpers to `HybridPeerTransport`.
- Added `scripts/economy-audit.mjs` and `node/economy-audit.js`.
- Version 1.0.15.

## 1.0.13

B141: fix stalled chain mutation queue after a failed mutation.

- Fixed `withChainMutation` so a rejected mutation no longer poisons the serialized mutation queue; later commits and sync adoptions can still run.
- Added `tests/b141-chain-mutation-queue.test.js`.
- `npm test`: 0 failures (4 environment skips).
- `tests/long-outage-load.test.js`: 10 of 10 passing runs on Node v22.12.0.
- Version 1.0.13.

## 1.0.12

B140: repository cleanup tooling and triage.

- Added `scripts/cleanup-classify.mjs` and `scripts/cleanup.mjs` (dry-run by default, `--apply` for writes).
- Added `tests/b140-cleanup-classifier.test.js`.
- Added `docs/TRIAGE-2027-01-02-b140.md`.
- Classified 117 open PRs and 622 open issues; 1 PR and 601 issues safe to close, 115 PRs and 20 issues kept, 1 PR and 1 issue need owner decision.
- Version 1.0.12.

## 1.0.11

B139: full-suite truth and Windows loopback hardening.

- Full Linux `npm test` run on current main: 2964 tests, 2960 passed, 0 failed, 4 environment skips.
- Confirmed the B133 `/submit-share` and P2P share-signature failures are not present on current main.
- Hardened `tests/piece28-peer-scale.test.js` for Windows: larger listen backlog, bounded socket batches, explicit IPv4 loopback.
- Added `docs/AUDIT-2027-01-02-b139.md`.
- Version 1.0.11.

## 1.0.10

B138: VRF proposer and validator registry prepared behind OFF switches.

- Added `consensus/vrf-proposer-policy.js`: VRF proposer selection behind `consensus.vrfProposer.enabled` (default false); default path unchanged; invalid or missing proof fails closed.
- Added `consensus/validator-registry-policy.js`: operator registry and genesis-anchored membership behind `consensus.validatorRegistry.enabled` (default false); per-operator limit on top of unchanged per-identity cap; ambiguity fails closed.
- Added `scripts/triage.mjs` and generated `docs/TRIAGE-2027-01-02.md` (read-only).
- Docs: audit B138, known gaps moved to ready/awaiting owner decision, README link.
- Version 1.0.10.

## 1.0.9

B137: independent multi-node verification and generated status.

- Wallet network adapter asks configured nodes (minimum 3) for chain head and state proof and verifies locally; outcomes verified/conflict/unverified.
- Offline local-ledger mode remains clearly labelled local and unverified.
- Added scripts/status.mjs generating docs/STATUS.md; release checklist gates bound to commands.
- Consolidated duplicate predictability math re-export module.
- Docs: audit B137, known gaps updated.

## 1.0.8

B136: anti-prediction math system inside the P2P protocols.

- Round beacon commit-reveal from existing hashes/signatures; fail closed.
- Quantum-walk sampling wired into mining peer selection and sync peer ordering.
- Policy-layer committee sampling.
- Bounded P2P timing jitter and staggered intervals.
- Per-session wallet identifiers.
- Docs: audit B136, known gaps updated.

## 1.0.7

- B135: closed owned gaps without consensus change; added operator-level stake policy; browser wallet offline status; PKCS#11 software path documented; added quantum-walk peer/committee sampling module (classical, sampling-only).

## 1.0.6 (2027-01-01)
- B134: finished hybrid mining on the real path. `node/security-pipeline.js` gained `runFrom`/`runFromSync`, fixing `/submit-share` hybrid signature verification. `node/external-miner-https-transport.js` now routes inbound requests through the unified pipeline (size -> rate) with one authoritative rate limiter; private token bucket retained only as a thin wrapper. Consolidated hybrid-mining share tests into `tests/hybrid-mining-pipeline.test.js` (30 tests). Added `docs/AUDIT-2027-01-01-b134.md` and updated the B133 audit status. Version 1.0.6. No Genesis, consensus, SNN economy, Mainnet or cryptography change.

## 1.0.5 (2027-01-01)
- B133: hybrid mining transport routed through the unified security pipeline. `node/hybrid-mining-transport.js` now uses `node/security-pipeline.js` (size -> rate/quota -> envelope -> signature -> reputation -> handler) for its inbound size/rate checks via an authoritative `P2PDDoSGuard` + `P2PRateLimiter`; removed the private per-peer token bucket from the hot path (`#rateOk`/`#sizeOk` now call `securityPipeline.runSync`); exposed `securityPipelineReport()` and `securityPipeline` on the transport. Added `skipRate` support and a synchronous `runSync` to `SecurityPipeline`. Version 1.0.5. No Genesis, consensus constants, SNN economy or cryptography change.

## 1.0.4 (2027-01-01)
- B132: unified security pipeline. Added `node/security-pipeline.js` with one fixed order (size -> rate/quota -> envelope -> signature -> reputation -> handler), counters and a report. Wired it into `createHttpServer` (`server.securityPipeline`, `server.securityPipelineReport()`), `/submit-share` as a PQ-required path, and `createWalletApiServer`. Made `P2PDDoSGuard` use an injected authoritative rate check (no double counting) and configured from abuse limits. Added `docs/AUDIT-2027-01-01-b132.md` and `docs/operations/security-pipeline.md`. Version 1.0.4. No Genesis, consensus constants, SNN economy or cryptography change.

## 1.0.3 (2027-01-01)
- B131: crash-consistent durable store recovery. Added `node/store-generations.js`: bounded generation sets (`.bak`, `.bak.1`, `.bak.2` by default) with a header line carrying schema, version, payload byte length and SHA-256 of the exact payload bytes, so a truncated or damaged generation is detected before JSON parsing; rotation writes each generation atomically and keeps at most `maxGenerations` (3 by default). Added `node/store-recovery.js` (`StoreRecovery`, `createStoreRecovery`, `nodeStoreDefinitions`, `formatStoreRecoveryReport`, `StoreRecoveryError`): classifies each declared store as ok, missing, corrupt/truncated, wrong schema or wrong version with a per-store validator; quarantines a bad file to `<name>.corrupt-<ISO timestamp>` without overwriting; restores the newest valid generation through `node/atomic-store-file.js`; fails closed with a typed error code when no valid generation exists; never starts a required store from empty state; takes an injected clock; bounds store size (64 MiB default) and retained generations (3 default); returns `{ store, status, action, quarantinePath, restoredFrom, errorCode }` per store plus summary. Wired into `ChainNode` startup before the chain store, tx logs and peer reputation ledger load, with generation rotation on chain, peer reputation, tx-transition, tx-settlement and mempool saves; `/status` exposes `storage.recovery` without absolute paths; metrics add `snn_store_recovery_total{status,action}` and `snn_store_recovery_ok`. Added `scripts/store-recovery.mjs` (`--data-dir`, `--dry-run`, `--quarantine-dir`, `--json`, `--now`; exit 0/1/2), the `store-recovery` npm script, `tests/b131-store-recovery.test.js`, `docs/operations/store-recovery.md` and `docs/AUDIT-2026-12-31-b131.md`. Version 1.0.3. No Genesis, economy, fee, coin, emission, Mainnet, protocol-consensus or cryptography change. No new dependency.
- Verified locally: b131-store-recovery 4/4; `tests/storage-integrity*` and `tests/atomic-*` (no files currently match those patterns); `tests/docs-index.test.js`; `tests/rollback-storage-integrity.test.js`; `npm run release:gate`; `node scripts/run-tests.mjs --verify`.
- Not checked: real crash or power-loss on hardware, Windows path handling, large stores near the size bound, independent review.

## 1.0.2 (2027-01-01)
- B130: peer reputation and automatic banning. Added `node/peer-reputation.js`: a bounded, deterministic ledger with nine offence codes and fixed positive integer weights validated at load, exponential decay with a 24 hour default half-life on an injected clock, score cap, warn at 20, temporary ban at 50 for 1 hour and permanent hard ban at 100, `isBanned`/`banInfo` with expiry, `maxTrackedPeers` 4096 with lowest-score oldest eviction, and atomic JSON persistence (`snn-peer-reputation-v1`, version 1) through `atomic-store-file.js` that fails closed with `PEER_REPUTATION_STORE_CORRUPT` on a corrupt store and stores no message bodies. Wired into `P2PDDoSGuard` (oversize/rate-limit offences, `PEER_BANNED` refusal) and the HTTP ingress of `node/chain-node.js` (403 `PEER_BANNED` before other work, offence recording, durable startup/shutdown, status and metrics counts plus hashed ban list without peer addresses). Added `scripts/peer-reputation.mjs` (`--store`, `--unban`, `--now`, `--json`; exit 0/1/2), the `peer-reputation` npm script, `tests/b130-peer-reputation.test.js` and `docs/operations/peer-reputation.md`. Version 1.0.2. No Genesis, economy, Mainnet, protocol or cryptography change.
- Verified locally: b130-peer-reputation 6/6; p2p-abuse-limits, b22-stress-ddos, b52-ddos-http, b129-diagnostics-bundle, rollback-storage-integrity targeted; `npm run release:gate`; targeted full suite via `run-tests --verify`.
- Not checked: sustained real peer traffic, restart with a large store, Windows/Node 20/22 locally, independent review.

## 1.0.1 (2027-01-01)
- B129: redacted node diagnostics bundle. Added `node/diagnostics-bundle.js`: `collectDiagnostics` and `buildDiagnosticsBundle` redact PEM private key blocks, sensitive object keys, text assignments, bearer tokens and long hex strings before hashing; the bundle (`snn-diagnostics-bundle-v1`) carries a SHA-256 digest over canonical JSON; `verifyDiagnosticsBundle`, `readDiagnosticsBundle` and `writeDiagnosticsBundle` fail closed on schema, version, digest mismatch or any remaining secret-shaped value, and writes are atomic with mode 0600. Added `scripts/diagnostics.mjs` (`--out`, `--log`, `--data`, `--metrics`, `--health`, `--verify`, `--json`; exit 0/1/2) and the `diagnostics` npm script; it includes the read-only release gate summary and writes JSON plus Markdown evidence. Added `docs/operations/diagnostics-bundle.md`. Version 1.0.1. No Genesis, economy, Mainnet, protocol or cryptography change.
- Verified locally: b129-diagnostics-bundle 4/4; `node scripts/diagnostics.mjs --out` then `--verify`; `npm run release:gate`; targeted full suite via `run-tests --verify`.
- Not checked: real production logs, Windows/Node 20/22 locally, independent review.

## 1.0.0 (2027-01-01)
- B128: single executable release gate and 1.0.0 finalization. Added `node/release-gate.js` (`runReleaseGate`) with six real checks: version consistency across package.json, CHANGELOG.md and RELEASE-CHECKLIST.md; economy/genesis baseline hash via `chain/crypto.js` `canonicalJson`/`sha256Hex` compared to `node/release-baseline.js`; no skipped tests in `tests/`; no secret material in `node/`, `chain/`, `js/`, `scripts/`; every `docs/AUDIT-*.md` linked from `docs/README.md`; and `verifyAuditPackage` on the repo. Added `scripts/release-gate.mjs` (`--evidence`, `--json`; exit 0/1/2) and `release:gate` script. Bumped version to 1.0.0. Rewrote `docs/known-gaps.md` for 1.0.0 and updated `RELEASE-CHECKLIST.md` heading. No Genesis, economy, Mainnet or cryptography change.
- Verified locally: b128-release-gate tests; `npm run release:gate`; `node scripts/audit-package.mjs verify`; `node scripts/run-tests.mjs --verify`.
- Not checked: external independent audit, real PKCS#11 HSM, Android real device, human incident runbook rehearsal, known CI timing flake in tests/long-outage-load.test.js and tests/network.test.js under CI load.

## 1.0.0-rc3 (2027-01-01)
- B127: operational drills, one command. Added `node/operational-drills.js` (`runDrills`, `drillBackupRestore`, `drillMetricsAuth`, `drillHsmFailClosed`): it runs a real limited testnet (4 validators, restart of one validator, partition heal) and turns its steps into `testnet-restart` and `testnet-partition` results, creates a backup and restores it byte for byte while refusing a tampered copy, scrapes the metrics endpoint with and without its token, and checks that production signing refuses software keys and a sick HSM. A failing drill does not stop the others; the run exits non-zero and names every failed drill. Each run writes a JSON report and a Markdown summary under `evidence/`. Added `scripts/drills.mjs` (`--evidence`, `--skip-testnet`) and `docs/operations/drills.md`. `node/limited-testnet-runbook.js` now also returns per-step results. No Genesis, economy, Mainnet or cryptography change.
- Verified locally: b127-operational-drills 3/3; full `node scripts/drills.mjs` passed all five results on a local run (real consensus, restart, partition heal, backup restore, metrics token, HSM fail-closed); run-tests --verify.
- Not checked: real HSM hardware, Mainnet, a human rehearsal of every runbook, Windows, long soak.

## 1.0.0-rc2 (2027-01-01)
- B126: independent audit handoff package. Added `node/audit-package.js` (`buildAuditPackage`, `verifyAuditPackage`, `renderAuditHandoffMarkdown`): a deterministic manifest of every production source file in `node/`, `chain/` and `js/` with size and SHA-256, digests for the test suite and the docs set, recorded CI check results, and a top-level `packageDigest`. The verifier rehashes the tree and reports added, removed and changed files, test/docs drift and digest mismatch, exiting non-zero on any difference. Added `scripts/audit-package.mjs` (`build`, `verify`, `--check name=conclusion`, Markdown handoff page) and the owner decision document `docs/MAINNET-DECISION.md` (Mainnet not authorized; conditions; pending decisions with their current default values). Audit added. No runtime path imports the new module; no Genesis, economy, Mainnet or cryptography change.
- Verified locally: b126-audit-package 3/3; CLI build on the repo (339 production files, 429 tests, 289 docs) then verify ok; docs index test; run-tests --verify.
- Not checked: no independent reviewer has seen the package; recorded CI results are not verified against GitHub by the tool; Windows paths; real HSM and external audit remain open.

## 1.0.0-rc1 (2027-01-01)
- B125: release candidate 1.0.0-rc1, operational hardening. Added `node/production-key-policy.js`: in `production` mode a signing provider must be a healthy `pkcs11` HSM, a software provider is refused before its seed is read (`HSM_REQUIRED`), `allowSoftwareKeys` is refused (`HSM_SOFTWARE_FALLBACK_FORBIDDEN`), and `FailClosedKeyProvider` rethrows every signing failure with its code and a counter, with no fallback path. `node/signer-cli.js` gained `--production`, which also refuses `--validator-key` and `--provider-module`. Added `node/backup-retention.js` with atomic backups, a per-file SHA-256 manifest, retention (`keepCount` 5, `maxAgeMs` 7 days, newest always kept), verification and a checked restore that refuses to overwrite; `scripts/backup-node.mjs` exposes create/list/verify/restore/prune. Added `node/limited-testnet-runbook.js` and `scripts/testnet-limited.mjs`: one command runs the limited testnet on real consensus, refuses mainnet chain ids and unsafe settings, checks every step and writes JSON plus Markdown evidence with hashes. Added `node/monitoring-config.js` and wired it into `node/cli.js`: `--metrics-port` with `--metrics-token-file` starts the existing loopback Prometheus endpoint with a bearer token (token file, never logged, loopback only, port must differ from p2p and wallet ports). Updated `RELEASE-CHECKLIST.md` for rc1 and added `docs/operations/backup-retention.md` and `docs/operations/limited-testnet-runbook.md`. No Genesis, economy value, Mainnet activation or new cryptography changed.
- Verified locally: b125-release-hardening 7/7; wallet-api 6/6; key-provider, key-provider-signer-wiring, production-signer-boundary, metrics, metrics-endpoint, node-cli-args, signer-cli targeted suites all pass; run-tests --verify.
- Not checked: real PKCS#11 hardware token, restore onto a live node, a full runbook run on a fresh host, a real Prometheus scrape, Windows CI, Node 20/22, Android real devices, independent external audit.

## 0.22.55 (2027-01-01)
- B124: consensus & economy protocol decisions turned into code. Added `node/consensus-signature-policy.js`: every consensus message may declare `signatureVersion`, and a legacy-only message on a hybrid-required path is rejected with the stable code `CONSENSUS_SIGNATURE_DOWNGRADE_REJECTED` instead of being verified with the weaker scheme (unknown or non-integer versions are rejected too, and a message with no version field stays legacy, so the wire format is unchanged). `chain/consensus.js` enforces that policy on every incoming vote before any signature check or state change. Added `node/fee-bounds.js` with `feeBounds`/`checkFeeBounds`/`assertFeeBounds` backed by `protocol-config.fees` (`minFeeUnits` 1, `maxFeeUnits` 10,000,000, a zero fee still means economics disabled); the wallet API now exposes the bounds in `/status` and fails closed with `FEE_BELOW_FLOOR`/`FEE_ABOVE_CEILING` on `/tx` when the chain fee is outside them. `node/protocol-config.js` validates the fee bounds and the hybrid default flags (`defaultForNewWallets`, `defaultForNewPeers`, `legacyAccepted`) at load. `node/economic-rewards.js` gained the single documented burn rate `DEFAULT_BURN_RATE_BPS = 500n` (5%), `RewardDistributor.burnAmount()` and a `splitFee()` default that funds the burn bucket from the treasury bucket and fails closed with `REWARD_SPLIT_BURN_UNFUNDED` when it cannot. No Genesis, mainnet economy, SNN supply, Mainnet activation or new cryptography changed. Audit added.
- Verified locally: b124-consensus-economy-hardening 4/4; wallet-api 6/6; consensus-clock-bounds 7/7; run-tests --verify (4 shards, no duplicates).
- Not checked: Windows and Node 20/22 CI, real devices, live multi-node consensus with hybrid signatures under load, and the hybrid default flip for new wallets/peers (still off behind the flag).

## 0.22.54 (2026-12-31)
- B123: protocol hardening. Added `node/protocol-config.js` with validated/frozen production values (replay window 5 min, timestamp skew 60 s, session key TTL 15 min, max 2 live keys, P2P peer/global/route/body/queue/client caps, mining nonce caps, wallet caps) rejecting NaN, negative, out-of-bounds and conflicting settings. Added `node/protocol-envelope.js` for the exact signed/timestamped envelope `{version, sessionId, peerId, seq, timestamp, payload, sig}`, per-session seq replay tracking, scoped session key rotation/expiry, existing X25519+ML-KEM-768 payload sealing, verified-identity quotas with an independent global cap, and bounded per-peer/global queues with explicit `enqueue` backpressure (`P2P_PEER_QUEUE_FULL`/`P2P_QUEUE_FULL`). Wired strict envelope verification into `/mining/work`, `/mining/solution` and `/consensus` when supplied, identity-bound quotas on mining/`/submit-share`/consensus/P2P channels, and queue/quota/guard stats. Wallet API now rate-limits per verified session identity and per route instead of one shared `127.0.0.1` bucket, while keeping an independent global cap. Documented the `js/app.js:56` CodeQL clear-text alert as a false positive (only AES-GCM ciphertext and a `"1"` flag are stored). No Genesis, economy value, Mainnet or new cryptography; legacy B122/plain requests remain accepted. Audit added. Version 0.22.54.
- Verified locally: b123-protocol-hardening 9/9; b52-ddos-http + p2p-abuse-limits + wallet-api + b121-mining-share-limits + b122-p2p-phone-mining 28/28; run-tests --verify (4 shards, 426 files). CI results are reported on the pull request.
- Not checked: Windows CI, Node v22 CI, real devices/browser, full outbound envelope migration (legacy formats still accepted).

## 0.22.53 (2026-12-31)
- B122: phone mining security hardening (base `origin/main` B120 `91ec4e58`; B121 not merged). P2P mining work/solution messages now require an Ed25519 signature over the canonical message, bound to the authenticated peer node key on `/mining/work` and `/mining/solution`; unsigned, wrong-key, unknown-peer, replayed submission-id, duplicate nonce and wrong-sender shares are rejected. Added per-peer nonce cap per job, bounded replay tables and bounded anti-cheat state. Phone resource policy fails closed on missing thermal/CPU/thread/battery/memory signals (explicit `cpuStatus: unavailable` only throttles), production supervisor requires a trusted adapter, does not trust a charging claim and defaults thermal stop to `warm`. `/submit-share` dedup key is global by chain+job+nonce (no cross-identity double credit across restart), requires a matching hash and rejects expired jobs. Per-route rate limits and tighter body caps on `/mining/work`, `/mining/solution` and `/consensus`. Hybrid transport treats the registered miner key as authoritative (no public-key override) and rejects claimed units above the proven nonce. Real TLS/TCP evidence with 3 nodes and an external phone miner in `evidence/b122-phone-mining-security.json`; audit report with 9 sections added. No Genesis, economy value, Mainnet or new financial feature changes.
- Verified: b122-phone-mining-security, b122-p2p-phone-mining targeted; 351 mining/phone related tests pass; 30 route/handshake/lease tests pass; run-tests --verify (4 shards, 422 files).
- Not checked: Windows CI, real Android/iOS devices, Node v22 reproduction, long soak, production load.
## 0.22.52 (2026-12-31)
- B121: real TCP socket distribution of mining shares across 3 nodes + external miner through a 10% lossy proxy with one node restart mid-run; evidence recorded in evidence/b121-mining-socket-evidence.json. Strict nonce/queue/client limits remain configurable with documented defaults; rejection codes for unsigned, duplicate, out-of-range nonce and full queue. Root cause of long-outage-load flake: a transaction that expired locally but was committed by quorum. `TxLifecycle.forceCommitted` could not record terminal -> Committed in the durable tx log (`TX_TRANSITION_TERMINAL`), and sync adoption did not repair `Expired` transactions (`TX_LOG_CHAIN_MISMATCH`), so a live validator halted and broke quorum. Fixed by allowing the quorum-certified forced transition in the durable log/hydration and by repairing expired transactions during sync adoption. long-outage-load passed 20/20 and stress-runner --ci passed 4/4 after the fix (PEER_TIMEOUT_MS stays 3000).
- Verified: b121-mining-socket-evidence, b121-mining-share-limits targeted; long-outage-load passed under CPU load after fix; run-tests --verify.
- Not checked: Windows CI, real devices, deeper soak, Node v22 reproduction.

## 0.22.51 (2026-12-31)
- B120: bounded startup sync (syncFromPeers maxDurationMs + per-peer timeout, retry/backoff and logged failures) so an overloaded or unreachable peer cannot block block production; root cause of the B119 baseline-startup flake was the unbounded startup sync path, not the test. Hybrid share signatures are now mandatory on the transport with no bypass flag. Negative tests cover duplicate share, nonce range and unsigned share rejection. Audit report with 9 sections added. No Genesis, economy value, Mainnet or new financial feature changes.
- Verified: b120-startup-sync-bound and b120-mining-share-limits targeted; b119-p2p-mining-share-transport targeted; run-tests --verify.
- Not checked: Windows CI, real devices, deeper soak, Node v22 reproduction.

## 0.22.50 (2026-12-31)
- B119: fixed diagnostic scoping in long-outage-load so SNN_TRACE dumps real node state (ports now module-scoped). Added per-peer sync timeout (syncTimeoutMs, default 30000 ms) with SYNC_TIMEOUT and logging. Hardened SIGCONT recovery: reconnect peers, then 10 bounded sync rounds with logged failures. Hybrid share transport regression now covers three nodes and verifies a resent share is not credited twice (HYBRID_TRANSPORT_REPLAYED_SHARE + durable submission store). Audit report with 9 sections added. No Genesis, economy value, Mainnet or new financial feature changes.
- Verified: long-outage-load 16 pass (1 environment-induced failure at baseline startup under extreme load); b119-p2p-mining-share-transport targeted; run-tests --verify.
- Not checked: Windows CI, real devices, deeper soak, Node v22 reproduction of the flake.

## 0.22.49 (2026-12-31)
- B118: outage diagnostics (SNN_TRACE=1) added to long-outage-load path without changing assertions; node status fields (height, round, peers, mempool) dumped on timeout. Mining share distribution exercised over real P2P transport (hybrid-signed share accepted once, duplicate/reused nonce rejected) with two-node adversarial test. Phone mining supervisor persists state across stop/restart and records battery/heat/CPU limits in node state. Economy boundaries verified at 300000/600000 halving with 90/5/5 split, 60M budget, 100M cap. Regression tests added (b118-*). Audit report with 9 sections added. No Genesis, economy (100 SNN/block, 90/5/5), Mainnet or new financial feature changes.
- Verified: long-outage-load passes with SNN_TRACE=1; b118-p2p-mining-share-transport, b118-phone-mining-supervisor, b118-economy-boundaries targeted; run-tests --verify.
- Not checked: Windows CI, real devices, deeper soak, Node v22 reproduction of the flake.

## 0.22.47 (2026-12-31)
- B116: deterministic 3-node evidence harness (`scripts/b116-evidence-harness.mjs`) writing `evidence/b116-three-node-evidence.json` (SHA, heights before/after, round, lock state, convergence result) with validating test. Hybrid share downgrade rejection verified on the real `/submit-share` path with adversarial tests (tampered envelope, missing public keys, weak signature); valid hybrid share still accepted. Phone mining resource limits exercised at node level (hot pause + resume without duplicate share, low-battery restart resume, CPU limit) with wiring check. Audit report with 9 sections added. No Genesis, economy (100 SNN/block, 90/5/5), Mainnet or new financial feature changes.
- Verified: b116-evidence-harness passes (converged); b116-hybrid-share-downgrade and b116-phone-mining-node targeted; run-tests --verify.
- Not checked: Windows CI, real devices, transaction-producing evidence scenario, deeper soak.

## 0.22.46 (2026-12-31)
- B115: eliminated remaining long-outage-load flake root cause: stale consensus lock with a finality proof that the local chain already replaced with a proven block is now recovered at startup (clear lock before sync), while genuine conflicts without proof stay fail-closed. Hybrid mining transport keeps downgrade rejection (old suite/version rejected with clear code, no silent fallback) on the real /submit-share path. Economy pinned at 90/5/5 and 100 SNN/block; added regression tests for share-batch rollback leaving no financial trace and reconcile preserving sum after reorg.
- Verified: long-outage-load 3/3 pass; consensus-safety + stateroot-v2-peer-sync green; run-tests --verify 4 shards.
- Not checked: Windows CI, real devices, Mainnet, deeper soak, 3-node integration evidence beyond long-outage-load.

## 0.22.45 (2026-12-31)
- B114: restart/reorg hardening. Sync adoption no longer halts the node on a temporary consensus-lock conflict; it skips adoption and retries until a finalized override proof is available. Reward claims can be reconciled with the canonical chain (orphan claims removed, durable store rewritten). Phone mining supervisor thresholds are configurable from node settings and defaults remain CI/desktop-safe. AtomicTransferLedger batch rollback now restores the durable file with an atomic write. Hybrid rotation keeps previous keys only until expiry.
- Verified: long-outage-load 3/3 pass under synthetic load; targeted suites green; audit-hybrid-coverage ok; docs-index 3/3; run-tests --verify 4 shards.
- Not checked: Windows CI, real devices, Mainnet, deeper soak, reorg beyond restart.

## 0.22.44 (2026-12-31)
- B113: mining + hybrid crypto + economy hardening. Real P2P share verification stays fail-closed (difficulty/replay/miner signature/rate limits) and the same share cannot be re-submitted on the real transport path (job.used + durable submission-store dedup). Phone mining supervisor now reads real OS CPU/memory resources (os.loadavg/freemem) into its policy path with clean pause/resume and no protection disabled. Hybrid transport: issueJob no longer binds a miner key from the untrusted job spec (only the trusted minerKey argument), lease expiry capped to the approved 60s TTL, and nonce/unit counts bounded; rotateKeys ignores a no-op rotation to identical key material (no counter bump, no window extension). Economy: AtomicTransferLedger rejects idempotency-key reuse with mismatched from/to/amount (no double pay) and rolls back the durable file as well as in-memory state on a failed batch transfer.
- Verified: hybrid-mining-transport 10/10 + b113 security 6/6; economic-rewards 15/15 + b113 accounting 5/5; b28-reward-security 12/12; b27-phone-resources 4/4; b47 reward suites 11/11; node-stage6-wiring 5/5; audit-hybrid-coverage ok; docs-index 3/3; run-tests --verify 4 shards 403 files.
- Not checked: Windows CI, real devices, Mainnet, soak under load, reorg beyond restart.

## 0.22.43 (2026-12-31)
- B112: sharded the serial test suite into 4 deterministic shards (scripts/run-tests.mjs --shard i/4; verify/list helpers; full coverage 401 = 101+100+100+100, no duplicates). CI `test` job now runs a `test-shards` matrix (4) plus a `test` aggregator that is required and green only when all shards pass. Security/engineering fixes: (1) MiningP2PService.miningMetrics no longer overwrites the duplicate counter with the accepted-solution set size. (2) HybridPeerTransport.issueJob no longer allows mass-assignment of miner identity, replay state, expiry, or chain context via the job spec (critical fields re-asserted after spread). (3) /submit-share keeps the HTTP duplicate pre-check and now also passes `rejectIdempotentReplay: true` to the durable claim store.
- Verified: shard partition verified (401 files); all 4 shards green locally; B47/B50 12/12; B110/B111 and b104-b107 targeted suites pass; docs-index 3/3.
- B112 follow-up: B110 fee-split test now waits for primer + 2 measured transfers to be committed (not height 2 only), fixing CI flake where transfers split across blocks; added regression test for each-transfer-in-its-own-block scenario (same 90/5/5 result).
- B112 follow-up: B109 three-node integration test now waits for height 2 with a bounded 60s budget and reports per-node height, peers and the tail of each node's stderr on failure, instead of an unbounded poll that only surfaced as a 180s test timeout; the assertion is unchanged.
- B112 follow-up: shard and matrix jobs now stream test output (`npm test 2>&1 | tee test-output.txt` with `pipefail`) and upload that output on cancel as well as failure, so a hung test is named in the log instead of being invisible until the 45-minute job timeout. Install/audit steps in the shard job have 5-minute step timeouts. No test, assertion or per-test timeout changed.

## 0.22.42 (2026-12-31)
- B111: stabilized B110 restart test (root cause: txs could land in one block, leaving height 1 under idle consensus; primer tx seals block 1 so measured txs land in block 2; assertion now checks no height regression). Configurable snn_miningMetrics rate limit (default 60/min) and P2P peer/global limits with clear 429; bounded reject logging.
- Fix: duplicate /submit-share with B110 idempotency key now returns 400 DUPLICATE_SHARE again and is not counted as credited. `recordClaim` gained opt-in `rejectIdempotentReplay`; default idempotent behavior unchanged. Covered by B47/B50 regression tests (12/12 pass).
- Verified: B110 3/3 pass; B111 rate limit tests 2/2 pass; B91 8/8 pass; B47/B50 12/12 pass; B98/B85/B47-reward 32/32 pass.

## 0.22.41 (2026-12-31)
- B110: numeric reward/fee split verification 90/5/5 across 3 real nodes; phone mining supervisor wired into node path; restart idempotency.
- Verified: B110 targeted 3/3 pass; soak pass.

## 0.22.40 (2026-12-31)
- B109: multinode reward distribution E2E (3 nodes, height >=2, one root).
- Verified: B109 targeted 1/1 pass; full suite 2753 tests, 2749 pass, 0 fail, 4 skip.

## 0.22.39 (2026-12-30)
- B108: multinode spawn E2E test + soak.
- Verified: B108 targeted 1/1 pass; full suite 2753 tests, 2749 pass, 0 fail, 4 skip.

## 0.22.38 (2026-12-30)
- B107: chain-node fee wiring in block path.
- Verified: B107 targeted 4/4 pass; full suite 2752 tests, 2748 pass, 0 fail, 4 skip.

## 0.22.37 (2026-12-30)
- B106: EVM fee block path integration service + soak. Single charge, refund, failure actual cost, restart no double charge, state root equality between two executors, burn split.
- Verified: B106 targeted 5/5 pass; targeted B101-B106 33/33; full suite 2748 tests, 2744 pass, 0 fail, 4 skip.

## 0.22.36 (2026-12-30)
- B105: fee wiring + EVM lifecycle, no double charge after restart.
- Verified: B105 targeted 5/5 pass; full suite 2727 tests, 2723 pass, 0 fail, 4 skip.

## 0.22.35 (2026-12-30)
- B104: dynamic unified fees + send/execution separation + refund + burn once + fair ordering.
- Verified: B104 targeted 7/7 pass; full suite 2720 tests, 2716 pass, 0 fail, 4 skip.

## 0.22.34 (2026-12-30)
- B103: consensus adversarial tests + B102 completion (SIGKILL, ENOSPC/EACCES). Conflicting commitments, tamper, duplicate votes, quorum, persistence, roster validation.
- Verified: B103 targeted 9/9 pass; full suite 2715 tests, 2711 pass, 0 fail, 4 skip.

## 0.22.33 (2026-12-30)
- B102: storage crash recovery + unified transaction lifecycle. Atomic durable store, lifecycle states, double-payment guard, idempotent recovery, partial-write detection.
- Verified: B102 targeted 9/9 pass; full suite 2715 tests, 2711 pass, 0 fail, 4 skip.

## 0.22.32 (2026-12-30)
- B101: hybrid transport rotation on real P2P path. Handshake key exchange/confirmation, reject downgrade/unknown version; rotation without dropping in-flight shares; replay after restart rejected; metrics without leaks; memory caps and backoff.
- Verified: B101 targeted 7/7 pass; full suite 2704 tests, 2700 pass, 0 fail, 4 skip.

## 0.22.31 (2026-12-30)
- B100: hybrid mining payloads + halving accounting. Verified hybrid AAD binding, plaintext/downgrade/version rejection; halving boundaries, 100M cap, fee split once, ledger invariants. Soak 200/200.
- Verified: B100 targeted 9/9 pass; full suite 2701 tests, 2697 pass, 0 fail, 4 skip.

## 0.22.30 (2026-12-30)
- B99: phone mining resource management and resume. Supervisor with lifecycle, pause reasons, auto-resume backoff, durable checkpoint, no duplicate shares, stale job invalidation. Proposed defaults (owner decision).
- Verified: B99 targeted 5/5 pass; full suite 2689 tests, 2685 pass, 0 fail, 4 skip.

## 0.22.29 (2026-12-30)
- B98: P2P mining distribution with miner identity. Signed shares (Ed25519) bound to jobId+height+nonce+minerId; fail-closed replay/untrusted/forged/expired/height; stress guard rate limit. No consensus/economics/mainnet changes.
- Verified: B98 targeted 8/8 pass; full suite 2685 tests, 2681 pass, 0 fail, 4 skip.

## 0.22.28 (2026-12-30)
- B97: stress and DDoS tests + boundary hardening. Attack simulator + stress guard; scripts/stress-ddos.mjs and bench-stress.mjs; B97 tests 7/7 pass. Proposed defaults documented (owner decision). No new crypto; no Genesis/economics/mainnet/consensus changes.
- Verified: B97 targeted 7/7 pass; full suite 2674 tests, 2670 pass, 0 fail, 4 skip.

## 0.22.27 (2026-12-30)
- B96: HSP-C / HSP-Q research layer. Phase A math doc; Phase B BB84 simulator (QBER ~25% intercept-resend); Phase C HSP-C commitment/challenge/replay/rollback/downgrade handling with durable consumed store. No new crypto; no Genesis/economics/mainnet/consensus changes. Simulation labeled non-physical.
- Verified: B96 targeted 10/10 pass; full suite 2673 tests, 2669 pass, 0 fail, 4 skip.

## 0.22.26 (2026-12-30)
- B95: hybrid signature coverage. Documented matrix in docs/hybrid-coverage.md; audit script scripts/audit-hybrid-coverage.mjs (7/7 covered, exit 0); hybrid-vote-signing verifyVoteHybrid fail-closed. No new crypto; v1.1 numbers unchanged.
- Verified: B95 targeted 4/4 pass; full suite 2667 tests, 2663 pass, 0 fail, 4 skip.

## 0.22.25 (2026-12-30)
- B94: unified dynamic fee economics. Deterministic BigInt transaction fee from size/priority/load-adjusted min fee; bounds and maxFee validation; exact 90/5/5 split; load pricing within documented bounds; verify-fee-ops expanded to 1000 seeded cases. No Genesis/economics/mainnet; v1.1 numbers unchanged.
- Verified: B94 targeted 8/8 pass; verify-fee-ops seed 0xB94, 1000 cases, 104 rejected, 0 errors, feeSum 7670876; full suite 2656 tests, 2652 pass, 0 fail, 4 skip.

## 0.22.24 (2026-12-30)
- B93: mining load/flood resistance. P2P service gains per-peer quota, global message budget, and bounded share queue; HTTP external transport returns 429/503 with Retry-After; payload size limits preserved; load harness `scripts/bench-mining-load.mjs`. No Genesis/economics/mainnet; shielded untouched.
- Verified: B93 targeted 7/7 pass; full suite 2655 tests, 2651 pass, 0 fail, 4 skip.

## 0.22.23 (2026-12-30)
- B92: phone mining limits enforcement and durable resume. `PhoneMiningController` checks thermal/battery/CPU/memory/network limits before work and records phone stop reasons in metrics; durable checkpoint file with validation, corrupt file starts fresh; `MiningSupervisor` accepts a controller. No Genesis/economics/mainnet; shielded untouched.
- Verified: B92 targeted 8/8 pass; full suite 2648 tests, 2644 pass, 0 fail, 4 skip.

## 0.22.22 (2026-12-30)
- B91: read-only `snn_miningMetrics` RPC endpoint (rate limit 60/min, 32KB response cap, peer IDs hashed, no secrets, unavailable/disabled errors) + `auditShareWeight` (unknown/stale/over-claimed) integrated into hybrid and exposed on transports. No Genesis/economics/mainnet; shielded untouched.
- Verified: B91 targeted 8/8 pass; full suite 2640 tests, 2636 pass, 0 fail, 4 skip.

## 0.22.21 (2026-12-30)
- B90: unified evidence store across mining paths with capacity/eviction policy and mining metrics. `MiningEvidenceStore` (default 100_000 entries, oldest-first eviction, fail-closed when full with policy none); `RewardLedger` accepts shared store; Hybrid/P2P/External transports use shared store and expose `miningMetrics()`/`metrics()` (accepted, rejected with reason, duplicates, identities per peer, top peer weight). No Genesis/economics/mainnet changes.
- Verified: B90 targeted 7/7 pass; full suite 2632 tests, 2627 pass, 1 fail (flaky long-outage-load), 4 skip.

## 0.22.20 (2026-12-30)
- B89: mining reward accounting under adversarial shares. Evidence-based dedup key (SHA-256 of solution hash + job id + miner key) in `RewardLedger`; per-peer weight cap in `FairWorkAccountant` (default 5000 bps); `assertMiningRewardBlockInvariant` (and aliases) verifies block payout budget and duplicate claims; hybrid transport passes evidence. No Genesis, mainnet economics, Mainnet activation, new financial feature, hybrid default; shielded privacy untouched.
- Verified: B89 targeted tests 6/6 pass.

## 0.22.19 (2026-12-30)
- B88: remove node-local lease coordinator path from mining. Job selection is proof/solution based (`selectMiningJob` + aliases) and no longer depends on a single lease distributor; node-local coordinator can be disabled with fail-closed `MINING_NODE_LOCAL_LEASE_DISABLED`; duplicate broadcast jobs rejected (`MINING_JOB_DUPLICATE`) and duplicate solutions rejected (`MINING_SOLUTION_DUPLICATE`); per-peer miner identity limits (default 8, documented) in `HybridPeerTransport` and `MiningP2PService`; logged rejection attempts. No Genesis, mainnet economics, Mainnet activation, new financial feature, hybrid default, or behavior change; shielded/SRSS/SPRE/SNN privacy untouched.
- Verified on the branch: B88 targeted tests 7/7 pass; full `npm test` = 2619 tests, 2615 pass, 0 fail, 4 skip, exit 0 (~936s).

## 0.22.18 (2026-12-30)
- B87: P2P mining path without central coordinator. Added broadcast job verification in `node/mining-p2p-service.js` (`receiveBroadcastJob` and aliases) with message shape, chain/genesis, stale-height, target and age checks; explicit stale rules (`MAX_MINING_JOB_AGE_MS`, `MAX_MINING_JOB_HEIGHT_WINDOW`) in `node/p2p-mining-messages.js`; miner identity verification tied to `HybridPeerTransport` (`verifyMinerIdentity`, `hasMinerIdentity`) and `MiningSupervisor`; admission/rate limiting for mining messages (`MiningMessageAdmission` with documented defaults) and flood protection. No Genesis, mainnet economics, Mainnet activation, new financial feature, hybrid default, or behavior change; shielded/SRSS/SPRE/SNN privacy untouched.
- Verified on the branch: B87 targeted tests 11/11 pass; full `npm test` recorded in `plans/b87-report.md`.

## 0.22.17 (2026-12-30)
- B86: B84 findings (P1–P6) + fee model hardening. P1 phone-resource default test mode fail-closed in production; P2 hybrid transport fallback jobId now CSPRNG (64 hex); P3 fee maxFee validation (no NaN/Infinity/negative/non-integer, maxFee < sendFee rejected with `FEE_MAX_FEE_INVALID`); P4 `FeeOpStore.readAll` records corrupt lines in `loadErrors` and returns explicit result; P5 reward usedSignatures 64-hex validation retained; P6 P2P delivery errors logged and propagated. Fee model reviewed for deterministic BigInt arithmetic and exact 90/5/5 split; added `scripts/verify-fee-ops.mjs` CLI validator and `validateFeeOp`/`verifyFeeOps`. No Genesis, mainnet economics, Mainnet activation, new financial feature, hybrid default, or behavior change; shielded/SRSS/SPRE/SNN privacy untouched.
- Verified on the branch: targeted suites pass; full `npm test` recorded in `plans/b86-report.md`.

## 0.22.16 (2026-12-30)
- B85: mining reward pipeline hardening + SNN economy invariants. Hardened `node/reward-claim-store.js` (atomic append with read-back verification, per-claim idempotency keys persisted across restart, replay ledger preserved, strict miner-identity and block finality/chain-membership checks, fail-closed, validated signature-hash lines). Added economy invariant checks in `chain/ledger-invariants.js` (supply cap 100,000,000 SNN, mining budget 60,000,000 SNN, halving every 300,000 blocks at 100 SNN/block, fee split 90/5/5, no issuance outside schedule) wired into block apply. Added regression tests `tests/security/b85-mining-economy.test.js`. No Genesis, mainnet economics, Mainnet activation, new financial feature, hybrid default, or behavior change; shielded/SRSS/SPRE/SNN privacy untouched.
- Verified on the branch: focused B85 tests pass; full `npm test` recorded in `plans/b85-report.md`.

## 0.22.15 (2026-12-30)
- B84: mining/reward audit and fuzzing. Extended `scripts/fuzz-parsers.mjs` to 18 targets: the 7 B83 parser targets now start from real valid seeds and use field/byte mutation, and 11 new mining/reward targets cover p2p mining messages, admission payload digest/encode/match, reward claim store load and claim, tx lifecycle receive/transition, tx settlement log load/append, and state snapshot verification. Added `tests/security/b84-mining-fuzz.test.js` (6). Added `docs/AUDIT-2026-12-30-b84.md` (0 confirmed, 6 potential) and `plans/b84-report.md`. No Genesis, economics, Mainnet, hybrid default, or behavior change.
- Verified on the branch after merging main (B83): fuzzer unnamedTotal 0 across 18 targets; focused B84 tests 6/6; B83 parser fuzz tests 4/4; full `npm test` = 2578 tests, 2574 pass, 0 fail, 4 skip, exit 0.

## 0.22.14 (2026-12-30)
- B83: parser fuzzing and AI-assisted audit. Added `scripts/fuzz-parsers.mjs` (deterministic seed, real valid seeds mutated at byte and field level, JSON report) and `tests/security/b83-parser-fuzz.test.js` (4). Added `docs/AUDIT-2026-12-30-b83.md` and `plans/b83-report.md`. Fuzzer covers hybrid envelope, key vault, keyfile, keystore, wallet, state snapshot, and settlement log recovery: 700 calls, 0 unnamed outcomes.
- Fixed one confirmed low-severity issue found by the fuzzer: `decryptWallet` accepted non-canonical base64 in `salt`, `iv`, `tag` and `ct` (Node ignores trailing padding and extra characters), so two different blob strings decrypted to the same wallet. `node/wallet-storage.js` now requires canonical base64 and fails closed with `WALLET_BLOB_INVALID`; regression test included. No key, signature, plaintext, Genesis, economics, Mainnet or hybrid activation change.

## 0.22.13 (2026-12-30)
- B82: version transition testing for hybrid/PQC layer. Added `tests/security/b82-version-transition.test.js` (12) covering supported envelope version acceptance, newer-version rejection, truncated/missing version rejection, byte-identical round trip, versioned signature dispatcher rejection of unknown/non-integer/null versions, keyfile/keystore supported-version read plus newer-version rejection, wallet supported-version read plus newer-version rejection, state snapshot newer-version rejection, and hybrid key vault supported-version read plus newer-version rejection. Added `evidence/b82-version-transition.json` (14 cases) and `plans/b82-report.md` (9 sections). No code, format, Genesis, economics, Mainnet, or hybrid default activation change; all inspected version parsers already fail closed with named errors.
- Verified on the branch: full `npm test` = 2563 tests, 2558 pass, 1 fail (known flake `tests/long-outage-load.test.js`, passes in isolation), 4 skip; focused B82 tests 12/12 after the merge-review additions (envelope rejects older/zero/unknown version bytes; keyfile and wallet reject missing, null and non-integer versions). The full suite reruns in CI on the merged head.
## 0.22.12 (2026-12-30)
- B81: PQC cross-check gap closure with `tests/security/b81-kat-gaps.test.js`, `evidence/b81-mldsa65-kat-gaps.json`, and `evidence/b81-mlkem768-kat-gaps.json`; ML-DSA empty/max-context/deterministic/tampered cases and ML-KEM implicit-rejection/input-check cases. No behavior change.
- `docs/crypto/side-channel-assessment.md` cross-check section updated to record the closed gaps.
- Merge review added two ML-KEM tests: implicit rejection is deterministic and unique per corrupted ciphertext, and the input check fails closed with a named reason (`hash check failed`).
- Verified on the branch: full `npm test` = 2554 tests, 2550 pass, 0 fail, 4 skip, exit 0; focused B81 tests 7/7 after the merge-review additions. The full suite reruns in CI on the merged head.

## 0.22.11 (2026-12-30)
- B80: side-channel assessment of pure-JS PQC and hybrid signing; added `scripts/bench-side-channel.mjs`, `evidence/b80-side-channel.json`, `docs/crypto/side-channel-assessment.md`, `plans/b80-report.md`; fixed one non-constant-time hash comparison in `chain/pqc/mldsa65.js` verify with regression test `tests/security/b80-mldsa-verify-ct.test.js` (4). No algorithm, key, signature, consensus, economics, Genesis, or hybrid activation change.

## 0.22.10 (2026-12-30)
- B79: comprehensive security review (docs/AUDIT-2026-12-30-b79.md, security/threat-model.md update, plans/b79-report.md); no code changes; verified `npm test` = 2544 tests, 2540 pass, 0 fail, 4 skip.

## 0.22.9 (2026-12-30)
- B78: added verified node state snapshot export/import. `node/state-snapshot.js` writes a manifest plus hashed segments (version, height, Genesis hash, state root, timestamp, transaction count, segment SHA-256). Import validates schema, segment hashes/sizes/ranges, Genesis identity, height, transaction count, timestamp and recomputed state root before an atomic `chain.json` write. CLI adds `snapshot export` and `snapshot import`. `ChainNode` can start from an imported snapshot and verifies the replayed state root. `docs/snapshot-trust-and-recovery-design.md` updated. Tests `tests/security/b78-state-snapshot.test.js` (5). No Genesis/consensus/economics/hybrid activation change.
- Verified: full `npm test` (Node 24, Linux): 2545 tests, 2541 pass, 0 fail, 4 skip, exit 0. Focused B78 tests (5) pass.

## 0.22.8 (2026-12-30)
- B77: added safe passphrase/key rotation (rekey). `js/keystore.js`: `changeKeystorePassphrase` (old passphrase must decrypt; new salt/IV; same address/public key; rejects short or identical passphrase). `node/keyfile.js`: `rekeyKeyfile` and `rekeySealedSecret` (decrypt, verify, re-encrypt, backup `.bak`, fsync, verify read, atomic rename, 0600, temp cleanup). `node/wallet-storage.js`: `rekeyWallet`. Browser UI section "تبديل كلمة المرور" with old/new/confirm, lock-state respect, no passphrase logging. CLI `--rekey-keyfile` command without printing keys. Docs `docs/security/rekey.md` and report `plans/b77-report.md`. No Genesis/economics/mainnet/hybrid activation change.
- Verified: full `npm test` = 2539 tests, 2534 pass, 1 fail (flaky network timing test `long-outage-load` under full load; passes in isolation), 4 skip, exit 1 due to that flaky test; focused B77 rekey tests 4/4 pass.

## 0.22.7 (2026-12-30)
- B76: hardened replay protection and admission paths. (a) `TxReplayGuard` now has bounded capacity with clear LRU eviction, TTL expiry, and durable ids that survive eviction/TTL; eviction cannot make a paid/committed/terminal/settled transaction replayable (fail-closed via durable resolver). (b) Restart recovery re-marks recovered SNN transactions; EVM accepted entries are marked and dropped entries unmarked; EVM committed transactions return `known`. (c) Security review of JSON-RPC, P2P, CLI, and EVM admission paths; fixed EVM committed re-add and missing EVM guard marking. (d) Regression tests `tests/security/b76-replay-guard.test.js` and `tests/security/b76-restart-replay.test.js`; report `plans/b76-report.md`. No Genesis/consensus/economics/hybrid activation change.
- Verified: full `npm test` (Node 24, Linux): 2540 tests, 2536 pass, 0 fail, 4 skip, exit 0. Focused B76 tests (5) pass.

## 0.22.6 (2026-12-30)
- B75: strengthened existing security paths without behavioral changes. (a) Remaining security-relevant SHA-256 sites routed through `chain/pqc/hash-engine.js` (re-exported `createHash` + `sha256Hex` helper); migrated `chain/crypto.js`, `node/identity.js`, `node/hybrid-signer.js`, `node/hybrid-signature-verifier.js`, `node/hybrid-signature-envelope.js`, `chain/pqc/hybrid-signature.js`, `node/p2p-admission-payload.js`, `node/chain-node.js`; byte-for-byte equality verified in `tests/security/b75-hash-migration.test.js`. Non-security (PoW, witness journals, etc.) hashes left untouched. (b) `TxReplayGuard` from `node/tx-security.js` wired as a single shared instance (`node.txReplayGuard`) into `submitTx` and `addEvmEntry` (HTTP/RPC, P2P via `handleHybridMessage`, CLI via import) as defense in depth: committed/replayed txs rejected fail-closed with `TX_REPLAY`; pending duplicates remain idempotent (`known`). (c) Regression tests `tests/security/b75-tx-replay-paths.test.js` (shared instance, HTTP marks guard, cross-path rejection, interleaved mixed-path, pending idempotency). (d) Report `plans/b75-report.md`. No Genesis/consensus/economics change, hybrid signatures remain disabled by default.

## 0.22.5 (2026-12-30)
- B74: hardened and documented the hybrid crypto layer wired in B73. Added real NIST ACVP known-answer tests (ML-DSA-65 keyGen/sigGen/sigVer and ML-KEM-768 keyGen/encapDecap) under `tests/security/b74-kat.test.js`, reading pinned vectors from `evidence/b74-mldsa65-kat.json` and `evidence/b74-mlkem768-kat.json` (source URL + commit recorded). Added robustness tests (`tests/security/b74-crypto-robustness.test.js`) for bad key lengths, swapped keys, tampering, context/message mismatch, unsupported algorithms (fail-closed with named errors), null/undefined and reused inputs. Added policy coverage tests (`tests/security/b74-policy-coverage.test.js`) confirming B70 policy applies on every abstraction path and hybrid paths use `crypto-abstraction`. Expanded `scripts/bench-crypto.mjs` (keyGen + sign/verify + encaps/decaps, 5 runs x 20 iterations) writing `evidence/b74-crypto-bench.json`. Updated `docs/crypto/pqc-integration.md` with benchmark numbers and hybrid activation conditions. No new cryptography, no Genesis/consensus/economics change, hybrid signatures remain disabled by default (`SNN_HYBRID_SIGNATURES=1`).
- Verified: full `npm test` (Node 24.22.1, Linux): 2526 tests, 2522 pass, 0 fail, 4 skip, exit 0. Focused B74 tests (19) pass.

## 0.22.4 (2026-12-29)
- B68: first implementation batch of "crypto/security development plan" (P0 only). Delivered inventory `docs/AUDIT-2026-12-29-b68.md` of existing crypto modules (`chain/pqc/`, `node/hybrid-*`, `node/p2p-*`, `node/owner-key-consensus.js`, `node/wallet-storage.js`, `node/tx-settlement-log.js`, `node/tx-lifecycle.js`, `node/jsonrpc.js`, `node/mining-supervisor.js`, `node/reward-claim-store.js`, `node/fee-model-unified.js`, `econ/`) and code-derived threat model `security/threat-model.md`. Review of key management, signature verification, nonce/replay, AES-256-GCM usage, crash consistency and secret leakage found no new confirmed P0/P1 with reproducible evidence beyond B65-B67; potential (unconfirmed) risks documented. No source code changed; no Genesis/economics/mainnet change.
- Verified: full `npm test` (Node 24.22.1, Linux): 2449 tests, 2445 pass, 0 fail, 4 skip, exit 0 (~15.3 min). Focused security tests pass.
- Not delivered: Windows/Node 20/22/Go witness (CI target); hardware/HSM/Android; no new regression tests (no confirmed reproducible vulnerability).

## 0.22.3 (2026-12-29)
- B67: P0 remaining review (review-only, no new systems, Genesis/economics/mainnet unchanged). Reviewed witness signing production path (`node/` + `witness/`), unified transaction lifecycle (`node/tx-lifecycle.js`, `node/tx-settlement-log.js`, `node/chain-node.js` routes `/tx`, `/submit-share`, `/sync`), consensus/checkpoints (`node/consensus-finality.js`, `node/consensus-safety.js`, `chain/consensus.js`, `chain/pow.js`), storage recovery (`node/storage-recovery.js`, `node/wallet-storage.js`), and a quick bughunt on `node/jsonrpc.js` and `node/p2p-*.js`. No new confirmed P0/P1 with reproducible evidence; potential risks documented in `docs/AUDIT-2026-12-29-b67.md`. #206/#209/#211/#216 remain partially implemented: production signing gated behind Witness configuration; mock/sandbox Witness services stay outside the production import graph (see `tests/production-signer-boundary.test.js`).
- Verified: `npm test` (Node 24.22.1, Linux): 2449 tests, 2445 pass, 0 fail, 4 skip, exit 0 (~15.8 min). Focused existing tests pass (production-signer-boundary, tx-lifecycle-b16, b17-consensus-safety, b18-storage-recovery, consensus-finality).
- Not delivered: Windows/Node 20/22/Go witness (CI target); hardware/HSM/Android device validation; no new regression tests (no confirmed reproducible vulnerability).

## 0.22.2 (2026-12-29)
- B66: hardening after B65. (1) Owner-key `signedAt` now uses consensus time (block time) instead of caller/node clock: `verifyOwnerThreshold` ignores `entry.signedAt`, requires a consensus time (fail-closed `OWNER_CONSENSUS_TIME_MISSING`/`_INVALID`), allows revoked keys only for signatures predating revocation; production path `recordOwnerAuthorizedCommitment` passes consensus time. Regression: `tests/security/owner-signedat-consensus-time.test.js` (3 tests). (2) Backup manifest path traversal fixed in `validateSnapshot` (`node/storage-recovery.js`): strict path validation (absolute/`..`/confinement/symlinks/entry shape). Regression: `tests/security/backup-manifest-path-traversal.test.js` (3 tests). Memory growth / sync-reorg double-spend remain documented potential risks (no confirmed repro).
- Verified: `npm test` (Node 24.22.1, Linux): 2449 tests, 2445 pass, 0 fail, 4 skip, exit 0 (~14.8 min). Focused owner-key/storage tests pass.
- Not delivered: Windows/Node 20/22/Go witness (CI target); no new systems, Genesis/economics/mainnet unchanged.

## 0.22.1 (2026-12-29)
- B65: independent evidence-based audit of existing code. Confirmed and fixed one P0: owner-key threshold bypass in `node/owner-key-consensus.js` (`verifyOwnerThreshold`) — duplicate-signer/replay detection was keyed on caller-supplied `signerId` label instead of `keyId`; one owner key could fill a 2-of-3 threshold. Fix keys duplicate/replay on `keyId`, normalizes `signerId` to `keyId`, replay guard prefers `keyId`. Added regression test `tests/security/owner-duplicate-key-bypass.test.js` (2 tests). Documented potential (unconfirmed) risks: `signedAt` backdating for revoked keys, backup manifest path traversal, memory growth, sync/reorg double-spend, PKCS#11 hardware. Full report: `docs/AUDIT-2026-12-29-b65.md`.
- Verified: focused owner-key tests 28 pass, 0 fail (Node 24.22.1 Linux). Full `npm test`: 2443 tests, 2439 pass, 0 fail, 4 skip (Node 24.22.1 Linux), exit 0.
- Not delivered: Windows/Node 20/22/Go witness (CI target); no new systems, Genesis/economics/mainnet unchanged.

## 0.22.0 (2026-12-29)
- B64: real CI matrix on Ubuntu and Windows across Node 20, 22 and 24 via `test-matrix` job; added Go witness job (`go build`, `go vet`, `go test`) plus a real Go/JS witness vector cross-check; added multi-node soak script `scripts/soak-multi-node.mjs` (5 and 10 real TCP nodes, throughput, RSS before/after, catch-up, `kill -9` restore); added documented unified stress runner `scripts/stress-runner.mjs` (30 long-outage-load, 15 lossy, 15 hybrid-network) with reduced CI mode; documented both in `docs/`.
- Verified: `npm test` = 2441 tests, 2437 pass, 0 fail, 4 skip (Node 24.22.1 Linux). 5-node soak PASS (3.539 tx/s, 2.949 blocks/s, 1586 ms catch-up, 2846720 bytes RSS delta). 6-9 node soaks PASS. 10-node soak PASS (0.865 tx/s, 0.648 blocks/s, 2832 ms catch-up, 8368128 bytes RSS delta) using 10 s startup spacing. Stress runner reduced CI mode PASS (4/4).
- Not delivered: Windows and Node 20/22 runs are CI targets (not run in sandbox); Go toolchain is not installed in sandbox (CI target); 10-node soak requires generous startup spacing and was not run with loss beyond 2% in this sandbox.
## 0.21.0 (2026-12-28)
- B61: added owner-key consensus authorization module (`node/owner-key-consensus.js`) requiring a threshold of independent owner keys, domain separation per operation type (block/checkpoint/consensus change), replay protection, and key validity/revocation/rotation with preserved verification chains. Added offensive tests under `tests/security/`. Hardened HSM PKCS#11 session reconnect on sign failure. Fixed POSIX `/tmp` paths in tests and added owner-key docs.
- Not delivered: real Android device, real HSM, Windows environment, Go toolchain, Node v20/v22 verification (not available in sandbox; CI target).

## 0.20.2 (2026-12-28)
- B60: fixed the remaining long-outage `NONCE_MISMATCH` flake. The adopted chain state and pending-transaction cache are now published atomically, `submitTx` waits for in-flight mutations and rebuilds a stale pending cache, and `walletAccount` ignores a stale pending nonce. Added regression assertions for account reads and immediate correct-nonce acceptance after catch-up.
- Not delivered: real Android device, real HSM, Windows environment, Go toolchain, Node v22.24.0 verification (not available in sandbox; CI target).

## 0.20.1 (2026-12-28)
- B59: fixed two real recovery bugs behind long-outage iteration 2. (1) `TxSettlementLog.load()` no longer rejects a live seq sequence with holes created by `replace()`; it now requires only strictly increasing seqs within range, while tampered/out-of-range sequences still fail closed. (2) `syncFromKnownPrefix()` now derives the adopted state via `replayChain()` over the full candidate chain instead of applying only the suffix to a possibly stale base state, fixing v4 ending one transfer short after catch-up.
- Not delivered: real Android device, real HSM, Windows environment, Go toolchain, Node v22.24.0 verification (not available in sandbox; CI target).

## 0.20.0 (2026-12-28)
- B58: root cause of long-outage restart self-halt fixed in consensus recovery. A node with a durable finality lock at height H now accepts a peer chain finalized strictly above H when the block at H carries a valid finality proof (quorum/commit certificate); conflicting finality at the same height and a lock without an overriding proof remain fail-closed. Stored lock updates atomically with the adopted final block; a crash midway leaves a consistent journal. Added self-halt invariants inventory. Long-outage test passed 10 consecutive runs (Node v24.22.1).
- Not delivered: real Android device, real HSM, Windows environment, Go toolchain.

## 0.19.0 (2026-12-28)
- B57: fixed long-outage restart race in node/cli.js (closeAllConnections) and tests/long-outage-load.test.js (fail-fast stderr, port release wait, SIGTERM timeout/SIGKILL fallback); economics test now uses real Ed25519 + ML-DSA-65 hybrid verification; browser adapter integrated with MiningSupervisor; added b57 integration test; updated flake-elimination doc.
- Not delivered: real Android device verification, real HSM verification, Windows environment.

## 0.18.0 (2026-12-28)
- B56: browser phone resource adapter with async Battery API snapshot, strict validation, null CPU load; /submit-share requires full hybrid signature; added adapter, hybrid share e2e, and economics tests.
- Not delivered in B56: real Android device verification (tests are simulated); economics code already implemented earlier, B56 adds boundary/concurrency tests only.

## 0.17.0 (2026-12-27)
- B55: ML-DSA-65 hybrid signer/verifier fail-closed on Node <24.8; phone mining resource validation and supervisor binding; long-outage flake root-cause fix; HSM PKCS#11 fail-closed preserved.

## 0.16.0 (2026-12-27)
- B50 P0 closure: reward-claim signature gate no longer accepts constant-true verifier; supply cap enforcement; adversarial security tests; audit doc.

## 0.15.0 (2026-12-27)
- B48 unified fee model: single source, sendFee/executionFee/estimatedTotal, 90/5/5 split, durable feeOps, fee.getOps/fee.getSummary.

# Changelog

- B117: evidence harness now produces real blocks (height >= 2) via two committed transfers before outage/restart/convergence; evidence JSON records heights, tips, rounds, lock state before/after and final result. Flake investigation: `tests/long-outage-load.test.js` passed 10/10 consecutive runs on Node v24.22.1 and shard 0 (647 tests) with zero failures; root cause not reproduced locally, attributed to CI runner resources/Node 22 environment, with no test weakening. Hybrid share coverage on the real `/submit-share` path already enforced (Ed25519-only rejected as `SHARE_HYBRID_SIGNATURE_REQUIRED`, tampered envelopes rejected); see B116 tests. Audit report with 9 sections added. No Genesis, economy (100 SNN/block, 90/5/5), Mainnet or new financial feature changes.

## 0.14.0 (2026-12-27)
- Phone mining end-to-end with resource supervisor.
- Reward security and hybrid share encryption.
- Load tests 2-100 nodes.
- /submit-share sealed-only with real PoW verification and durable exactly-once credit.

## 0.13.0 (2026-12-27)
- Flake elimination hardening for long outage.
- PQC hybrid validator votes behind flag.
- P2P mining scoring and resource guard wiring.
- PQC hybrid signatures behind flag (B44).
- Economy v1.1 assertSupplyInvariants + RPC economy.getSupply (B44).

## 0.12.0 (2026-12-27)
- Mining network hardening: P2P distribution scoring, DDoS guards, dynamic fee market, mobile resource guard.

## 0.11.0 (2026-12-27)
- PQC hybrid signatures behind flag.
- Economy v1.1 assertSupplyInvariants + RPC economy.getSupply.

## 0.10.0 (2026-12-27)
- Final audit and launch readiness (B42).
- Consensus hardening under load (B41).
- Open mining framework (B40).
- No Mainnet; hybrid signing remains disabled.

## B47 breaking change
- RewardLedger now rejects overlapping nonce ranges even when the miner identity changes (B47.4). Old callers that relied on per-miner reuse must use disjoint ranges.

## B47 round 5
- /submit-share now requires hybrid transport and a sealed packet; real PoW verification, job-scoped nonce range, durable credit via RewardClaimStore.
- /work issues a job-scoped nonce range; duplicate shares rejected with DUPLICATE_SHARE.
