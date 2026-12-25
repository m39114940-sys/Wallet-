# SmartNode Randomized Validation & Audit v1

**Status:** design proposal and deterministic simulation only. Not wired into consensus, mempool, transaction admission, validator selection, fees, Genesis, Testnet, or Mainnet.

## Executive decision

Use randomness for (a) fair ordering/selection among already-valid eligible transactions when block capacity is constrained, (b) committee/role assignment, and (c) supplemental independent audits. Never use sampling to decide whether a transaction receives mandatory validity checks. Every full validator must deterministically validate every transaction in every proposed block and independently derive the same state transition and state commitment.

Random audit is detection-in-depth, not a validity proof and not a substitute for execution.

## 1. Separate the three planes

1. **Validity plane (mandatory):** signature and chain/domain checks; nonce and replay protection; balance and fee arithmetic; duplicate/double-spend prevention; deterministic execution; resource/gas limits; state-root verification. Invalid transactions are rejected regardless of committee or audit result.
2. **Ordering/inclusion plane (fairness):** candidate transactions are admitted under deterministic resource limits, committed into a canonical candidate-set root, then ordered using an unbiased, publicly verifiable randomness output. Preserve per-account nonce dependencies. Carry eligible deferred transactions forward with age/priority protection.
3. **Consensus/audit plane:** a BFT committee certifies the block/state commitment. A separately selected audit committee checks committed inclusion/exclusion evidence, deterministic execution proofs/replay, and suspicious patterns. Auditors cannot override validity or finality.

## 2. Candidate-set and randomness protocol

A safe future protocol must specify all of the following before implementation:

- Multiple independent ingress relays issue signed receipts containing transaction hash, chain ID, relay sequence/epoch, and bounded receipt-time evidence. A receipt proves receipt, not validity, ordering entitlement, or inclusion.
- Define a fixed admission cutoff and deterministic eligibility rules. Deduplicate by transaction hash and sender/nonce; reject expired, underpriced (if applicable), malformed, or resource-over-limit entries with a reason code.
- Commit to the complete eligible candidate set using a canonical Merkle root before the randomness output for that selection round is knowable.
- Obtain randomness from a threshold beacon with verifiable output and explicit threshold, key rotation, domain separation, epoch binding, and a defined abort/recovery path. A proposer-controlled timestamp, local PRNG, block hash that proposer can grind, or a single validator's VRF output is not an unbiased shared beacon.
- Derive each transaction's priority as a domain-separated hash of beacon output, epoch, candidate-set root, and transaction hash. Resolve ties deterministically.
- Apply account nonce dependencies and resource limits after priority assignment. Prevent a later nonce from bypassing an earlier valid nonce from the same account.
- If the beacon is unavailable or fails verification, do not silently fall back to weak randomness. Keep the round pending and use a pre-specified safe recovery path that cannot be chosen opportunistically by the proposer.
- Publish enough evidence for every node to reproduce the candidate set, priorities, and inclusion decision.

**Important limitation:** A verifiable random function (VRF) proves that a key generated an output for an input; it does not by itself create a bias-resistant shared randomness beacon. Committee election and shared transaction-order randomness are separate protocol components.

## 3. Anti-censorship and queue fairness

- Receipts should be accepted by multiple independently operated ingress relays; a single relay must not be the only route.
- Define a bounded receipt window and a deterministic age/anti-starvation rule. Randomness must not repeatedly push the same valid transaction to the back of the queue.
- If capacity is insufficient, carry transactions forward and publish explicit exclusion/defer reasons. A proposer cannot omit a transaction silently.
- Compare receipt evidence, candidate-set root, selected order, block resource budget, and final block. Auditors flag unexplained omission or reordering.
- Do not punish a proposer solely because a transaction was not included: prove eligibility, timely receipt, available capacity, and violation of the deterministic ordering rule first.
- Prevent Sybil flooding through per-peer and network-wide rate limits, byte/compute quotas, duplicate suppression, admission costs calibrated to resources, and bounded mempool memory. Do not use account count as a trust metric.

## 4. Committee selection and BFT safety

- Select proposers, consensus voters, and auditors as distinct roles where feasible; use domain-separated inputs and independently verifiable eligibility proofs.
- A VRF-based private eligibility proof may hide a participant until it acts, but selection weight must be tied to an explicit eligibility/stake/identity model. Many keys controlled by one operator remain one correlated failure domain.
- Define operator-level concentration limits and disclose measurable decentralization assumptions. Cryptographic pseudonyms do not prove independent ownership.
- For a classical partially synchronous BFT committee of n=3f+1, a 2f+1 commit quorum tolerates up to f Byzantine members under the protocol's assumptions. Examples: 4 members -> 3 votes tolerates 1; 7 -> 5 tolerates 2. These are illustrations, not selected SmartNode parameters.
- A missing quorum means no finality. Never lower the quorum dynamically to keep producing blocks.
- Enforce one vote per validator/height/round/step, lock rules, anti-equivocation evidence, authenticated membership, epoch transitions, and replay/domain separation.
- Do not reward duplicate signatures or repeated submission of the same work receipt.

## 5. Audit policy

Audit sampling is supplemental. A sample can find faults but cannot prove all unsampled transactions correct.

- Sample both included transactions and eligible-but-deferred transactions.
- Stratify risk review by protocol signals (invalid-proof attempts, nonce conflicts, unusual resource use, contract execution anomalies, repeated proposer omissions), not by transfer amount alone.
- Use a secret-until-commit audit assignment where feasible, then publish verifiable selection evidence and audit results.
- Auditors should be independent from the proposer and should not certify their own work.
- Keep reproducible evidence: candidate-set root, beacon proof, transaction proof, execution result/state commitment, inclusion/defer reason, auditor assignment proof, and signed finding.
- False-positive findings require independent confirmation. Slash only objective, protocol-verifiable misconduct such as conflicting signed votes or provable censorship-rule violation; do not slash for mere suspicion or network delay.
- Sampling rate is a risk/cost parameter, not a security guarantee. Set it only after measuring workload, detection targets, adversarial assumptions, and audit cost.

For a uniform sample without replacement, the probability of detecting at least one bad item among M items with B bad items and sample size s is:

P(detect) = 1 - C(M-B,s) / C(M,s).

For M=100, B=5, s=45, this is approximately 95.38%. For B=1, it is 45%. The latter illustrates why sampling cannot replace full deterministic validation.

## 6. Fee and reward invariants

- Do not pay validators a percentage of transfer value. Large transfers must not earn a proposer or auditor more than equally costly small transfers.
- Prefer resource-based fees: measured deterministic resource units (bytes, signature checks, execution/gas units) multiplied by a versioned unit price, bounded by minimum and maximum fee parameters. Congestion adjustments must be deterministic and bounded.
- The prior 0.01% value-based fee suggestion is not adopted as the final rule in this proposal; it creates a wealth-size incentive unrelated to actual work.
- The 97% validator / 2% burn / 1% operations split is an economic simulation assumption only, not activated by this specification. The exact internal allocation and fixed SNN reward per eligible work unit remain open.
- No security reserve, deficit reimbursement, debt, or unbounded issuance is introduced. If fee revenue is insufficient, do not create liabilities or reduce mandatory validation/quorum. Report unpaid optional reward eligibility and model validator-exit risk before any launch decision.
- Reward unique, objectively verifiable work receipts only. Separate consensus duties from optional audit tasks; prevent double counting across roles and epochs.

## 7. Threat model and mitigations

| Threat | Required mitigation | Residual issue |
|---|---|---|
| Proposer grinds randomness | Commit candidate set first; threshold beacon; domain separation | Beacon threshold/key compromise remains |
| Validator coalition biases beacon | Distributed key generation, threshold and operator diversity, public proofs | Correlated operators can still collude |
| Sybil identities | Eligibility weight, rate limits, operator concentration analysis | Real-world ownership independence is hard to prove |
| Large-transfer favoritism | Value-independent priority and reward; public inclusion proofs | Resource-heavy transactions legitimately cost more |
| Small-transfer starvation | Age/anti-starvation rule and deferred queue audit | Must test under sustained overload |
| Selective censorship | Multi-relay receipts and deterministic omission evidence | Receipt quorum and timing need calibration |
| Audit committee collusion | Independent random assignment, evidence publication, cross-audits | Audit is probabilistic |
| Mempool DoS | Per-peer/global quotas, bounded memory, duplicate suppression | Distributed botnets remain possible |
| Network partition | BFT safety; stop finality without quorum | Liveness pauses during partition |
| Key theft/equivocation | Hardware/system key protection, epoch keys, slashing evidence | Endpoint compromise remains |
| Software consensus bug | Independent implementations, differential tests, external audit | Shared-specification bugs remain |
| Quantum-capable adversary | Crypto agility and reviewed PQ/hybrid migration plan | Existing Ed25519/ECVRF are not post-quantum |

## 8. Required implementation gates

Do not wire this proposal into production paths until all gates pass:

1. Freeze candidate-set canonicalization and transaction eligibility rules.
2. Specify threshold beacon construction, DKG, threshold, rotation, outage recovery, and bias analysis.
3. Specify exact BFT protocol, membership transitions, quorum, lock/timeout behavior, and fault assumptions.
4. Define signed relay receipts and anti-censorship evidence without trusting wall-clock timestamps alone.
5. Define queue ageing, nonce dependencies, resource accounting, and mempool DoS budgets.
6. Define audit assignment, evidence format, false-positive process, and objective slashing predicates.
7. Define work-receipt uniqueness and fee/reward settlement without duplicate payment.
8. Run adversarial simulations for grinding, censorship, correlated validators, partitions, Sybil flooding, queue starvation, and low-fee validator exit.
9. Conduct independent cryptographic and protocol review.
10. Only then propose a separately approved implementation change. No Genesis, Testnet, Mainnet, fee, issuance, or consensus activation is authorized here.

## 9. Simulation artifact

The accompanying script `scripts/simulate-randomized-validation-audit.mjs` runs a reproducible toy simulation. It measures value-neutral first-block selection, inclusion uniqueness, illustrative 7-member/5-vote committee quorum, and audit-sample detection. Its assumptions and limitations are recorded in `docs/consensus/randomized-validation-audit-simulation-report.md`.

**Non-goals:** this proposal does not claim production readiness, cryptographic security, censorship resistance, or post-quantum security. It does not change runtime consensus or economic code.
