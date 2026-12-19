# SmartNode security batch review — 2026-12-19

## Scope and evidence

This review is against the repository's current `main` implementation plus the focused Witness v2 and PeerBook changes in PR #350. It is a code-review and test-coverage record, not an external audit, formal verification, or Mainnet approval.

## Twenty work items and disposition

| # | Work item | Disposition | Evidence / remaining gate |
|---:|---|---|---|
| 1 | Reject hostile accessor-backed Witness operation input | Implemented in PR #350 | Descriptor-safe plain-data snapshot; regression test rejects before provider access. |
| 2 | Validate durable Witness checkpoints before use | Implemented in PR #350 | Loaded checkpoint is snapshotted before fields are read; hostile getter test. |
| 3 | Validate RESULT authorization certificates as inert data | Implemented in PR #350 | Certificate snapshot before threshold/receipt fields are consumed; accessor regression test. |
| 4 | Prevent duplicate signing during in-flight operation | Implemented with bounded claim | Concurrent duplicate tests prove one provider call in the tested shared checkpoint fixture. Cross-process production behavior still depends on the durable store's atomic compare-and-set/uniqueness guarantees. |
| 5 | Recover ambiguous signer outcomes without blind re-signing | Implemented with provider contract | Recovery queries authoritative operation status; test covers SIGNED recovery and no second key call. Provider-side idempotency/fencing must be verified in deployment. |
| 6 | Bound and authenticate peer discovery | Implemented on main | `PeerBook`, trust-list identity binding, TLS pinning and challenge-response; `tests/discovery.test.js`. |
| 7 | Harden local peer-address bookkeeping | Implemented in PR #350 | Validate constructor limits and remove prior self-address when the advertised local address changes; regression tests. |
| 8 | Limit repeated invalid peer traffic | Implemented on main | `PeerGuard` counts selected cryptographic/proof errors by pinned TLS fingerprint and disconnects banned peers; `tests/guard.test.js`. |
| 9 | Enforce timestamp and round bounds | Implemented, coverage not exhaustive | Consensus rejects excessive future timestamps and distant future rounds. Clock skew, wall-clock rollback and multi-device drift still need extended simulation. |
| 10 | Test message loss and multi-node agreement | Implemented for a bounded scenario | Four-node lossy integration test uses 30% outbound loss and checks committed-height/hash agreement. It is not a sustained Internet-scale test. |
| 11 | Bind PoW to all consensus-relevant header fields | Partial — isolated prototype in Draft PR #312 | PoW v2 header commitment and external mining-job primitives have tests, but are not integrated into active block validation, consensus, node transport, registry, Genesis or Testnet. Issue #310 remains open. |
| 12 | Secure external-miner transport | Implemented for the reference transport | Dedicated TLS listener, bounded body/response sizes, rate limits, nonce validation and abort/deadline handling; integration tests exist. Production deployment and abuse testing remain required. |
| 13 | Ensure miner acknowledgement follows durable acceptance | Implemented in the provider/registry path | Integration tests cover durable replay acceptance failure and stale/invalid submissions. Production persistence configuration must be validated. |
| 14 | Replace predictable proposer selection with VRF | Not implemented; correctly gated | RFC 9381 TAI module and vectors exist, but consensus still uses deterministic `proposerFor`. Do not activate by wiring a VRF output into the old selector: the safety gate requires a versioned protocol design, bias resistance, fallback and restart semantics. |
| 15 | Validate post-quantum/hybrid signatures | Implemented as a verification prototype | Ed25519 + ML-DSA-65 tests and independent Bouncy Castle cross-verification exist in CI. This is not yet a full network-wide key lifecycle or migration. |
| 16 | Review EVM isolation and gas bounds | Partial, Testnet-only | Separate EVM account/state layer and gas checks exist. Mainnet parameters are intentionally absent; production fee accounting, block-level execution integration and economic approval remain gates. |
| 17 | Add trusted snapshots and pruning | Not implemented | Current sync uses bounded pages and replay from Genesis; no trusted snapshot/pruning protocol is enabled. Needs authenticated checkpoint design, rollback protection and adversarial sync tests. |
| 18 | Perform sustained distributed DoS and resource testing | Partial | Request/body/rate/mempool/sync limits and unit/integration tests exist. Distributed load, long-duration memory/CPU, connection churn and adversarial network fuzzing remain outstanding. |
| 19 | Complete wallet-to-node and payment-rail integration | Partial — Testnet wallet API exists | The browser-to-node API supports status, account, history and signed native SNN transfer on Testnet, with bounded request handling. No Mainnet wallet, bank/card rails, external payment processor, real-funds support or Visa/Mastercard compatibility is implemented. |
| 20 | Production key custody and independent security review | Not implemented | Encrypted key files and remote Witness architecture are not substitutes for deployed HSM/OS keystore, operational key ceremony, independent audit, incident response and multi-region disaster recovery. |

## Changes in this batch

- Hardened Witness v2 operation/checkpoint/result-certificate boundaries against accessor-backed objects.
- Made the lost-result-checkpoint recovery fixture fail only once, so it accurately models a transient durable-write failure and subsequent recovery.
- Hardened PeerBook constructor option validation and local-address rotation.
- Added regression tests for the above.

## CI gate

PR #350 must pass the complete test suite, CodeQL, Semgrep and OSV on its latest head. A passing CI run proves only that the configured checks passed; it does not close the remaining production gates above.

## Release decision

**Testnet / development only. Not Mainnet-ready.** Do not activate PoW commitment v2 or VRF consensus, change Genesis/economics, or accept real funds based on this review. Required before Mainnet: protocol decisions and migration plans, production signer/checkpoint deployment with atomic anti-rollback guarantees, HSM or equivalent key custody, sustained multi-node adversarial testing, and an independent security audit.

## Follow-up in this session (2026-12-19)

- Item 16: added `tests/evm-gas-bounds.test.js`, which pins the Testnet per-transaction, per-block and gas-used boundaries using only `evm/gas.js` and `evm/params.js`. Still Testnet-only; Mainnet parameters and economic approval remain gates.
- Item 17: added `security/trusted-snapshot-pruning-design.md` as a design proposal only, listed in `docs/README.md`. No snapshot or pruning code was added, so the item stays "Not implemented".
- Items 14, 19 and 20: unchanged. Their gates are protocol decisions, external integrations or organisational work, not code changes in this batch.
- Item 18: not extended. The resource test suite needs the npm dependencies, and installing them was refused by the network policy in this session, so new tests could not be run here.
- Pre-existing: `tests/guard.test.js` and other tests that import `@ethereumjs/*` fail in environments without `node_modules`.
- Item 14: added `tests/vrf-proposer-gate.test.js`. It checks that consensus does not import the VRF module, that no runtime code references a `proposerSelection` rule, and pins the current Testnet proposer outputs. The gate is now enforced by tests. VRF selection itself stays unimplemented: the protocol still needs a choice among the candidate designs in `docs/vrf-unique-leader-draft.md`, the timeout and threshold values, and the availability and agreement rule for proofs.


## Owner-selected follow-up (2026-12-19)

- VRF direction: owner selected option C (prior-block-derived seed plus deterministic ordering). This is a design choice only. No consensus wiring or Genesis change; proposer influence, withholding, reorg handling, deterministic availability and constant-time cryptography remain blockers.
- Checkpoints: owner selected a hybrid trust direction requiring both a fixed pinned trust domain and a genuinely independent operator domain. No signer identities, thresholds, freshness rules or recovery policy have been approved; snapshot import and pruning remain unimplemented and disabled.
- Wallet: owner limited scope to Testnet. Added a regression test that the public wallet API does not expose withdrawal, payment, card, bank or treasury routes.
- Added `tests/owner-selected-security-gates.test.js` to pin the recorded decisions and ensure current consensus, checkpoint and wallet gates remain inactive/narrow.
- No Genesis, Mainnet economics, current Testnet proposer behavior, snapshot import or pruning code was changed.


## Latest-head verification follow-up (2026-12-19)

Verified against PR #359 head `3e12e3f5866c5bdf59ac9ce80d185e638abeac64`:

- Push test workflow: passed. The complete test suite and independent Python V2 reference vectors passed.
- Pull-request test workflow: passed. The complete test suite and independent Python V2 reference vectors passed.
- PostgreSQL integration: passed on both Push and Pull Request runs, including the real PostgreSQL signing-ledger integration and four-primary authority quorum integration.
- Hybrid cryptography: passed on both Push and Pull Request runs, including actual Ed25519 + ML-DSA-65 signatures and independent Bouncy Castle ML-DSA-65 cross-verification.
- CodeQL JavaScript/TypeScript analysis: passed.
- Semgrep SAST: passed.
- OSV dependency vulnerability scan: passed.
- Benchmark job: **skipped**, not passed; no benchmark result is claimed.

A focused recovery regression test was added in `tests/network.test.js` for restoration when the block log is missing after an interrupted replacement, and when the replacement log is corrupt while a verified old log remains. This characterizes the existing recovery path; it does not add a new storage protocol. The test is covered by the successful complete test-suite runs above.

PR #359 remains open and Draft, based on `security/batch-20-followup`; it is not merged into `main`. These CI results do not establish independent security review, long-duration distributed resilience, production key custody, VRF readiness, trusted snapshot readiness, or Mainnet readiness.

## Latest-head verification follow-up — 2026-12-19 (PR #359)

Verified the exact PR head `d6cf9cc37bc6edd8726b52897e6f1f7fd251c3a4`:

- Push Test suite: passed, including the complete test suite and independent Python V2 reference vectors.
- Pull-request Test suite: passed, including the complete test suite and independent Python V2 reference vectors.
- Witness PostgreSQL integration: passed on Push and Pull Request, including real PostgreSQL signing-ledger and four-primary authority quorum integration jobs.
- Hybrid cryptography: passed on Push and Pull Request, including actual Ed25519 + ML-DSA-65 signatures and independent Bouncy Castle cross-verification.
- CodeQL, Semgrep and OSV: passed on the Pull Request run.
- Benchmark: skipped on both workflows; no benchmark result is claimed.

The signer production boundary remains intentionally closed. The current CLI rejects the legacy Witness v1 path by default, rejects it in production even with the compatibility flag, and permits that legacy path only with explicit opt-in under `NODE_ENV=test`. The CLI still constructs the legacy single-Witness journal path; the four-authority preflight and quorum pipeline are not wired into `ValidatorSignerJournal.signOne()` or the production CLI.

Issue #239 remains a release blocker. Passing the four-primary PostgreSQL integration job validates the tested integration fixture, not independent operator deployment or a rollback-resistant external monotonic anchor. Before production signing can be enabled, the complete reservation → fresh 3-of-4 preflight → INTENT quorum → operation-bound/idempotent key invocation → RESULT quorum → durable read-back/recovery path must be integrated into every signing and cached-signature path, with an independently administered anti-rollback anchor and crash/restore fault testing.

PR #359 remains open, Draft and unmerged. These CI results do not constitute an independent security audit or Mainnet approval.


## PoW complete-header commitment status correction — 2026-12-19

The earlier summary row for task 11 is narrowed to **Partial**. Draft PR #312 (`6165e1928c99dcdd37405bd4c93e00382aa1f9b5`) contains an isolated PoW v2 commitment and V2 external mining-job prototype. Its exact-head Pull Request CI completed successfully for Test suite, CodeQL, Semgrep and OSV. This does not close issue #310: the prototype is not wired into active block validation, consensus, node transport, mining registry, Genesis or Testnet, and it does not itself derive evidence ordering, EVM commitments, state roots, difficulty or activation height. No PoW v2 activation or V1 compatibility change is authorized here.

Issue #207 (main-branch protection and exact-head review/CI enforcement) also remains open. An attempt to read the GitHub branch-protection endpoint was denied by the connected integration, so this session cannot independently verify whether repository protection is enabled. Do not report this governance control as complete.

## State-root V2 implementation status clarification — 2026-12-19

A source re-check confirms that the opt-in V2 state-root implementation is present in this branch:
- `chain/stateroot-v2.js` commits the SNN ledger (balances, nonces, withdrawal replay IDs and faucet replay recipients), validator identity/stake/jailed status, and the EVM account root using domain-separated canonical SHA-256 commitments.
- `chain/core.js` selects V2 only when Genesis explicitly sets `stateRootVersion: 2`; V1 remains the default and V1/V2 selection conflicts are rejected.
- `tests/stateroot-v2.test.js` includes fixed empty-state/hash vectors, canonical encoding checks, component mutation and insertion-order tests.
- `tests/stateroot-v2-chain.test.js` covers missing/mismatched roots, Genesis version rejection, replay, two-node agreement, restart, real SNN/EVM transfers, and validator slashing/jailed-state commitment.

This narrows the current Issue #63 disposition: the core V2 commitment primitive and substantial chain-level regression coverage exist; the issue must not be read as meaning that no implementation exists. It remains open for protocol review, full cross-implementation vectors, broader adversarial sync/reorg testing, independent review, and an explicit activation/migration decision. This is not authorization to select V2 in current Testnet or Mainnet Genesis. The EVM component remains the project's transfer-only account root, not an Ethereum Merkle Patricia Trie commitment and not contract code/storage.

The V2 code and tests are present in the repository, but this documentation update does not claim a fresh isolated test execution in this session. The current PR #359 exact-head CI results above apply to commit `bf9738766f1e6be39394226ac5210492ed5f00e2`.


## Exact-head CI refresh — 2026-12-19 22:16 UTC

The branch advanced after the earlier verification notes. The current PR #359 head before this documentation refresh was `99197aa4bc2953ce9322be8eb231ec0f5080ea5e`. GitHub check-runs attached to that exact SHA report:

- Test suite: passed on both Push and Pull Request runs.
- Witness PostgreSQL integration: passed on both runs.
- Hybrid cryptography: passed on both runs.
- CodeQL, Semgrep OSS / Semgrep SAST, and OSV scans: passed.
- Benchmark: skipped on both runs; no performance result is claimed.

This is exact-head automated CI evidence only. It is not an independent security review, proof of independent operator deployment, production key-custody approval, or Mainnet readiness. PR #359 remains Draft and unmerged, and its base is `security/batch-20-followup`, not `main`.
