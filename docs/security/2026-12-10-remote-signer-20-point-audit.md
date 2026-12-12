# Remote signer and witness integration: 20-point engineering audit

**Date:** 2026-12-10  
**Target:** `work/reconcile-pqc-remote-signer-2026-12-10`  
**Scope:** source-level audit only. No production activation, no Mainnet changes, and no claim that this document replaces executable tests or an independent review.

This audit records twenty separately checked engineering areas. "Implemented" means the repository contains the described local control; it does not imply distributed or production guarantees.

## Twenty completed audit work items

| # | Work item | Finding |
|---:|---|---|
| 1 | CLI argument allowlist | Implemented: unknown and duplicate options are rejected before key material is opened. |
| 2 | Signer client certificate allowlist | Implemented: at least one unique lowercase SHA-256 client fingerprint is required. |
| 3 | Genesis validator identity binding | Implemented: signer startup validates the selected validator identity against Genesis and its configured TLS fingerprint. |
| 4 | Startup input file handling | Implemented: Genesis, key, CA and identity inputs use regular-file checks and bounded descriptor reads. |
| 5 | Signer data-directory protection | Implemented: private owned directory, restrictive permissions, and unsafe symlink/writable-ancestor checks are enforced. |
| 6 | Single-process journal lock | Implemented: exclusive lock creation, durable initialization, and conservative stale-lock handling are present. |
| 7 | Journal durability ordering | Implemented locally: journal writes use fsync and directory synchronization around durable replacement. |
| 8 | Anti-equivocation preimage validation | Implemented: journal validates exact consensus proposal/vote envelopes and derives the signed message itself. |
| 9 | Intent-before-signing | Implemented locally: durable signing intent is recorded before key use; this is not an atomic transaction with an external witness. |
| 10 | Signer history authentication | Implemented: challenge-bound authenticated history requests are exposed through the remote signer protocol. |
| 11 | History pagination consistency | Implemented: snapshot cursor handling detects a changed snapshot rather than silently mixing generations. |
| 12 | History completeness semantics | Documented: partial, stale, unavailable, or ambiguous history must halt reconciliation; completeness alone is not freshness. |
| 13 | Witness identity schema | Implemented: chain ID, validator public key, and signer-instance ID are strictly validated. |
| 14 | Witness client authorization | Implemented: verified TLS peer fingerprint is mapped to explicit identity tuples; HTTP headers/body cannot assert the peer identity. |
| 15 | First enrollment authorization | Partially implemented: service requires an authorization callback and create-if-absent semantics; no real operator ceremony is supplied. |
| 16 | Witness generation CAS | Implemented in service logic: one-generation compare-and-set rejects stale generation/digest updates. |
| 17 | Lost-response retry | Implemented in service logic: exact retry returns the prior receipt without incrementing twice. |
| 18 | Backend durability/linearizability | Updated after audit: an isolated single-process WAL prototype now provides checksummed append, fsync-before-publish, deterministic replay, torn-tail truncation, corruption rejection and an exclusive process lock. It is not a replicated backend; multi-host linearizability, snapshots, external anti-rollback and failover remain unproven. |
| 19 | Witness HTTPS transport | Implemented: TLS 1.3 mTLS, strict JSON duplicate-key rejection, bounded request/response sizes, timeouts and route allowlisting. |
| 20 | Signer startup witness gate | **Not implemented**: `signer-cli.js` constructs the local journal and signer service, then calls `server.listen`; it does not instantiate a witness client or reconcile chain state, node safety journal, signer history and fresh quorum evidence first. |

## Critical conclusions

1. The local signer journal has meaningful crash and anti-equivocation controls, but it is not protected from an attacker who can restore both the journal and all local state to an older snapshot. No external anti-rollback anchor is integrated.
2. The Witness service receipt ID remains a deterministic SHA-256 digest, not a digital signature, quorum certificate, or proof of freshness. Separately, the experimental CometBFT commit-proof verifier checks one header/commit against a caller-supplied static validator set; the two artifacts must not be conflated.
3. The service tests use an in-memory backend. The new checksummed WALs provide local single-process persistence prototypes, but neither is a replicated linearizable backend, snapshot/state-transfer system, or external rollback anchor.
4. A real four-node localhost CometBFT P2P integration test and an opt-in experimental ABCI application now exist. The test demonstrates convergence, continued commits with three of four equal-power validators, and no height advancement with only two of four. All nodes run in one test process on one host with disposable identities; this is not an independent-operator or multi-host deployment. The commit-proof helper verifies a static, out-of-band validator set and explicitly rejects validator-set transitions. Trusted validator-set bootstrap, transition verification, and production proof distribution remain absent.
5. The Witness HTTPS transport is a server adapter. It does not make the Witness service decentralized and is not wired into remote signer startup. The Node LightBlock verifier is a separate fail-closed wrapper around upstream WASM and is also not wired into the signer provider.
6. A Witness ownership epoch alone cannot fence an old process that still holds an exportable private key. Automatic takeover must remain disabled until the signing-key boundary enforces fencing.
7. Local signer startup reconciliation orchestration is now implemented and the CLI refuses to listen without a reconciled receipt. However, CLI integration tests use a test-only deterministic provider. No production adapter currently extracts authenticated replay-verified chain/node snapshots and independently verifies a fresh quorum certificate against a pinned, versioned Witness validator set. Therefore production quorum-backed startup remains blocked.

## Next implementation batch — ordered, independently reviewable cards

1. Specify the witness ABCI command schema and canonical deterministic encoding.
2. Build a disposable four-node CometBFT local test network, isolated from SmartNode consensus.
3. Implement deterministic application state transitions for enrollment, advance, revoke and ownership epoch.
4. Define authenticated enrollment and dual-control authorization without embedding operator secrets in the repository.
5. Define validator-set bootstrap and safe membership-change ceremony for the witness group.
6. Implement signer-side commit-proof verification against a pinned, versioned witness validator set.
7. Reject stale heights, wrong chain IDs, wrong application hashes, invalid signatures and conflicting commit proofs.
8. Define durable application snapshots, WAL recovery, fsync and verified state transfer.
9. Test restore of an older snapshot and require an external checkpoint/anchor before it can authorize signing.
10. Define an atomic write-order/recovery protocol across signer intent, witness CAS, signature result and response delivery.
11. Add witness configuration parsing and explicit fail-closed startup mode to the signer CLI.
12. Reconcile chain replay, node safety journal, signer history, witness generation and trusted chain tip before opening the listener.
13. Bind reconciliation receipts to all source generations and invalidate them on any source/configuration change.
14. Add crash injection at every persistence and network boundary.
15. Add partition, delayed-message, equivocation, one-node outage and two-node outage tests.
16. Define a key-custody fencing mechanism; do not rely on witness metadata to revoke a copied software key.
17. Define certificate issuance, rotation, expiry, revocation and trust-root recovery.
18. Define operator backup/restore, disk-full, monitoring, alerting and incident runbooks.
19. Run exact-head full CI and dedicated witness fault-injection suites after implementation.
20. Obtain independent review of CometBFT configuration, deterministic application, proof verification and signer integration.

## Follow-up implementation evidence — 2026-12-10\n\n- Added `witness/durable_store.go`: append-only framed WAL with SHA-256 checksums, fsync-before-state-publication, deterministic replay, safe truncation of an incomplete final frame, fail-closed handling of complete corrupt frames, restrictive permissions, and an exclusive lock file.\n- Added `witness/durable_store_test.go`: persistence/replay, torn-tail recovery, complete-frame corruption, rejected-command non-persistence, single-process lock, and retry growth checks.\n- Added deterministic state-machine tests for insertion-order-independent app hashes and caller-mutation isolation.\n- These tests are authored but are not claimed to have passed until GitHub Actions reports a successful exact-head run. The WAL does not implement snapshots, compaction, state transfer, multi-host consensus, or external anti-rollback.\n\n## Explicit non-changes

No SmartNode consensus, Genesis, validator roster/weights/quorum, chain ID, token economics, fees, EVM activation, VRF, PQC activation, block limits, real funds, Testnet launch, or Mainnet launch parameters were changed or approved by this audit.


## Follow-up source correction — 2026-12-11

A targeted review of the experimental ABCI replay path found that `StageBlock` accepted an exact replay of an already committed block, but `CommitPending` then rejected the paired ABCI `Commit` because no in-memory pending candidate existed. The replay response also omitted the previously committed transaction results. This could make a deterministic CometBFT replay fail despite the block already being durable.

The follow-up implementation on the PR #185 branch now:
- retains the last committed block's previous app hash and deterministic transaction results during WAL replay and normal commits;
- returns those exact results for an identical committed-height replay;
- permits one no-op `CommitPending` acknowledgement only when preceded by that exact committed-block replay;
- continues to reject a conflicting same-height block and an unpaired/duplicate Commit;
- adds a BlockStore regression test and an ABCI adapter regression test covering replay after durable commit.

The source change is committed, but the new exact-head Go test/vet/race results must be observed before this correction is considered verified. It does not change the production runtime selection or close any distributed Witness, signer-proof, anti-rollback, key-custody, or independent-review blocker.


## Follow-up source correction — 2026-12-11: startup reconciliation gate

The earlier point 20 describes the pre-gate source state and is superseded by the implementation now present on PR #185:

- `node/signer-cli.js` requires `--startup-reconciliation-module`, constructs the provider, reconciles chain replay, node safety state, and complete signer history, and opens the HTTPS listener only after a reconciled receipt explicitly permits signing.
- `node/signer-startup-reconciliation.js` validates identities, Genesis binding, complete source snapshots, record digests, signer signatures, committed-tip consistency, nonce-bound Witness proof fields, proof verification, and source re-reads. Failure is closed.
- `docs/security/signer-startup-reconciliation-provider-v1.md` defines the adapter contract and explicitly states that no production adapter is supplied.
- CLI integration tests use a test-only deterministic provider. They do not establish production Witness quorum security.

**Updated status:** the local startup gate orchestration is implemented and CI-covered; production reconciliation remains unavailable until an independently trusted adapter verifies a fresh quorum certificate against a pinned, versioned Witness validator set and obtains replay-verified chain/node snapshots. This does not close the distributed Witness, anti-rollback, HSM/key-fencing, or independent-review blockers. The PR remains Draft pending all release gates.
