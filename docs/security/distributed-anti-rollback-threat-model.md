# Distributed anti-rollback threat model and failure matrix

## Status and purpose

**Threat-model document only. No protocol, quorum, witness identity, key, runtime, or deployment choice is approved by this document.**

This document defines the security questions that must be answered before SmartNode can rely on independent freshness evidence to protect validators against restored or rolled-back state. It assumes multiple validators operate on separate machines and that each host may also run more than one process. It is a design gate, not evidence that the current implementation already provides distributed anti-rollback protection.

Primary decision supported: determine which threats a future freshness mechanism must detect, which failures must stop signing, and what evidence is required before implementation can be considered.

## Evidence boundary

Repository work preceding this document establishes the following limited facts:

- The proposal-intent and witness work contains local reference models and local file-backed prototypes.
- The proposal-intent file prototype has a documented multi-process lost-update race; atomic rename does not serialize a complete read-modify-write transaction.
- Local fsync/rename and a local journal can improve crash consistency, but they do not independently detect restoration of an older disk image or coordinated rollback of host state and backups.
- No approved external witness quorum, witness identity system, freshness protocol, or production signer integration has been established by the work covered here.

Everything below is a requirement, threat hypothesis, or unresolved design question unless explicitly identified as repository evidence. It must not be read as a claim of current protection.

## Assets and security objectives

### Assets

1. Validator signing authority and private key confidentiality.
2. Durable per-validator signing-intent history.
3. Canonical chain identity, finalized height, and the evidence needed to establish current chain state.
4. Validator membership, key epoch, and activation/revocation state.
5. Witness identity and the integrity/freshness of witness statements, if a witness system is later approved.
6. Ledger balances, total supply, issuance, fees, rewards, treasury, burn, staking, and slashing state.

### Required objectives

- **No conflicting signing:** a validator must not sign two incompatible proposals for the same protected consensus slot.
- **No stale-state signing:** a restored validator must not sign merely because its local journal appears internally consistent.
- **No false freshness:** an old but correctly authenticated checkpoint must not be accepted as current solely because its signature is valid.
- **No key sharing:** coordination must never require validators or witnesses to disclose or transfer private signing keys.
- **Fail closed on uncertainty:** missing, contradictory, stale, unauthenticated, or unavailable required evidence must not be converted into permission to sign.
- **Economic non-interference:** protection metadata must not create, destroy, redirect, lock, or reclassify SNN or alter economic rules.

## Threat actors and fault assumptions

The eventual protocol must state explicitly which of these actors it tolerates:

- A crash-faulty validator host that reboots, loses power, or loses storage.
- A validator operator who accidentally restores an old VM, disk, container, or backup image.
- A malicious host administrator who can rewrite local files and system time.
- A network attacker who delays, reorders, replays, partitions, or drops messages.
- A compromised validator process that can request signatures but cannot extract a hardware-protected key (if such protection is actually deployed).
- A compromised validator key holder.
- A malicious or compromised witness that signs false statements.
- Multiple colluding witnesses or operators under common administrative control.
- A cloud/storage administrator able to restore snapshots or alter attached volumes.
- A software supply-chain attacker who changes validator or witness software.

The protocol must not assume that different machines imply independent operators, cloud accounts, regions, administrators, identity providers, or backup systems. Independence must be evidenced operationally, not inferred from host count.

## Threat and failure matrix

| Scenario | Security impact | Required safe behavior | Evidence required before approval |
|---|---|---|---|
| Old disk/VM image restored | Journal and local chain view move backwards together | Refuse signing until freshness is re-established against an approved independent reference | Restore tests using an older image while peers retain newer finalized state |
| Journal and backup restored together | Local checksums may still validate | Treat local integrity as insufficient proof of freshness | Coordinated rollback tests covering journal, chain database, config, and backups |
| Correctly signed but stale checkpoint replayed | Authenticity is mistaken for freshness | Reject if it is older than the protocol's independently established freshness floor | Replay tests with valid historical statements and explicit freshness rules |
| Witness unavailable | Validator cannot establish required freshness | Stop the protected signing path; do not silently downgrade to local-only checks | Partition and outage tests; documented recovery without unsafe override |
| Network partition among validators | Conflicting views or liveness loss | Preserve existing consensus safety; no local override or unilateral finality | Multi-host partition tests, delayed/reordered messages, recovery tests |
| Witness partition from validators | Incomplete or divergent freshness evidence | Follow a pre-approved fail-closed policy; never lower threshold dynamically | Partition matrix across validator/witness network cuts |
| One witness lies | False freshness may be accepted if trust rule is weak | Reject evidence that does not meet the approved fault-tolerance rule | Byzantine witness tests with forged, stale, equivocal, and conflicting statements |
| Witnesses collude | Coordinated false freshness | Security claim must be bounded by explicit collusion/fault assumptions | Tests and formal analysis for the exact approved quorum and independence model |
| Witness rollback | Witness itself reports old state as current | Witness state must have its own freshness protection or an explicitly bounded trust assumption | Witness disk-image rollback and recovery tests |
| Validator key compromised | Attacker may produce valid signatures | Treat key compromise as an identity/consensus incident; freshness alone does not solve it | Key compromise, revocation, rotation, and old-key replay analysis |
| Host clock manipulated | Time-based expiry or freshness checks can be bypassed | Do not use wall-clock time as the sole monotonic freshness source | Clock rollback/forward tests and monotonicity proof for any time dependency |
| Duplicate local signer processes | Lost update or double reservation | Serialize every signing entry point through one proven transaction boundary | Multi-process same-slot and distinct-slot race tests |
| Process crashes around durable commit | Caller may not know whether state committed | Reconcile from durable state; ambiguous outcomes block further signing until resolved | Crash injection before/during/after commit and before acknowledgement |
| Storage corruption or partial write | Journal cannot be trusted | Quarantine protected signing state; no silent reset or journal recreation | Bit-flip, truncation, torn-write, disk-full, permission, fsync, rename failures |
| Membership or key-epoch rollback | Removed/old validator identity may appear active | Verify membership and key epoch against finalized, fresh authority | Stale registry, revoked-key, epoch downgrade, and re-enrollment tests |
| Chain reorganization or conflicting finality evidence | Validator may use a non-canonical or stale chain view | Apply only the repository's approved finality/consensus rules; do not invent witness finality | Reorg and conflicting-certificate tests tied to actual consensus specification |
| Software downgrade | Old code may ignore new safety rules | Enforce a defined minimum compatible protocol/software policy or stop | Downgrade and mixed-version compatibility tests |
| Witness identity substitution | Attacker replaces a trusted witness endpoint/key | Authenticate identities and bind statements to chain, protocol, and policy context | Key substitution, domain separation, chain-ID confusion, and rotation tests |

## Freshness statement requirements

If a witness or independent freshness service is later approved, every statement it produces must be designed to bind unambiguously to at least:

- SmartNode network/chain identity;
- protocol and statement format version;
- validator identity and relevant key epoch, where applicable;
- the exact checkpoint or finalized-state commitment being attested;
- a monotonic sequence/generation or other explicitly justified freshness reference;
- the policy/configuration generation under which the statement is valid;
- a unique request/challenge or replay-control value, if required by the selected protocol;
- signer identity and cryptographic algorithm/key identifier;
- the statement's scope and limitations.

This is a requirements checklist, not an approved wire format. The exact canonical encoding, domain separation, signature suite, challenge lifecycle, checkpoint semantics, and rotation rules remain open.

A timestamp by itself is not a safe monotonic counter. A local sequence number by itself is rollbackable with its storage. A valid signature proves that a key signed a statement; it does not prove that the statement is the newest one.

## Quorum and independence: unresolved by design

No witness count or threshold is selected here.

Before choosing a quorum, the design owner must specify:

1. The maximum number of Byzantine or colluding witnesses the system claims to tolerate.
2. Whether witnesses can be offline, partitioned, rolled back, or operated by the same organization.
3. Whether safety must hold during arbitrary network partitions, and what liveness loss is acceptable.
4. How witness identities are enrolled, authenticated, rotated, suspended, and revoked.
5. Whether witnesses attest to finalized chain state, signer-intent state, validator registry state, or a carefully defined combination.
6. How conflicting witness statements are detected and resolved without trusting wall-clock time.
7. How a new validator or recovered validator bootstraps without accepting an attacker-selected old checkpoint.
8. How witness software, storage, backups, and administrative access are independently protected.
9. What happens if the quorum is unavailable for an extended period.
10. How operators prove organizational and infrastructure independence rather than merely claiming it.

Any numerical threshold selected before these assumptions are agreed would be arbitrary and could create a false security guarantee.

## Recovery policy requirements

Recovery is a security-sensitive state transition, not a convenience reset.

A future recovery procedure must:

- place the validator in a non-signing/quarantined state before inspecting restored data;
- preserve the original journal and disk evidence for forensic review;
- authenticate network identity and software/protocol compatibility;
- establish the canonical chain and validator membership state using the approved consensus and freshness rules;
- detect whether the local signer-intent history is older, contradictory, missing, or incomparable;
- reconcile signing history without deleting evidence or silently initializing a new journal;
- require an explicit, auditable recovery authorization if the protocol needs one;
- resume signing only after every required invariant is satisfied.

A recovery process must not let an operator bypass a safety check by manually editing a height, generation, timestamp, checksum, or witness response.

## Safety invariants for implementation

1. No signer entry point may bypass the same approved local serialization and intent-recording boundary.
2. No validator signs when local intent state is ambiguous or its freshness cannot be established where required.
3. No stale checkpoint becomes fresh merely by being correctly signed.
4. No witness response is accepted outside its chain, protocol, policy, validator, and checkpoint scope.
5. No threshold is reduced dynamically because witnesses are unavailable.
6. No network partition or recovery path bypasses consensus safety.
7. No validator or witness private key is copied to another host as a coordination shortcut.
8. No missing/corrupt journal is silently recreated in a way that enables signing.
9. Local durability, local concurrency control, consensus finality, and independent anti-rollback are separate properties and must be tested separately.
10. Every unknown or unsupported platform/storage combination fails closed for protected signing.

## Economic invariants

This security work must not change:

- SNN total supply or issuance schedule;
- validator rewards, staking weights, slashing, or eligibility;
- transaction fees, EVM fee rules, or the approved 85/10/5 fee split;
- treasury address, governance, or burn behavior;
- ledger balances or transfer semantics.

No new witness fee, validator bond, deposit, penalty, or reward may be introduced. Witness messages and checkpoint metadata are not ledger transactions. Witness outage must not mint, burn, lock, redirect, or reassign funds. Any measurable impact on validator operating cost, participation, block production, or reward timing requires separate analysis and explicit approval.

## Required verification programme

The implementation proposal must include a bounded, reproducible test programme:

### Local signer/journal
- Concurrent processes reserve the same signing slot: at most one durable reservation succeeds.
- Concurrent processes reserve distinct slots: no committed update is lost.
- Crash injection at each persistence and acknowledgement boundary.
- Stale process ownership and lock/database failure.
- Corrupt, truncated, oversized, replaced, symlinked, and rolled-back journal inputs.

### Distributed validator/witness
- Multi-host restore from an older image.
- Witness replay of authentic but stale statements.
- Byzantine witness equivocation and conflicting statements.
- Colluding-witness scenarios up to the explicitly claimed fault bound.
- Validator/witness partitions, asymmetric reachability, message delay, reordering, duplication, and loss.
- Witness outage and recovery after prolonged unavailability.
- Clock manipulation and software downgrade.
- Membership/key-epoch rollback and revocation replay.
- Repeated recovery from backups at multiple historical points.

### Economic regression
- Compare economic parameters and all relevant ledger state transitions before and after the security change.
- Verify that witness and recovery paths cannot mutate balances, supply, fees, rewards, treasury, burn, staking, or slashing state.
- Measure any liveness/throughput/operating-cost impact separately; do not hide it inside security test results.

Tests must run on the exact proposed commit and on every claimed supported OS/filesystem/deployment class. A green unit-test suite alone is not proof of Byzantine safety or rollback resistance.

## Explicit no-go conditions

Do not enable validator signing through the proposed freshness mechanism if any of the following remains true:

- witness identities, trust assumptions, or quorum fault bound are undefined;
- a validator can fall back to local-only freshness after witness failure;
- stale authenticated checkpoints can be replayed as current;
- a restored host can sign before its state is reconciled;
- multiple local writers can lose or overwrite signing intent;
- recovery can silently reset missing or corrupt state;
- witness or validator key compromise/revocation behavior is undefined;
- supported storage/platform semantics have not been tested;
- the mechanism changes or can mutate economic state;
- security claims exceed the tested and analyzed fault model.

## Decision register

| Decision | Status |
|---|---|
| Multiple validators on separate machines are in scope | Project-owner operating assumption |
| Multiple local processes may contend for a journal | Conservative threat assumption |
| Each validator retains its own private signing keys | Required design constraint |
| Witness count and quorum threshold | **Not selected** |
| Witness identities and operator independence | **Not selected** |
| Byzantine/collusion fault bound | **Not selected** |
| Freshness statement encoding and signature suite | **Not selected** |
| Checkpoint/finality semantics | Must be tied to the approved consensus specification |
| Recovery authorization and operator workflow | **Not selected** |
| Testnet/Mainnet activation | Not authorized |

## Release gate

This document is complete as a threat-model checklist, not as an implementation or deployment approval. The next engineering decision must be a reviewed fault model and witness governance model. Only after that can a protocol proposal define quorum, identities, message semantics, recovery, and measurable acceptance criteria.

Passing a prototype's tests, having several machines, or obtaining signed witness responses does not by itself establish production-grade anti-rollback protection.
