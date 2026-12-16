# SmartNode Project Completion and Release Gates

**Status:** Tracking document. This is not a readiness certification.
**Baseline reviewed:** repository default branch main at f160421713601ad0429036f2d7f97f66392d66e2, plus open pull-request metadata checked on 2026-12-16.
**Rule:** A change in an open or Draft pull request is not part of main and must not be described as deployed or active.

## 1. Release posture

The repository itself describes the wallet and node as experimental/testnet software, states that no independent security audit has been completed, and lists unresolved production gates. This register therefore does not assign a misleading overall completion percentage. A project-wide percentage would require a complete, reproducible inventory of requirements, accepted evidence, and weighted scope.

No Mainnet launch, real-value payment service, or production data-storage service is authorized by this document.

## 2. Core consensus and validator gates

- [ ] Independently review proposer selection and remove predictable selection only through an approved, versioned protocol.
- [ ] Do not wire the current VRF into production selection until constant-time/side-channel suitability, complete RFC 9381 vectors, bias resistance, grinding resistance, finalized seed generation, and independent review are demonstrated.
- [ ] Resolve validator-set admission, exit, operator identity, Sybil resistance, concentration, and real-world independence.
- [ ] Verify quorum, fork choice, locking, finality, equivocation evidence, and recovery under multi-process partitions and adversarial timing.
- [ ] Prove persistence, rollback protection, and crash recovery for validator signing state using independently administered monotonic trust anchors or an equivalently reviewed design.
- [ ] Complete multi-machine tests with independent operators, not only in-process simulations.
- [ ] Conduct an external consensus/security audit and publish remediation evidence.

## 3. Mining and work verification gates

- [ ] Keep PoW V1 behavior stable until a versioned migration and activation plan is approved.
- [ ] PoW V2 remains an inactive prototype in open PR #312; verify exact-head CI, independent review, header/state commitment derivation, target rules, downgrade handling, and multi-node compatibility before any activation proposal.
- [ ] Cross-replica mining acceptance remains distinct from local durable replay. Establish a consensus-level, reorg-safe duplicate/inclusion policy before claiming network-wide at-most-once behavior.
- [ ] Validate external miner lifecycle, authentication, resource bounds, job expiry, and stale-tip handling on independent nodes.
- [ ] Measure mining throughput and energy use on real devices and servers; do not infer network security from miner count or prototype tests.

## 4. Mobile participation gates

Open PR #314 contains an inactive MPM prototype. It is not an Android client or production mining service.

- [ ] Integrate a finalized, unpredictable, bias-resistant epoch seed and canonical candidate registry.
- [ ] Implement persistent, chain-level replay/nullifier protection across restarts, partitions, and reorgs.
- [ ] Integrate consensus-verifiable stake lifecycle and Sybil resistance.
- [ ] Define an approved, funded reward budget and atomic ledger settlement before paying participants.
- [ ] Build a native Android foreground-service client with explicit user consent and battery, memory, thermal, bandwidth, and data limits.
- [ ] Test Android 9 and current Android releases on physical low-end devices.
- [ ] Test multi-process, multi-operator, collusion, churn, and outage scenarios.
- [ ] Clearly separate lightweight mobile witness/availability work from full PoW mining and full validator duties.

## 5. Cryptography and PQC gates

Open PR #315 hardens input handling for a hybrid-signature envelope; its exact-head Test suite, CodeQL, Semgrep, and OSV runs completed successfully at the checked SHA. This does not make active consensus post-quantum secure.

- [ ] Integrate hybrid signatures into active validator signing only after protocol design, key lifecycle, compatibility, and independent review.
- [ ] Evaluate ML-KEM for authenticated peer key establishment; it is not integrated merely because ML-DSA tests exist.
- [ ] Specify wallet migration, address/key rotation, recovery, and transaction signature compatibility.
- [ ] Test key generation, storage, backup, rotation, revocation, compromise recovery, and downgrade resistance.
- [ ] Complete constant-time and side-channel review of production cryptographic paths.
- [ ] Avoid claims of post-quantum network security until all relevant signing, transport, wallet, and migration paths are addressed.

## 6. Network operations and resilience

- [ ] Complete permissionless/decentralized peer discovery and bootstrap without a mandatory central operator.
- [ ] Test distributed DoS, resource exhaustion, peer churn, clock skew, network partitions, long outages, and recovery.
- [ ] Add reproducible long-duration load tests and performance baselines.
- [ ] Establish snapshot/pruning design and verify state reconstruction against trusted commitments.
- [ ] Validate storage locking, crash consistency, backup/restore, and filesystem edge cases on supported platforms.
- [ ] Define operational monitoring, incident response, upgrade signing, and emergency procedures without granting unilateral central control.

## 7. Wallet and economic gates

- [ ] Remove or cryptographically constrain any unsigned test faucet before public-value use.
- [ ] Complete independent wallet-to-node state verification and safe remote-node trust handling.
- [ ] Decide project license and publish dependency/build provenance.
- [ ] Approve token distribution, issuance, fee bounds, validator funding, reserve, burn, and long-term sustainability through explicit owner decisions.
- [ ] Verify all economic calculations use deterministic integer arithmetic and that rewards are funded before settlement.
- [ ] Do not write Mainnet allocation or change Genesis based on illustrative numbers.

## 8. SmartNode Pay gates

The specifications are documentation only in PR #316.

- [ ] Define versioned PaymentIntent and payment state-machine schemas.
- [ ] Separate bank/card authorization, SNN transaction finality, and external settlement evidence.
- [ ] Implement replay-safe idempotency, reconciliation, refunds, reversals, disputes, and signed webhooks.
- [ ] Select target jurisdictions, assets, currency/FX providers, and custody responsibilities.
- [ ] Obtain licensed issuer/acquirer/processor partnerships and legal/compliance review.
- [ ] Conduct PCI scope assessment and independent payment security review before handling cardholder data.
- [ ] Pilot with test rails and no real funds before any live integration.

## 9. DataShield and decentralized storage gates

The specifications are documentation only in PR #316.

- [ ] Freeze the versioned encryption envelope and cryptographic test vectors.
- [ ] Complete key wrapping, recovery, rotation, revocation, and loss semantics.
- [ ] Implement authenticated chunking, manifests, client-side integrity verification, and bounded file handling.
- [ ] Specify and independently review storage challenge/proof constructions.
- [ ] Implement diversity-aware placement, repair, expiry, deletion, and retrieval.
- [ ] Test colluding providers, Sybil identities, corruption, withholding, churn, and loss of redundancy.
- [ ] Benchmark storage, bandwidth, retrieval, and encryption overhead on low-end devices.
- [ ] Approve pricing, provider funding, service-level commitments, and any SNN settlement only after measured costs.

## 10. Secure Compute gates

The specification is documentation only in PR #316.

- [ ] Select narrowly scoped workloads and a threat model per workload.
- [ ] Specify MPC collusion assumptions, homomorphic operation limits, or TEE attestation/hardware trust as applicable.
- [ ] Implement bounded task manifests, input/output controls, cancellation, verification, and signed receipts.
- [ ] Test malicious workers, result tampering, side channels, resource exhaustion, and output leakage.
- [ ] Obtain independent cryptographic and privacy review before processing sensitive data.

## 11. Pull requests checked on 2026-12-16

All listed pull requests were open and Draft when checked; none was merged.

| PR | Scope | Status at check |
|---|---|---|
| #314 | Mobile participation mining prototype | Open, Draft; exact-head Test suite, CodeQL, Semgrep, OSV successful at cacc491... |
| #315 | PQC envelope data-only input hardening | Open, Draft; exact-head Test suite, CodeQL, Semgrep, OSV successful at 299177... |
| #316 | Future Pay/DataShield/storage/compute specifications | Open, Draft; Test suite and CodeQL queued at 02e863... |
| #312 | Inactive complete-header PoW V2 prototype | Open, Draft; requires exact-head CI and protocol review |
| #311 | PoW V2 commitment specification | Open, Draft |
| #309 | Independent proposer replay-boundary tests | Open, Draft |
| #308 | Mining acceptance/finality contract | Open, Draft |

Passing CI on an isolated branch does not merge it, deploy it, or establish production readiness. Benchmark jobs marked skipped provide no performance evidence.

## 12. Completion policy

A gate is complete only when:
1. the implementation is present on the intended integration branch;
2. exact-head required CI passes;
3. relevant adversarial and multi-node tests pass;
4. the change has been reviewed for protocol compatibility and security;
5. migration and rollback behavior are documented;
6. any owner approval required for consensus, Genesis, fees, issuance, or activation is recorded.

**Current conclusion:** SmartNode remains an experimental project with substantial release gates. PR #316 adds future-service specifications only. This register is a work tracker, not a claim that the project is complete or ready for Mainnet.
