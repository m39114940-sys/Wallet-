# SmartNode Validator Trust, Reputation, Staking and Rewards
**Protocol design:** draft v0.1  
**Activation:** disabled. This document changes no Genesis, consensus, balances, emissions, or Mainnet parameters.

## 1. Security principles

This design defines one auditable lifecycle for validator admission, reputation, trust tiers, stake, rewards, penalties, suspension, exit, and appeals. It supports the proposed hybrid architecture: four fixed operators plus four network-selected validators per operation, with future expansion only through governance.

Mandatory invariants:

1. Reputation is not money: it cannot be bought, transferred, delegated, or created by depositing SNN.
2. Stake is not reputation: a large bond cannot erase bad behavior, buy an independent-operator tier, or bypass admission.
3. Neither score nor stake alone grants authority. Admission also requires identity, key control, signer safety, operational checks, and configured bond.
4. Every validating node derives identical scores, stake snapshots, reward points, penalties, and eligibility from finalized evidence and a versioned policy.
5. Policy changes activate at a future finalized epoch/height. Duties are evaluated under the policy active when assigned.
6. Missing, stale, contradictory, or unverifiable evidence cannot increase score, unlock stake, release rewards, or restore eligibility.
7. Reputation never multiplies stake voting power or quorum weight. It controls eligibility/trust tier only.
8. No Mainnet activation. Numeric parameters remain unset until owner approval, simulation, threat review, and migration tests.

## 2. Validator identity and operator separation

A validator record binds:
- chain ID and validator public key;
- stable validator ID derived from that key;
- operator/controller identity reference;
- signer instance identity and current fencing epoch;
- endpoint and TLS identity where applicable;
- declared infrastructure domain (host, cloud/provider, region);
- admission policy version, evidence references, status, stake positions, reputation snapshot, and audit sequence.

Multiple keys controlled by one operator are not independent operators. Diversity limits must be evaluated against operator/controller identity and infrastructure attestations, not just public keys. A self-declared operator name or multiple wallets is not proof of independent control.

## 3. Admission lifecycle

States: Candidate → Probation → Active → Restricted / Jailed → Exiting → Exited; Revoked is a terminal governance/security state.

Admission requires:
1. Domain-separated proof of possession of the validator key.
2. Binding to one canonical chain ID and operator identity.
3. Successful signer fencing and anti-rollback enrollment. A signer that can bypass its current ownership epoch cannot become Active.
4. A finalized locked bond not already committed elsewhere.
5. Protocol-version, security, connectivity, and clock checks.
6. Probation with a minimum number of actually assigned duties. Unassigned time is not a successful duty.
7. Operator and infrastructure concentration checks.

Phones and servers must meet the same key-protection, uptime, storage-integrity, network-reachability, and update-safety profile. A phone that cannot meet the full validator profile may operate as a relay/light client, but must not receive a weaker consensus-security standard.

## 4. Reputation model

### 4.1 Score and evidence

Use an integer score from 0 to 10,000 basis points. Floating-point arithmetic is forbidden in consensus calculations. Recompute at deterministic epoch boundaries from finalized records only.

Proposed score dimensions (weights are draft proposals, not activated rules):

| Dimension | Proposed weight | Evidence |
|---|---:|---|
| Assigned-duty participation | 25% | Timely responses to duties actually assigned |
| Correctness and consensus safety | 30% | Valid votes/proposals, correct state verification, no conflicting signatures |
| Availability / service reliability | 15% | Reachability and successful assigned duties |
| Operational security | 15% | Current signer fencing, key-rotation and vulnerability-response compliance |
| Incident handling | 10% | Verifiable response to alerts and recovery drills |
| Sustained tenure | 5% | Consecutive fault-free service, capped so age cannot dominate |

The weights must be versioned and approved before use. Every dimension publishes its numerator, denominator, observation window, and missing-data behavior. A zero-incident window is neutral for incident-handling rather than a penalty; a nonzero incident count is scored from timely verified responses. One event is counted once; retries do not create extra positive points.

### 4.2 Anti-gaming rules

Do not use likes, social endorsements, token holdings, follower counts, self-reported uptime, or paid ratings. Validators cannot raise one another's consensus-critical score through unverified endorsements. Community reports may open an investigation, but only objectively verifiable evidence changes consensus reputation or triggers slashing. An unproven report is not a conviction.

### 4.3 Decay and recovery

- Use a rolling observation window so old successful work cannot permanently hide recent poor performance.
- Proven safety violations create a policy-defined penalty and may independently trigger jail/slashing.
- Ordinary missed duties reduce only the relevant participation/reliability component; they do not burn stake.
- Recovery requires fresh successful assigned duties over a defined probation window; score cannot be bought back.
- Too few assigned duties or too few independently recorded security checks means insufficient evidence, not a perfect score.

### 4.4 Trust tiers

| Tier | Meaning | Eligibility |
|---|---|---|
| Candidate | Identity/checks submitted | No consensus duty |
| Probationary | Basic checks passed | Restricted test duties |
| Trusted | Sustained valid service and current security posture | Ordinary network committee eligibility |
| Senior | Long, independently evidenced record | Expanded duty classes and review roles |
| Independent Operator | Separate control and infrastructure plus senior performance | May qualify for independent authority seats under governance |

Tier thresholds, minimum tenure, sample size, and probation exposure are parameters, not hard-coded assumptions. Promotion requires every gate, not just a score threshold. Demotion is automatic only for deterministic evidence; ambiguous allegations require review.

Independent Operator is not a purchasable badge or an age award. Promotion requires separately verified controller identity, independent infrastructure, independent backup domain, conflict-of-interest disclosure, and a successful failover/recovery exercise, in addition to the senior-performance and signer-security gates. It does not exempt the operator from quorum or evidence rules.

## 5. Stake and delegation

### 5.1 Stake positions

Each bond is a distinct immutable position containing owner/delegator, validator ID, integer micro-SNN amount, lock start, activation epoch, unbond request/release epoch, policy version, reward destination, slash status, and pending-evidence reference.

No floating-point amounts, negative stake, or duplicate counting across validators/chains.

### 5.2 Effective stake and concentration

- Only finalized, locked, non-exiting stake contributes to effective stake.
- Pending deposits do not change a committee already selected for an operation.
- Exiting stake remains in the snapshot for duties already assigned.
- Apply the existing validator weight cap (maxShareBps) and operator-level concentration caps. A per-public-key cap alone is insufficient.
- Reputation never multiplies effective stake.
- Delegation does not transfer validator identity, governance control, or reputation to a delegator.

Minimum bond, maximum effective stake, delegation limits, and operator caps require simulation and owner approval; do not guess them into Genesis.

### 5.3 Unbonding

Unbonding is a finalized state transition:
1. Validator requests exit and stops receiving new duties after a deterministic boundary.
2. Existing duties and pending evidence remain slashable.
3. Stake enters an epoch-based unbonding queue.
4. Release is calculated from finalized chain height/epoch, not local wall time.
5. Release is blocked while valid slash evidence is pending or the chain is in a defined safety halt.
6. After the configured delay and evidence window, the remainder becomes withdrawable.

A validator cannot evade a known violation by exiting, changing keys, or transferring stake.

## 6. Rewards

### 6.1 Funding

The existing economic proposal describes a candidate split: 85% validator/miner pool, 10% treasury, 5% burn. This document preserves it as a proposal only; it does not activate it. The split between PoW miners and PoS validators remains unresolved.

No issuance until the owner approves the supply cap, issuance schedule, and reward budget. Never mint implicitly when fee revenue is insufficient.

### 6.2 Duty-based earning

Rewards are earned for valid work, not merely for holding stake or having a high reputation score:
- valid proposer duty;
- valid prevote/precommit or equivalent assigned consensus duty;
- valid availability/committee duty explicitly assigned by protocol;
- independently verified security work only through a separately funded bounty program.

Each duty has a deterministic reward-point weight in a versioned policy. A duty earns points once, after finalization. Invalid, late, missing, or duplicate submissions earn no positive points.

Proposed epoch formula:

validator_share = distributable_validator_pool × validator_earned_points / total_earned_points

If total points are zero, the pool remains unallocated/rolls forward under a separately approved rule; it is not redistributed to inactive validators. Rounding remainders must be assigned deterministically (e.g. canonical validator-ID order with a specified micro-unit rule).

Stake may determine eligibility and capped consensus weight, but must not be the sole reward multiplier. Rewards track useful work, not passive capital.

### 6.3 Maturity and replay protection

Rewards begin as Pending. They become claimable only after the earning epoch is finalized, the evidence/challenge window closes, applicable slash holds clear, and the reward calculation/policy hash verifies.

A deterministic unique claim key is required: (chainId, epoch, validatorId, dutyId, rewardPolicyVersion). The state transition atomically marks it paid and updates balances. Reorgs, retries, or duplicate identities cannot pay twice. Do not confiscate unrelated past rewards for future misconduct.

## 7. Penalties, slashing, and collusion

### A. Operational failure
Examples: missed heartbeat, offline phone, delayed response, temporary network loss.
- No reward for missed duties.
- Reduce only the applicable participation/reliability score.
- Apply bounded temporary restriction only after repeated attributable failures.
- No stake burn for ordinary downtime.

### B. Objective protocol fault
Examples: conflicting votes/proposals for the same height/round, incompatible finality messages, or cryptographically proven authorization of an invalid state transition.
- Verify evidence against exact chain, height, round, and validator key.
- Jail/suspend according to the safety policy.
- Apply a predeclared slash; never choose a percentage after seeing the offender.
- Preserve evidence and an auditable receipt.
- Allow appeal for malformed/misattributed evidence or protocol defects, without allowing signing during review.

### C. Coordinated/systemic attack
Examples: fixed and network committee collusion, hidden shared operator control, or coordinated conflicting certificates.
- Analyze operator identity, infrastructure, signer ownership, and correlated evidence.
- Apply correlation-aware penalties only when a slashable coordinated offense is proven.
- Do not slash innocent validators merely for sharing a host/provider or committee.
- Freeze only affected stake/reward portions while evidence is evaluated.
- Trigger the network safety procedure if quorum integrity/finality is compromised.

The existing 5% Testnet double-sign slash is a legacy rule, not final economics. Reconcile it through a versioned migration; do not silently change its meaning or apply it to Mainnet.

## 8. Four-plus-four committee model

For the proposed dual committee:
- Fixed group: four separately governed operators, requiring 3-of-4.
- Network group: four deterministically selected eligible validators, requiring 3-of-4.
- Both quorums must independently pass; pooled 6-of-8 is invalid.
- Enforce distinct operator/controller identities across groups where the independence policy requires it, in addition to distinct authority IDs, key IDs, and public keys.
- Bind the same selected membership to INTENT and SIGNATURE_RESULT for one operation.
- Selection uses finalized non-grindable operation context, pinned verifiable randomness, and a finalized registry snapshot. No fallback randomness or reroll after beacon failure/withholding.
- Stake and trust tier may define eligibility and bounded sampling weights only under a published policy. Reputation never silently changes quorum thresholds.

Expansion to seven network members or a larger fixed-operator pool requires a new policy version and exhaustive collusion/fault simulation. Specify its quorum before activation; do not pool thresholds.

## 9. Proposed 15,000,000 SNN security reserve

The suggested 15 million SNN reserve is recorded as a proposal, not an allocation:
- Fund only from an explicitly approved pre-launch allocation or already-existing supply; no hidden minting.
- Hold in a dedicated account/contract separate from treasury, company funds, validator rewards, and founder/team allocations.
- Spending requires independent multisig signers who do not all belong to one operator or the project founder.
- Every disbursement requires public proposal, purpose, maximum amount, recipient, evidence, approval threshold, timelock, and post-spend report.
- Candidate purposes: security audits, vulnerability bounties, incident response, independent Witness infrastructure, validator recovery drills.
- Never use it to buy reputation, guarantee validator income, manipulate market price, pay for votes, or secretly subsidize a favored operator.
- A defined share of future fees may replenish it only after fee/treasury accounting is approved. Do not divert or count a fee twice.
- Publish balance, commitments, withdrawals, and runway each reporting period.

Amount, fee contribution, multisig threshold, timelock, and spending caps remain owner decisions.

## 10. Governance, review, and appeals

Publish evidence, score breakdown, policy version, and reason code for every promotion, demotion, restriction, jail, slash, reward hold, and appeal. Deterministic cryptographic faults may be processed automatically; ambiguous claims require independent reviewers with conflict-of-interest declarations. Emergency suspension may be immediate to protect consensus; permanent confiscation requires full evidence and adjudication. Every policy change has a proposal ID, public discussion period, approval certificate, activation epoch, and monotonic migration plan.

## 11. Implementation architecture

Separate deterministic modules:
1. validator-registry: identity, operator mapping, admission, lifecycle, policy versions.
2. validator-reputation: finalized evidence ingestion and integer score snapshots.
3. staking-ledger: bond positions, effective stake, delegation, unbonding, slash locks.
4. validator-rewards: duty receipts, reward points, pending/claimable balances, idempotent claims.
5. validator-slashing: evidence validation, jail transitions, slash accounting, appeals, audit records.
6. committee-eligibility: trust tier and operator diversity gates, without changing quorum rules.
7. policy-governance: activation heights, policy hashes, approvals, migrations.

Invoke all modules from the same canonical block/state transition path on every validating node. A standalone API, local cache, dashboard score, or off-chain spreadsheet must never decide consensus eligibility or move funds.

Commit every transition in the state root and replay/snapshot verification. Use integer micro-SNN, checked arithmetic, canonical serialization, unique operation IDs, replay protection, and explicit overflow rejection.

## 12. Acceptance tests

Before activation:
- Identical finalized history on two nodes yields byte-identical reputation, stake, reward, and slash state roots.
- Arrival order of the same valid evidence does not change results.
- Duplicate evidence/claims cannot change balances twice.
- Missing evidence never increases reputation or releases funds.
- Stake cannot be counted twice across validators/chains.
- Multiple keys controlled by one operator count as one operator for diversity limits.
- High score with insufficient stake is ineligible; high stake with low score cannot bypass tier gates.
- Reputation changes cannot alter stake weight or 3-of-4 quorum formula.
- Offline validators lose only unearned rewards and applicable score; no automatic slash.
- Proven equivocation applies the exact policy-defined slash once.
- Pending evidence blocks only the defined affected amount.
- Unbonding cannot bypass pending evidence or a safety halt.
- Rounding, overflow, zero denominators, empty sets, and zero reward points are covered.
- Reorg/replay/restore and stale policy versions fail closed.
- Fixed/network collusion is tested exhaustively.
- Multi-host acceptance proves separate operators, hosts, credentials, backup domains, and signer custody; four containers on one CI runner are insufficient.

## 13. Decisions required before numeric activation

No numeric values are activated here. Owner/governance decisions remain for:
- minimum bond and effective-stake cap;
- unbonding and slash-evidence windows;
- operator concentration cap;
- probation length and minimum assigned-duty/security-check samples;
- reputation weights, rolling window, and tier thresholds;
- duty reward-point weights and rounding policy;
- validator/miner split of the proposed 85% pool;
- migration of the legacy 5% Testnet slash;
- reserve funding, fee contribution, multisig threshold, timelock, and spending caps;
- delegation policy;
- future committee expansion and its quorum.

## 14. Current implementation status

| Capability | Status |
|---|---|
| SNN stake map and double-sign evidence | Existing prototype behavior; legacy 5% slash and jail |
| Operator trust list for peer admission | Exists; it is not validator reputation |
| Validator reputation score and trust tiers | Deterministic reference calculator + unit tests only; no finalized evidence ingestion or consensus integration |
| Validator admission, probation, restriction, jail, exit | Activation derives the trust tier from the reputation calculator and rejects mismatched policy versions; lifecycle reference only, no registry/state-root integration |
| Stake positions / unbonding / slash accounting | Deterministic reference transitions + unit tests; no on-chain ledger or delegation integration |
| Slash appeal and independent review | Reference appeal state machine + deadline, quorum, conflict, and hold tests; reviewer proof verification and governance integration remain external |
| Fee split and duty-based reward allocation | Deterministic reference calculator + unit tests; no on-chain issuance or reward claims |
| Reward maturity and idempotent claim ledger | Reference claim transition + replay/maturity tests; no atomic balance integration |
| Security reserve and fee contribution | Proposal only |
| Dual fixed/network quorum primitives | Separate security PR; not wired into production signer |
| Durable replicated validator registry | Not production-ready; Witness runtime disabled by default |
| Mainnet economic parameters | Intentionally absent |

**Reference implementation note:** probation activation and restricted-validator recovery calculate reputation internally from the supplied policy, metrics, and gates; caller-supplied trust-tier/eligibility booleans are no longer accepted for those transitions. The evidence inputs still require independent consensus verification and canonical finalized-record derivation. Jail, appeal, exit, and other lifecycle gates still consume externally verified evidence; their booleans/proof hashes are not self-authenticating. Appeal review keeps signing suspended, and an overturned case does not automatically re-admit a validator. Reward claims remain pending until finality, evidence-window closure, maturity, and related-slash holds pass. Production settlement must atomically update the paid-claim ledger and account balance in one consensus transition.

**Safety conclusion:** this is a design baseline for review and implementation. It is not a claim that reputation, staking, rewards, or production slashing are active. Do not fund validators, promise Mainnet rewards, or enable real-value staking until deterministic modules, economic simulations, security review, and multi-operator acceptance tests pass.


## 15. Validator data encryption reference

Sensitive operator/validator metadata now has a standalone AES-256-GCM encryption utility in `node/validator-data-encryption.js`. It uses fresh 96-bit nonces, 128-bit authentication tags, strict versioned envelopes, a 1 MiB plaintext cap, and authenticated context binding to chain ID, validator ID, record type, schema version, and external key ID. Tests cover round-trip, nonce uniqueness, wrong-key/context rejection, and ciphertext/tag tampering.

The utility receives a 32-byte key from its caller and never stores or derives it. Production deployment must use KMS/HSM-backed key custody, access controls, key rotation, encrypted backups, restore drills, and audit logs. It is not yet integrated into a production database/registry, and it does not encrypt or custody validator signing keys. See `docs/security/validator-data-encryption.md` for the key-custody contract and remaining integration gates.
