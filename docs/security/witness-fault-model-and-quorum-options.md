# Witness fault model and quorum design options

## Status

**Design study only. No quorum size, witness membership, protocol, key system, runtime integration, or deployment is approved.** This document follows the threat model in PR #156. It does not assert that SmartNode currently has distributed anti-rollback protection.

## Decision this document supports

Before implementing a witness protocol, reviewers need a precise fault model and a way to compare quorum families without selecting arbitrary values. This document defines the questions, safety conditions, trade-offs, and evidence required for that decision.

## Known project constraints

- Multiple validators on separate devices are in scope; multiple local processes may also contend for one validator's state.
- Each validator retains its own private signing keys. Validator or witness keys must never be copied between hosts as a coordination shortcut.
- Local journals, local durability, process serialization, consensus finality, and independent freshness are distinct properties.
- No approved witness identities, quorum, Byzantine fault bound, message encoding, or recovery authorization currently exists in this design work.
- Security work must not mutate SNN balances, supply, issuance, fees, rewards, staking, slashing, treasury, or burn.

## Define the fault model before selecting a quorum

The protocol owner must state each bound explicitly:

| Dimension | Required statement | Why it matters |
|---|---|---|
| Byzantine witnesses | Maximum number that may lie, equivocate, or sign conflicting checkpoints | Determines safety assumptions |
| Crash/offline witnesses | Maximum number unavailable during normal operation | Determines liveness |
| Collusion domains | Whether operators, cloud accounts, administrators, regions, identity providers, and backups are independent | Host count is not operator independence |
| Network model | Whether messages may be delayed indefinitely, partitioned, replayed, reordered, or selectively dropped | Determines what can be guaranteed during partitions |
| Validator compromise | Whether a validator host/process/key may be compromised | Witness freshness does not automatically protect a stolen signing key |
| Witness compromise | Whether a witness host, key, storage, or software supply chain may be compromised | Determines the trust boundary |
| Membership changes | How additions, removals, key rotations, and policy generations become authoritative | Prevents stale membership acceptance |
| Recovery | Who may authorize recovery and what independent evidence is required | Prevents unsafe reset or attacker-selected bootstrap |

Do not collapse these dimensions into a single statement such as “tolerates two failures.” Crash faults, Byzantine behavior, common-control collusion, and network partitions are different failure classes.

## Quorum arithmetic: necessary conditions, not a chosen configuration

For a simple unweighted system with:
- (n): total configured witnesses;
- (q): minimum witnesses required for a statement;
- (f): maximum Byzantine witnesses within the declared fault model;

two quorums of size (q) can have an intersection as small as (2q-n). A basic intersection condition that forces at least one non-Byzantine witness into every pairwise quorum intersection is:

`2q - n > f`

This arithmetic is only a necessary structural check for one simple model. It does **not** prove a complete protocol safe. In particular, the honest-intersection argument depends on honest witnesses refusing to sign conflicting statements for the same protected scope and on all participants agreeing on the same membership and policy generation.

For liveness under up to (f_c) crash/offline witnesses, a quorum must also be reachable with the remaining available witnesses; in a simple fixed-membership model this requires:

`q <= n - f_c`

The safety and liveness constraints may be incompatible for a proposed fault model. If so, the design must expose the trade-off rather than silently weaken safety or lower the threshold during an outage.

Weighted quorums require a separate proof over voting weights and fault-weight bounds. Do not reuse unweighted formulas by substituting a headcount.

## Candidate architecture families

### A. Fixed-membership Byzantine quorum

A configured witness set signs checkpoint/freshness statements. A validator accepts only a statement meeting the fixed quorum rule for the active policy generation.

**Potential strengths**
- Clear, auditable membership and threshold.
- Can tolerate a declared number of Byzantine witnesses if the protocol and quorum proof are correct.
- Straightforward to test with equivocation, replay, and conflicting statements.

**Risks and costs**
- Membership and key rotation are security-critical.
- Liveness can stop during partitions or witness outages.
- A quorum may be numerically diverse but administratively concentrated.
- Requires precise statement scope, anti-replay, and durable witness behavior.

**Evidence required**
- Formal quorum-intersection argument for the selected membership and fault bound.
- Byzantine equivocation and stale-statement tests.
- Membership transition, key rotation, revocation, and policy rollback tests.
- Operational proof of independent control domains.

### B. Hierarchical or delegated witnesses

A set of regional or organizational groups produces intermediate attestations, which are combined by a higher-level policy.

**Potential strengths**
- May align with independently operated infrastructure.
- Can separate local availability from global authorization.

**Risks and costs**
- More protocol layers and more places for stale policy or equivocation.
- A parent layer can become a single point of trust or failure.
- Quorum assumptions must be proven across every level; local quorum success does not imply global safety.

**Evidence required**
- End-to-end proof across all hierarchy levels.
- Failure and collusion analysis for shared administrators and parent authorities.
- Explicit rules for conflicting child-group statements and policy updates.

### C. Independent monotonic hardware or service anchors

A validator or witness consults an independent monotonic reference that cannot be rolled back with the validator's disk image.

**Potential strengths**
- May provide a freshness floor independent of local files and backups.
- Can reduce reliance on a large online witness quorum for some rollback classes.

**Risks and costs**
- Hardware/service trust, availability, attestation, replacement, and vendor dependence become critical.
- A monotonic counter alone may not prove the canonical chain checkpoint or validator membership.
- Device replacement and disaster recovery can create difficult authorization paths.

**Evidence required**
- Clear statement of what the anchor proves and what it does not prove.
- Anti-cloning, reset, replacement, rollback, and outage analysis.
- Independent verification of attestation and lifecycle controls.

### D. Hybrid quorum plus independent anchor

A quorum establishes distributed agreement while a separate monotonic anchor constrains rollback or policy-generation regression.

**Potential strengths**
- Different mechanisms can cover different failure classes.
- May reduce the impact of a single local storage rollback or one witness fault domain.

**Risks and costs**
- More dependencies can reduce availability.
- The two mechanisms may share a hidden administrator, cloud provider, identity system, or software supply chain.
- Recovery and policy migration become more complex.

**Evidence required**
- Composed security argument: no mechanism is credited with properties it does not provide.
- Tests for quorum/anchor disagreement, independent outages, and coordinated compromise.
- Explicit precedence and recovery rules; no “best effort” downgrade.

## Comparison criteria

No candidate is selected. Reviewers should score each candidate against the same evidence:

| Criterion | Required question |
|---|---|
| Safety | Can conflicting or stale freshness statements authorize signing? |
| Liveness | What faults or partitions stop validators from signing? |
| Independence | Are the trust domains genuinely independent and auditable? |
| Rollback resistance | What if local disks, backups, witness disks, and VM images are restored together? |
| Membership security | Can an attacker roll back or substitute witness membership? |
| Key lifecycle | How are witness keys generated, protected, rotated, revoked, and recovered? |
| Recovery | Can a restored validator rejoin without trusting its own stale state? |
| Complexity | Can the protocol be implemented and independently audited without ambiguous states? |
| Operations | Can operators monitor failures without bypassing safety gates? |
| Economic impact | What are the measurable effects on validator cost, availability, and reward timing? |

## Statement semantics required for any candidate

A freshness statement must eventually bind to a canonical, versioned representation of at least:
- network/chain identity;
- protocol and statement-format version;
- active witness-membership and policy generation;
- exact checkpoint or finalized-state commitment and its semantics;
- monotonic sequence/generation or another justified freshness reference;
- statement scope and intended validator/recovery use;
- anti-replay challenge or unique request context where required;
- signer identity and cryptographic key/algorithm identifier.

The exact encoding, cryptographic suite, domain separation, checkpoint definition, challenge lifecycle, and key identifiers remain unresolved. A signature proves authorship, not freshness. A timestamp is not a monotonic anchor.

## Partition and outage policy

The protocol must define behavior for:
1. Validator can reach only a subset of witnesses.
2. Witnesses can reach each other but not the validator.
3. Different validators see different witness subsets.
4. A witness returns a valid but stale statement.
5. A witness set returns conflicting statements for the same scope.
6. The configured quorum is unavailable for hours or days.
7. Membership changes while some nodes are partitioned.

Required safety rule: no dynamic threshold reduction, local-only fallback, operator-edited height, or automatic acceptance of the newest timestamp. If evidence is insufficient or contradictory, protected signing remains disabled until the approved recovery process completes.

## Recovery and membership transitions

A future protocol must specify:
- how the initial witness set is bootstrapped without accepting attacker-selected state;
- who authorizes witness addition/removal and under which finalized policy generation;
- how old and new quorums overlap during rotation, if overlap is used;
- how a recovered witness proves it has not rolled back;
- how a recovered validator reconciles local signing intents against independent freshness evidence;
- how lost keys, compromised keys, and unavailable operators are handled;
- how emergency recovery is audited and prevented from becoming a routine bypass.

No transition may silently replace the active membership list or reset monotonic state.

## Economic non-interference

Witnessing is control-plane security metadata, not a financial transaction. No candidate may:
- create a witness reward, fee, bond, deposit, or penalty;
- change SNN supply, issuance, balances, transfer semantics, validator rewards, staking, or slashing;
- change EVM fees or the approved 85/10/5 fee allocation;
- redirect treasury or burn funds;
- mutate ledger state when witnesses are unavailable.

Any operational cost or block-production impact must be measured separately and brought for explicit approval. No economic change is implied by this design study.

## Acceptance gates before implementation

A candidate is not ready for implementation until reviewers have:
1. Approved explicit crash, Byzantine, collusion, partition, and compromise bounds.
2. Documented witness/operator independence and common-mode failure analysis.
3. Proven the quorum safety and liveness properties for the exact membership model.
4. Defined canonical checkpoint/finality semantics against the actual SmartNode consensus specification.
5. Defined membership, key lifecycle, policy-generation, and recovery transitions.
6. Defined fail-closed behavior for every unavailable, stale, conflicting, or malformed evidence state.
7. Specified adversarial multi-host tests and reproducible fault injection.
8. Specified supported OS, storage, and deployment assumptions.
9. Demonstrated economic non-interference through state-transition and parameter regression.
10. Obtained independent security review before any Testnet activation proposal.

## Decision register

| Decision | Status |
|---|---|
| Multi-host validators are in scope | Project operating assumption |
| Each validator retains its own private key | Required constraint |
| Witness quorum family | Not selected |
| Witness count and threshold | Not selected |
| Byzantine and collusion bounds | Not selected |
| Witness operators and independence domains | Not selected |
| Weighted vs unweighted membership | Not selected |
| Checkpoint and finality semantics | Must match approved consensus specification |
| Anchor/hardware dependency | Not selected |
| Recovery authorization | Not selected |
| Runtime integration or activation | Not authorized |

## Conclusion

The next decision is not “how many witnesses should SmartNode use?” It is “which failures must SmartNode remain safe against, which failures may stop progress, and which independent trust domains can be operated and audited?” Only after those questions are answered can a quorum size be derived and reviewed.

This document is a comparison framework, not a protocol specification, implementation, security certification, or deployment approval.
