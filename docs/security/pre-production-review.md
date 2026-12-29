# Pre-production review

This document is the review an auditor and the owner read before launch. It lists the closed P0 and P1 items with their proof, the open risks, the limits of the evidence, and the launch checklist.

## 1. Closed P0 and P1 items

| Batch | Item | PR | Merge commit on `main` | Test that proves it | Doc that describes it |
|---|---|---|---|---|---|
| B15 | Signer Witness production boundary | #488 | `150395da` | `tests/production-signer-boundary.test.js` | `docs/security/b15-signer-witness-production.md` |
| B16 | Unified transaction lifecycle with idempotent execution | #489 | `144381ac` | `tests/tx-lifecycle-b16.test.js` | `docs/security/b16-tx-lifecycle.md` |
| B17 | Consensus safety and finality checkpoints | #490 | `0cd29e2b` | `tests/b17-consensus-safety.test.js` | `docs/security/b17-consensus-safety.md` |
| B18 | Storage crash recovery and consistency | #512 | `6c2f695b` | `tests/b18-storage-recovery.test.js` | `docs/security/b18-storage-recovery.md` |
| B19 | Unified fee model with holds and refunds | #513 | `a466a731` | `tests/b19-fee-model.test.js` | `docs/security/b19-fee-model.md` |
| B20 | Hybrid crypto coverage, downgrade resistance and key rotation | #515 | `74f7bc9f` | `tests/b20-hybrid-coverage.test.js` | `docs/security/b20-hybrid-coverage.md` |
| B21 | Signer safety and state equivalence after outage | #518 | `0958e487` | `tests/b21-signer-safety-state-equivalence.test.js` | `docs/security/b21-signer-safety.md` |
| B22 | Stress and DDoS resilience | #519 | `7be6705a` | `tests/b22-stress-ddos.test.js` | `docs/security/b22-stress-ddos.md` |
| B23 | Phone mining end to end | #521 | `32092bb4` | `tests/b23-mobile-mining.test.js` | `docs/security/b23-mobile-mining.md` |
| B24 | Adversarial audit and fixes | #525 | `1eac3a6c` | `tests/b24-adversarial-audit.test.js` (where present) | `docs/security/b24-adversarial-audit.md` |
| B25 | Close residual risks from B24 | #527 | `02650145` | `tests/b25-residual-risks.test.js` (where present) | `docs/security/b25-residual-risks.md` |
| B26 | Distributed P2P mining, miner identity and reward safety | #528 | `042c19d4` | `tests/b26-p2p-mining.test.js` | `docs/security/b26-p2p-mining.md` |
| B27 | Phone resource supervisor, Android adapter and 100-node stress | #529 | `688014fa` | `tests/b27-phone-resources.test.js`, `tests/b27-stress.test.js` | `docs/security/b27-phone-resources.md` |
| B28 | Reward security, mining quotas and crash-safe payout ledger | #530 | `277da66d` | `tests/b28-reward-security.test.js` | `docs/security/b28-reward-security.md` |
| B29 | Graded stress and scale harness | #537 | `16e1d178` | `tests/b29-stress-scale.test.js` | `docs/security/b29-stress-scale.md` |
| B31 | Hybrid Ed25519 + ML-DSA-65 signing and PKCS#11 key provider | #554 | in review | `tests/b31-pqc-signing-hsm.test.js` | `docs/security/b31-pqc-signing-hsm.md` |
| B65 | Owner-key threshold bypass (duplicate signer identity keyed on signerId label) | branch b65-existing-code-audit | merged (#723) | `tests/security/owner-duplicate-key-bypass.test.js` | `docs/AUDIT-2026-12-29-b65.md` |
| B66 | Owner-key `signedAt` consensus time + backup manifest path traversal | branch b66-hardening-signedat-backup | pending PR | `tests/security/owner-signedat-consensus-time.test.js`, `tests/security/backup-manifest-path-traversal.test.js` | `docs/AUDIT-2026-12-29-b65.md` (B66 update) |
| B67 | P0 remaining review (witness lifecycle, tx lifecycle, consensus/checkpoints, storage, jsonrpc/p2p) | branch b67-p0-witness-lifecycle-audit | pending PR | focused existing tests (no new regression tests; no confirmed P0/P1) | `docs/AUDIT-2026-12-29-b67.md` |
| B68 | P0 crypto hardening first batch (inventory + threat model) | branch b68-crypto-p0-hardening | pending PR | full npm test (review-only, no new code fixes) | `docs/AUDIT-2026-12-29-b68.md`, `security/threat-model.md` |

## 2. Open risks

- ML-DSA signing exists behind `node/hybrid-signer.js`; the pure-JS implementation is not audited for side channels or timing.
- The PKCS#11 provider is exercised against a fake in-memory module. No real HSM hardware is validated, and the module ABI assumptions are unverified on hardware.
- Real Android 9 device evidence is open (#373).
- Real Android adapters and a real device fleet are not validated.
- Final Genesis and the validator cost model are owner decisions and are not set.
- The privacy and shielded ledger is design only and needs an independent crypto audit.
- The 7% burn proposal has no independent simulation.

## 3. What the evidence covers and what it does not
The stress harness in `node/stress-scale.js` runs in one process. It uses real `HybridPeerTransport` code paths. It does not exercise a real network cluster. The state root it compares is a digest of the accepted share set and the ledger count. It is not a full chain state root.

## 4. Mainnet status

Mainnet is not authorized.
Genesis is unchanged. No economic number changed.

## 5. Launch checklist

The owner approvals still missing are:

- An independent security audit.
- Four independent operational authorities.
- The owner's explicit approval.

## 6. Batch B32 notes (mining reward security and phone resource gating, Phase A)

- Reward ledger and audit trail saves are now fail-closed: a failed save reverts the in-memory change and throws.
- Production mining cannot start without a trusted resource adapter; default device values are not evidence.
- Nonce range uniqueness rules documented; overlapping ranges and work reuse are rejected, disjoint ranges remain valid.
- Share accept and reward payout path reviewed; residual risks: submission store still swallows write errors, and `job.used` is set before queue drain.
- CI flake `tests/long-outage-load.test.js` (issue #541) is not closed; not reproduced on Node 24 and not changed.
- Mainnet remains unauthorized. Genesis, economics, consensus rules and activation gates unchanged.

## B33: Android resource adapter and adaptive mining (Phase B)

- Real Android adapter reads battery, thermal, memory, CPU, process limits; degrades to unavailable.
- Adaptive policy: continue/throttle/pause/resume with hysteresis.
- Production gate unchanged: defaults never authorize mining.
- CI flake #541 addressed via seeded PRNG and condition waits.
