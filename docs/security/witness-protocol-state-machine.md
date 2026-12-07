# Witness protocol state machine and message lifecycle

## Status

**Protocol specification draft only.** This document does not approve a quorum, witness identities, cryptographic suite, wire encoding, checkpoint/finality rule, runtime integration, or deployment. It is based on the threat model in PR #156 and design comparison in PR #157.

The purpose is to define the lifecycle and safety boundaries that any future distributed freshness protocol must satisfy, without pretending unresolved policy decisions are settled.

## Scope and non-goals

### In scope
- Validator states before, during, and after freshness verification.
- Witness statement request/response lifecycle.
- Replay, equivocation, timeout, partial response, restart, and recovery behavior.
- Policy and membership generation binding.
- Testable state-machine invariants.

### Not in scope
- Selecting witness count, quorum threshold, or Byzantine fault bound.
- Defining production cryptographic algorithms, key identifiers, or serialization.
- Replacing SmartNode consensus finality or deciding canonical chain state independently.
- Changing signer, consensus, registry, ledger, Genesis, Testnet, Mainnet, or economics.
- Claiming the current repository implements this protocol.

## Terminology

- **Validator:** a SmartNode node with its own isolated signing key and local signing-intent journal.
- **Witness:** an independently operated authority that may attest to a precisely scoped freshness statement if a future protocol is approved.
- **Policy generation:** monotonic version of the approved witness membership and verification policy.
- **Checkpoint:** a commitment to chain state whose meaning and finality must be defined by the approved SmartNode consensus specification.
- **Freshness floor:** the strongest independently established lower bound on acceptable state/generation; it is not merely the newest timestamp received.
- **Quarantine:** state in which protected validator signing is disabled while evidence is checked or reconciled.
- **Ambiguous outcome:** an operation may have committed or been observed, but the caller cannot safely determine its final result.

## Validator state machine

The following is a logical state model, not an implementation API.

```mermaid
stateDiagram-v2
    [*] --> BOOTING
    BOOTING --> QUARANTINED: load local state
    QUARANTINED --> REQUESTING: local checks pass; request freshness
    REQUESTING --> VERIFYING: collect candidate responses
    VERIFYING --> READY: policy and freshness proof valid
    VERIFYING --> QUARANTINED: stale, malformed, conflicting, or insufficient evidence
    REQUESTING --> QUARANTINED: timeout or unavailable evidence
    READY --> SIGNING: reserve durable intent
    SIGNING --> READY: result reconciled and safely recorded
    SIGNING --> QUARANTINED: ambiguous signer/storage outcome
    READY --> QUARANTINED: policy change, rollback alarm, or contradiction
    QUARANTINED --> RECOVERY: authorized recovery procedure begins
    RECOVERY --> REQUESTING: reconcile and re-establish independent freshness
    RECOVERY --> QUARANTINED: recovery incomplete or evidence conflicts
```

### State requirements

| State | Protected signing | Required behavior |
|---|---|---|
| BOOTING | Disabled | Load software/config identity and local state without signing |
| QUARANTINED | Disabled | Preserve evidence; do not reset or silently recreate journal |
| REQUESTING | Disabled | Request statements bound to one explicit context |
| VERIFYING | Disabled | Validate every statement and quorum policy; reject ambiguity |
| READY | Not yet authorized for a slot | Freshness is established for the current policy/context; each signing operation still requires durable intent |
| SIGNING | Only the one reserved operation may proceed | Enforce single serialization boundary and durable intent rules |
| RECOVERY | Disabled | Reconcile state under approved recovery authorization and independent evidence |

READY is not a permanent permission. It is invalidated by a policy-generation change, rollback alarm, conflicting evidence, loss of required freshness validity, or any condition defined by the eventual protocol. Wall-clock expiry alone must not be the sole monotonic safety mechanism.

## Request lifecycle

A future request must be a canonical, authenticated, domain-separated object. The exact encoding and cryptographic construction remain undecided. Semantically it must bind:
- network/chain identifier;
- protocol and request format version;
- active witness-membership and policy generation;
- validator identity and relevant validator key epoch;
- request purpose (startup, signing readiness, recovery, policy transition, or other explicitly defined purpose);
- candidate checkpoint/state commitment and the consensus-defined finality context;
- validator's locally observed monotonic journal generation, clearly marked as an untrusted claim until independently checked;
- unique request challenge or nonce and replay scope;
- any required software/protocol compatibility identifier.

A witness must not infer missing context from defaults. Unknown mandatory fields, duplicate fields, unsupported versions, invalid scope, or ambiguous canonicalization cause rejection.

## Witness response lifecycle

A witness response, if the protocol is approved, must bind to the exact request context and state what the witness is asserting. It must not merely say “valid” or “latest.”

Logical lifecycle:

1. Authenticate the requester and verify that the request is in scope.
2. Verify the chain, policy, membership, checkpoint, and challenge context according to the approved rules.
3. Check the witness's own durable state and freshness limitations.
4. Refuse if the witness state is stale, uncertain, rolled back, or inconsistent.
5. Produce one scoped statement; do not sign two conflicting statements for the same protected scope.
6. Persist any state needed to enforce non-equivocation before acknowledging successful production.
7. Return the statement and its explicit scope/limitations.
8. Retain enough durable evidence to detect replay and equivocation after restart.

This sequence is a requirement list. Whether witnesses use a local journal, hardware monotonic reference, replicated state machine, or another mechanism is not selected here.

## Response validation rules

A validator must independently verify:
- authenticated witness identity is in the active approved membership generation;
- cryptographic algorithm/key identifier is allowed by the approved policy;
- response binds to the exact request challenge and chain identity;
- protocol version and policy generation match;
- checkpoint and finality semantics are supported by the actual consensus rules;
- response scope is sufficient for the requested operation;
- response is not stale relative to the independently established freshness floor;
- no conflicting response exists for the same protected scope;
- the resulting witness set satisfies the exact approved quorum and fault model.

A valid signature is necessary but not sufficient. A response can be authentic and still be stale, out of scope, replayed, equivocal, or based on rolled-back witness state.

## Message outcome classes

| Outcome | Validator behavior | Witness behavior |
|---|---|---|
| Valid and in-scope | Count only under approved quorum rules | Record according to approved durable policy |
| Malformed or unsupported | Reject; do not downgrade | Reject request/response construction |
| Wrong chain or policy generation | Reject and quarantine if state may be inconsistent | Refuse to attest |
| Stale checkpoint or generation | Reject; remain quarantined | Refuse to attest stale state |
| Duplicate response for same challenge | Idempotent handling only if byte/semantic identity is exact; otherwise flag conflict | Return same recorded outcome or reject according to approved policy |
| Conflicting response/equivocation | Quarantine; preserve evidence; no local override | Preserve both pieces of evidence; do not erase conflict |
| Timeout/no response | No permission to sign | No fabricated success |
| Partial quorum | No permission to sign | No threshold reduction |
| Unknown commit/ack outcome | Reconcile durable state; block affected signing scope | Reconcile durable state before retry |
| Witness unavailable | Follow fail-closed policy | No silent reset of witness history |

The protocol must define idempotency precisely. “Same request” must be defined over canonical semantic content, not a caller-provided label alone.

## Replay and equivocation boundaries

At minimum, replay controls must be separated by:
- network/chain;
- protocol version;
- policy generation;
- validator identity and key epoch where relevant;
- request purpose;
- checkpoint/finality context;
- unique request challenge;
- statement signer identity and key epoch.

A response from an earlier policy generation must not be accepted after membership or policy changes. Reusing a challenge across different purposes or chains must not create cross-context acceptance.

Witness non-equivocation must specify the exact scope for which two statements are mutually exclusive. That scope cannot be safely guessed before checkpoint and consensus-finality semantics are defined.

## Policy and membership transitions

A policy update is itself a security-sensitive transition. The eventual design must define:
- who authorizes a new policy generation;
- which finalized chain state anchors the transition;
- how old and new witness sets overlap, if at all;
- what happens when some validators see only the old generation;
- how a removed witness's old key and statements are treated;
- how policy rollback is detected;
- how recovery works if the transition partially propagates.

No node may silently accept the numerically highest generation without authenticating its authority and lineage. No local config edit may substitute for an approved transition.

## Restart and recovery behavior

On every restart, a validator begins in BOOTING and then QUARANTINED. It must not restore READY solely from a cached boolean or last successful response.

Before returning to READY, it must:
1. verify local journal integrity and detect missing/ambiguous state;
2. establish current network identity and supported protocol/policy generation;
3. obtain independently valid freshness evidence under the approved mechanism;
4. reconcile local signing intents and any unknown signer outcomes;
5. verify validator membership/key epoch against the authoritative finalized context;
6. preserve and report conflicts rather than deleting or overwriting them;
7. pass the approved recovery authorization path when recovery is required.

A restored disk/VM image must not be able to manufacture freshness by restoring the validator journal and cached witness responses together.

## Relationship to local proposal-intent journal

Distributed freshness does not solve local concurrent writes. The signer must still have one proven serialization/transaction boundary for every entry point.

The required order for a protected signing operation is conceptually:

1. Validate READY state and current policy generation.
2. Validate operation scope and consensus slot.
3. Atomically reserve the unique signing intent under the approved local concurrency mechanism.
4. Durably commit the reservation before asking the signer to sign.
5. Reconcile any unknown signer result without creating a second conflicting intent.
6. Persist verified signature/publication lifecycle according to the approved intent model.
7. Revalidate readiness when required by policy before later operations.

The exact integration point must be reviewed against actual signer and consensus code. This document does not authorize changing those paths.

## Economic isolation

Witness and freshness messages are control-plane metadata. They must not:
- alter balances, supply, issuance, fees, rewards, staking, slashing, treasury, or burn;
- create a witness fee, reward, bond, deposit, or penalty;
- alter the EVM fee policy or the approved 85/10/5 split;
- cause ledger mutation on timeout, conflict, restart, or recovery.

Any liveness or validator operating-cost effect must be measured and approved separately. No economic transition is implied by successful or failed attestation.

## Adversarial state-machine test plan

Tests must target transitions and invariants, not merely successful message parsing.

### Validator transitions
- Restart from every state; ensure it never restores READY from cache alone.
- Timeout while REQUESTING; signing remains disabled.
- Conflicting valid signatures while VERIFYING; preserve evidence and quarantine.
- Policy generation changes while READY; invalidate readiness.
- Disk image rollback with journal and cached responses restored together.
- Crash before/after durable intent reservation and before/after signer response.
- Recovery interrupted at every step; no automatic signing resume.

### Witness transitions
- Duplicate identical request; verify exact idempotency behavior.
- Same challenge with altered scope; reject.
- Conflicting request for an already protected non-equivocation scope; reject and retain evidence.
- Crash before persistence, after persistence, and before acknowledgement.
- Witness disk/VM rollback; refuse attestation if freshness cannot be established.
- Key rotation and revocation with stale validator policy.
- Byzantine witness produces stale, conflicting, malformed, and cross-chain statements.

### Distributed network
- Asymmetric partitions between validators and witness subsets.
- Delayed, reordered, duplicated, dropped, and replayed messages.
- Different validators receive different witness subsets.
- Witness outage during a policy transition.
- Conflicting checkpoints during a chain reorganization or finality dispute; follow actual consensus rules and do not let witnesses invent finality.

### Economic regression
- Assert no ledger state or economic parameter changes across all success and failure paths.
- Assert no witness-related transaction or fee is created.
- Measure liveness/throughput impact independently from safety correctness.

## Open decisions

| Item | Status |
|---|---|
| Witness count, quorum, and fault bound | Unresolved |
| Witness identities and independence proof | Unresolved |
| Cryptographic suite and key identifiers | Unresolved |
| Canonical wire encoding | Unresolved |
| Challenge generation and replay-retention rules | Unresolved |
| Exact checkpoint/finality semantics | Must follow approved SmartNode consensus specification |
| Witness durable state architecture | Unresolved |
| Policy update authorization and overlap | Unresolved |
| Recovery authorization and operator workflow | Unresolved |
| READY validity and invalidation policy | Requirements listed; exact policy unresolved |
| Testnet/Mainnet activation | Not authorized |

## No-go conditions

Do not implement or enable signing through this protocol if:
- any request/response field needed to bind chain, policy, checkpoint, scope, or replay context is ambiguous;
- a stale but correctly signed response can be accepted as current;
- a witness can equivocate without durable detection;
- a validator can restore READY from cached state after restart;
- timeout, partial quorum, or witness outage can trigger a weaker local-only mode;
- a policy transition can be accepted without authenticated lineage;
- the local signing-intent journal can still suffer concurrent lost updates;
- recovery can reset missing/corrupt state or erase conflict evidence;
- economic state can be mutated by witness/recovery paths;
- the claimed guarantees exceed the exact fault model and tests.

## Completion boundary

This document defines a reviewable logical state machine and message lifecycle. It is not a wire protocol, implementation, formal proof, security certification, or deployment approval. The next work item is to map each requirement to actual SmartNode source boundaries and define a test harness that can exercise multi-process and multi-host faults without touching production consensus or funds.
