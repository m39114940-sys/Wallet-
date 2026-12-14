# Permissionless Community Authority Seat — Protocol Architecture v1

**Status:** engineering design proposal only. No consensus, signer, validator-set, Genesis, Testnet, Mainnet, stake, fee, reward, or quorum behavior is changed by this document.

**Scope:** one of the four independent Witness authorities is a community-elected, rotating authority. The community member has the same cryptographic authority as the other three members: it participates in both INTENT authorization and RESULT authorization. The protocol must not depend on a project-operated website, hosted dashboard, central account system, or project-controlled election server.

**Important boundary:** the four Witness authorities are a key-use safety layer. They are not automatically the same thing as the chain's full validator set or block proposer committee. A community seat in Witness must not be described as decentralizing the entire consensus network by itself.

## 1. Design goals and non-goals

### Goals

1. Make the fourth authority a real, equal signing authority, not an advisory observer.
2. Let any qualifying network participant discover, register, campaign, and verify the election using protocol messages and open-source clients.
3. Make election, tenure, score, eligibility, removal, and succession deterministic and replayable by every full node.
4. Avoid a central website, central identity provider, central database, or project-controlled election operator.
5. Prevent a reputation score from directly creating voting weight, stake, rewards, or an exemption from cryptographic security gates.
6. Freeze the authority set for a complete signing epoch and never change it in the middle of a signing operation.
7. Preserve safety during partitions, withholding, malicious candidates, collusion, and unavailable community representatives.
8. Keep all new state versioned and committed by consensus before it can influence signing.

### Non-goals

- This proposal does not claim that a web of pseudonymous keys can prove one-human-one-identity.
- It does not claim that a score can prove that two operators are independent.
- It does not make a phone a reliable always-online authority merely because it can run a client.
- It does not introduce a new token, bond amount, slash percentage, reward, fee, or monetary policy.
- It does not change the existing strictly-greater-than-two-thirds chain voting rule or the current Witness 3-of-4 cryptographic receipt threshold.
- It does not enable the current signer to use Witness v2. The end-to-end signer/provider/checkpoint integration remains a separate production blocker.

## 2. No website: the protocol is the community

The community is a peer-to-peer protocol, not a company-operated portal.

Required primitives:

- A canonical community-seat transaction format carried over the existing peer-to-peer transaction gossip.
- Peer discovery through the network's existing peer exchange / seed-node bootstrap mechanisms. Seed nodes are connectivity aids, not election authorities.
- Local CLI commands to inspect candidates, verify proofs, compute scores, inspect the current seat and election transcript, and submit signed transactions.
- On-chain or consensus-committed records for candidate registration, eligibility snapshots, election results, seat activation, suspension, and succession.
- Reproducible election vectors so independent clients can calculate identical results.
- Public source code, signed release artifacts, reproducible builds, and a protocol specification. Git hosting may distribute code, but no GitHub account or hosted service may grant or revoke a seat.

Illustrative CLI surface (names are proposals, not implemented commands):

```text
snn community candidates --epoch <n>
snn community inspect <validator-id>
snn community register --proof <file>
snn community election-proof --epoch <n>
snn community verify-election --epoch <n>
snn community seat-status
snn community submit-appeal --case <id> --proof <file>
```

Every command must work against a local node or any compatible peer. A wallet, explorer, website, or third-party interface may make the protocol easier to use, but none is authoritative and none is required.

A node must be able to reconstruct the complete seat history from genesis and finalized blocks without querying a company API.

## 3. What the community seat controls

The community authority is one of four independent Witness authorities. It must:

- verify and durably record the same operation identity and chain/height/round/message digest as the other authorities;
- sign its own INTENT receipt only after its own durable state transition;
- refuse conflicting operation IDs, stale fences, replayed operations, and conflicting consensus tuples;
- participate in the same 3-of-4 INTENT certificate;
- verify the exact signature result and participate in the same 3-of-4 RESULT certificate;
- maintain its own operator, credentials, signing key, database, backup, audit chain, and recovery controls;
- publish signed availability / key-rotation / authority-set transition statements required by the protocol.

It is not allowed to sign arbitrary blocks, spend funds, alter validator scores, change stake, appoint itself, or change the other authorities' state.

The community authority's vote is not weighted by its reputation score. Once seated and activated, it has one authority identity and the same protocol permissions as each other Witness authority.

## 4. Critical quorum finding: a 3-of-4 threshold alone does not protect the community seat

With four authorities and a 3-of-4 threshold, the three non-community authorities can form a quorum without the community member. Therefore, simply replacing one fixed authority with a community member does **not** guarantee that the community seat has an effective veto or that it participates in every authorization.

There are two possible policies:

### Policy A — ordinary 3-of-4

Any three of the four authorities can authorize. This preserves the existing generic 3-of-4 rule, but the community member can be bypassed whenever the other three cooperate. It is not sufficient if the requirement is that the community member must participate in every signing authorization.

### Policy B — role-constrained 3-of-4 (required if the seat must be substantive)

A valid certificate must contain:
- the active community authority's valid signature; and
- at least two valid signatures from the three non-community authorities.

The fourth signature may be from the remaining non-community authority. The total remains three of four, but the certificate verifier also enforces the role constraint. A set of three fixed/non-community signatures without the community signature is invalid.

This is a protocol change to the Witness quorum acceptance rule. It must not be smuggled into a reference module or silently applied to current PRs. It requires a separately versioned protocol upgrade, exact test vectors, cross-version behavior, and explicit activation policy.

**Availability consequence:** if the community authority is unavailable, no new protected signature can be released under Policy B. That is not a bug that can be fixed by secretly dropping the community signature; it is the direct cost of making the seat genuinely mandatory. The network may continue non-signing services, gossip, transaction validation, and block preparation, but the protected signer must fail closed.

A timeout is not a signature. Three fixed authorities cannot declare the community unavailable and then silently bypass it.

## 5. Candidate admission and anti-Sybil boundary

Registration is permissionless at the protocol level; eligibility is not automatic.

A candidate submits a canonical, signed registration transaction containing:
- chain ID and protocol version;
- validator identity and validator public key;
- operator control key commitment;
- proof of possession for each required key;
- operator-group / control-group commitment;
- required bond reference, if and only if a future approved policy defines one;
- versioned evidence references for signer security, availability, recovery, and operational independence;
- candidate epoch and expiry;
- disclosure commitment for conflicts of interest;
- signature over the complete domain-separated registration digest.

The consensus state machine verifies signatures, chain binding, uniqueness constraints, expiry, and replay protection. It does not trust a client-provided `verified: true` field.

### Identity and independence

A self-asserted identity hash, distinct key, IP address, VPS, cloud account, organization name, or social account is not proof of independent control.

Independence must be an evidence-backed classification with explicit provenance, issuer, validity window, revocation, and appeal. Private documents or personal data must not be placed in public chain state. Store a commitment and minimum verifiable claims; keep sensitive evidence encrypted and disclose only what the verification policy requires.

Where independence cannot be established, the group is `UNKNOWN`. Unknown groups receive no independence-diversity credit and cannot bypass concentration limits.

No score can convert UNKNOWN into VERIFIED. No reputation tier can create additional voting weight.

### Sybil resistance limits

If the network has no trusted identity root, it cannot prove that many unrelated-looking keys belong to different humans. The protocol must state its actual Sybil-resistance assumption (for example, verified operator control, a future permissionless proof system, or an approved economic admission rule). It must not market a key-count limit as one-person-one-seat.

Candidate admission should enforce:
- one active candidate per consensus-verified operator group;
- one active community seat per group;
- no duplicate validator/operator key binding;
- activation and exit delays to prevent last-minute identity churn;
- a cooling-off period after key rotation or operator-group change;
- no concurrent candidacy by a jailed, restricted, or unresolved-evidence validator;
- no eligibility based solely on stake size or social popularity.

## 6. Trust score: useful for eligibility, never a substitute for proof

The score is calculated from finalized, reproducible duty evidence over a fixed rolling window. It is not calculated from likes, followers, donations, off-chain polls, or candidate promises.

Potential dimensions:
- assigned-duty participation;
- valid signature / protocol correctness;
- timely completion under a published deadline;
- security checks and key-custody exercises;
- incident response;
- finalized, objectively proven safety violations;
- tenure, with a strict cap so incumbency does not become permanent power.

Rules:
1. Use integer arithmetic and a versioned policy hash.
2. Publish numerators and denominators, not just a single opaque score.
3. Insufficient observations produce `INSUFFICIENT_EVIDENCE`, never a perfect score.
4. Network outage evidence must be distinguished from attributable refusal; absence alone is not proof of malice.
5. A proven safety violation can make a candidate ineligible regardless of aggregate score.
6. Reputation never changes consensus stake, voting power, quorum, or reward amount.
7. The score is frozen at the candidate snapshot height. Duties from the current, unfinished election window cannot change that election.
8. A score-policy change activates only at a future epoch after a publicly committed proposal and delay. No retroactive rescoring of an active election.

The existing reputation reference calculator is not consensus-integrated and currently accepts evidence gates from its caller. It must not be treated as proof of identity or independent operation until those gates are derived from authenticated, consensus-committed evidence.

## 7. Election schedule and seat tenure

The seat changes only at epoch boundaries.

Let:
- `E` be the current epoch;
- `S_E` be the finalized candidate snapshot root;
- `R_E` be the finalized randomness-beacon output for the election;
- `P_E` be the exact election-policy hash.

The election transcript binds:
`chainId | protocolVersion | E | S_E | R_E | P_E`.

Proposed sequence:

1. **Registration window:** candidates register before a fixed cutoff.
2. **Evidence window:** nodes validate candidate proofs and finalized duty evidence.
3. **Snapshot freeze:** all nodes commit the same eligible-candidate set and policy hash.
4. **Randomness finalization:** a verifiable beacon produces the election seed after the snapshot is immutable.
5. **Deterministic selection:** every node independently computes the same winner and ordered standby list.
6. **Challenge window:** participants can submit objectively verifiable registration, identity-binding, or evidence errors.
7. **Finalization:** challenges are resolved by a separately specified appeal mechanism; the result and transcript root become finalized.
8. **Activation:** the new community authority becomes active at the announced epoch boundary only after proving possession of its authority key and completing a successful independent authority-local recovery exercise.
9. **Retirement:** the previous authority becomes read-only for historical audit and cannot sign operations for the new epoch.

No election is valid if the randomness proof, candidate snapshot, policy hash, or challenge outcome is missing or inconsistent.

### Tenure and re-election

Tenure must be finite and policy-defined. A candidate may be re-elected, but not indefinitely by inertia. Use a maximum consecutive tenure and a cooling-off rule before returning to the candidate pool. The exact epoch lengths and tenure limits are protocol parameters requiring benchmark and governance approval; this design does not choose economic or timing constants.

A higher score appearing mid-epoch does not immediately replace the incumbent. This prevents score oscillation, bribery timed around individual blocks, and authority-set churn during pending operations.

## 8. Selection algorithm and randomness requirements

Do not select the highest score alone: it creates a permanent incumbent and makes score manipulation decisive. Do not select uniformly from every key: it rewards Sybil registration. Do not use `SHA256(height || round)` as if it were unpredictable; the current proposer hash is deterministic and predictable.

Required selection inputs:
- finalized eligible candidates;
- canonical operator-group uniqueness / concentration result;
- score components and policy version;
- tenure / cooling-off state;
- finalized, verifiable randomness output;
- deterministic tie-breaking rules.

Required randomness properties:
- unpredictable before the candidate snapshot is frozen;
- publicly verifiable by every full node;
- bias-resistant against the last revealer or a participant withholding its share;
- domain-separated by chain, epoch, snapshot root, and protocol version;
- no operator can grind candidate IDs or operation IDs to select a favorable outcome;
- no fallback to a predictable timestamp, block hash, local RNG, or caller-supplied seed if the beacon fails.

A future implementation may use a reviewed threshold-VRF or commit/reveal beacon with a mathematically specified abort rule. The exact construction must be selected and audited before the community seat is activated. If the beacon cannot finalize, the election must not improvise a winner.

### Weighted selection

If reputation influences selection probability, its maximum influence must be capped and the formula published. The safer initial design is:
- hard eligibility gates first;
- one candidate per verified operator group;
- apply published concentration caps;
- use a bounded score band for eligibility, not an unbounded score multiplier;
- use verifiable randomness to select among the eligible, diversity-compliant candidates;
- record the complete ordered standby transcript.

This prevents a one-point score change from giving an incumbent an overwhelming probability advantage. Any alternative formula needs adversarial simulation for score grinding, stake concentration, colluding groups, and candidate splitting.

## 9. Standby and failure handling

The election produces a primary and a deterministic standby order from the same frozen snapshot and randomness transcript.

A standby must not automatically replace the primary during a height, round, INTENT, or RESULT operation.

Replacement is allowed only at a future epoch boundary after:
- a published, deterministic failure condition is met;
- the active authority has no unresolved operation that could still produce a valid signature;
- the required transition certificate is finalized;
- the standby proves its key and independent durable state;
- every node agrees on the new authority-set version and activation height.

A timeout alone cannot prove malicious behavior and cannot authorize an in-flight replacement. It may trigger a liveness alarm and start the next epoch's transition procedure, but the old set remains authoritative for already-started operations.

The protocol must define how to handle:
- primary unavailable before activation;
- primary unavailable after activation;
- key compromise;
- operator death or loss of access;
- authority database rollback;
- conflicting authority statements;
- primary and standby collusion;
- fixed authorities attempting to force repeated succession;
- community member censoring the transition;
- a partition where different peers observe different timeout conditions.

If no safe succession certificate can be finalized, signing halts. It is safer to pause than to let two different authority sets sign the same operation.

## 10. Signing protocol: one operation, two authorization phases

For every protected signing operation, the signer constructs one canonical operation identity from trusted consensus context. The same operation ID and digest are used across all four authorities.

Sequence:

1. The signer freezes the authority-set version and community-seat identity for the operation.
2. It creates and durably persists a cryptographically random operation ID, exact chain/height/round/step, message digest, and fence epoch.
3. It requests INTENT from all four authorities.
4. Each authority validates the operation and durably records its own INTENT state before signing its receipt.
5. The signer verifies a 3-of-4 INTENT certificate that includes the active community authority plus at least two non-community authorities under Policy B.
6. Only then may the key provider execute the exact operation, using operation-ID idempotency and monotonic fencing enforced at the key boundary.
7. The signer submits the exact signature result to the same authority set and same operation ID.
8. Each authority independently verifies the signature against the pinned validator key and exact preimage, persists RESULT, and signs a result receipt.
9. The signer verifies a 3-of-4 RESULT certificate that includes the community authority plus at least two non-community authorities.
10. Only after the complete RESULT certificate is durably checkpointed may the signature bytes be released to consensus.

No receipt from an old community-seat epoch may count for a new operation. A result from one committee cannot be completed by a newly elected committee. No timeout may lower the quorum. An unknown key-provider outcome is reconciled under the same operation ID; it is never retried as a new operation.

The existing `provider.signMessage(preimage)` interface does not itself prove operation-ID idempotency or fence enforcement. This document does not claim that the current signer can perform the sequence above.

## 11. High-throughput transaction processing: decide once per block, not once per transaction

A thousand transactions arriving in one second do not require a thousand community elections or a thousand community-seat votes.

The chain's transaction layer and the authority-signing layer have different work:

- Each transaction is independently validated for its sender signature, nonce, balance, fee, chain binding, and replay protection.
- The proposer batches valid transactions into a block according to deterministic block-size, gas, and execution limits.
- The block commits to the ordered transaction list, transaction Merkle root, execution/state root, and parent.
- Consensus validators vote on the block/proposal according to the chain's consensus protocol.
- The protected signer operation is bound to the consensus message / block digest, not to each transaction separately.
- The four Witness authorities authorize the key operation using the same operation-bound INTENT and RESULT protocol.

For 1,000 transactions arriving during one second:
- the node may put them into one block or several blocks, depending on the configured block capacity and execution budget;
- the community authority does not choose or approve each transaction individually;
- it signs the exact consensus operation for each protected block vote/proposal that uses the protected key;
- the transaction count does not determine the authority quorum;
- the block cannot exceed deterministic resource limits simply because the mempool is busy.

Do not promise 1,000 transactions/second until load tests measure validation CPU, signature verification, state execution, disk writes, propagation, block size, memory pressure, and finality latency under adversarial traffic.

### Batching and latency

Batching improves throughput but can increase latency. A block builder should close a block when a deterministic capacity limit is reached or a protocol-defined proposal deadline arrives. It must not wait indefinitely for a full batch. The exact block interval, byte limit, execution/gas limit, and mempool queue policy are independent performance parameters; this document does not set them.

The community seat is elected per epoch, not per block. Its authority-set version is pinned for every operation. This avoids election overhead on every block and prevents an attacker from changing the signer set by flooding the mempool.

## 12. Adversarial scenario matrix

| Scenario | Required protocol response |
|---|---|
| Three non-community authorities collude and omit community | Role-constrained certificate rejected |
| Community authority colludes with one fixed authority | Only two signatures; no 3-of-4 result |
| Community authority and two fixed authorities collude | They can form the required quorum; this is the explicit 3-of-4 trust assumption and must be stated, not hidden |
| Community authority withholds INTENT | No key invocation; signing pauses |
| Community authority withholds RESULT after key invocation | Signature bytes remain withheld; reconcile the same operation ID and do not create a new operation |
| Community key compromised | Revoke through the versioned emergency process; no silent substitution or retroactive signature rewrite |
| Candidate creates many keys | Group-level uniqueness and Sybil policy; unknown groups receive no diversity credit |
| Candidate changes score with fake duties | Only finalized consensus duty records count |
| Candidate bribes voters | No off-chain popularity voting; election is protocol-derived and auditable |
| Candidate manipulates randomness | Frozen snapshot, domain-separated verifiable beacon, anti-withholding rule |
| Candidate changes key after election | Re-run proof of possession and approved rotation; no identity substitution |
| Primary and standby collude | Standby order and group constraints; no same-epoch unilateral substitution |
| Fixed operators repeatedly force a timeout | Objective conditions, public transcript, independent challenge; no timeout-only bypass |
| Network partition | No two authority sets may finalize the same operation; halt where safe quorum is unavailable |
| Community operator uses a phone that sleeps | It is unavailable; no special bypass. Operational eligibility requires measured uptime and recovery drills |
| 1,000 transactions arrive in one second | Batch into capacity-bounded blocks; one consensus operation per block vote, not one election per transaction |
| Oversized block / mempool flood | Deterministic resource limits, fee/anti-spam policy, bounded queues; no authority override |
| Clock skew or delayed messages | Height/round and signed deadlines; no local wall-clock-only election or quorum decision |
| Old snapshot restored | Independent rollback-resistant checkpoint rejects lower authority generation / fence |
| Old authority signs after rotation | Authority-set version and activation height mismatch; reject |
| Two nodes calculate different winners | Election transcript mismatch; halt activation and report deterministic fault; never choose locally |
| Score policy changes mid-election | Pinned policy hash; new policy only future epoch |
| Appeal succeeds after a new seat activates | Append a reversal / correction record; never erase history or silently rewrite the active election |

## 13. Privacy and transparency

Public state should expose only what is required to verify:
- candidate and authority public keys;
- operator-group commitments and verification status;
- score components and evidence references;
- eligibility and disqualification reason codes;
- election snapshot root, randomness proof, winner, standby order, and activation height;
- signed authority receipts and audit commitments.

Do not publish:
- private keys, recovery phrases, personal addresses, identity documents, private infrastructure IPs, secret backup locations, or KMS credentials.

Sensitive evidence may be encrypted and selectively disclosed to independent reviewers. Public verification must be possible against a proof/commitment without exposing the underlying private material where the proof system permits it.

## 14. State-root and deterministic transition requirements

Before production, the next versioned validator/Witness registry root must commit to:
- candidate registration and key bindings;
- operator-group claims and verified / unknown status;
- admission policy and evidence digests;
- score snapshots, component counters, policy hash, and observation window;
- election candidate snapshot root and randomness transcript;
- selected community authority and ordered standby set;
- current authority-set version, activation and retirement heights;
- pending appeals, suspension, revocation, and succession records;
- operation/audit checkpoint references needed to reject replay and rollback.

All maps and lists require canonical ordering, strict schemas, integer arithmetic, domain-separated hashes, duplicate rejection, and deterministic error codes.

No eligibility, election, score, stake, slash, or reward field may be maintained only in an API database or local cache. A state transition that omits a required root must fail atomically. V1/V2 historical roots and block replay must remain unchanged; this requires an explicit new version and migration boundary.

## 15. Operational independence and phone participation

A phone can participate in the broader peer-to-peer network, validate transactions, relay blocks, and potentially run a validator client if it meets the protocol's resource and uptime requirements.

A phone should not automatically qualify as one of the four Witness authorities. That role requires:
- continuously available signing service;
- protected non-exportable key custody where supported;
- monotonic anti-rollback state;
- independently administered backups and recovery;
- reliable network connectivity;
- measured latency and duty completion;
- secure update and incident-response process.

A phone may be used as an operator's management device while the authority service runs on independently controlled hardware. A future mobile authority implementation must pass the same fault-injection and key-boundary requirements as a server; it receives no weaker security standard.

## 16. Required engineering work before activation

### Phase A — protocol and threat-model closure
- Approve role-constrained 3-of-4 semantics and explicitly accept the availability trade-off.
- Specify the identity / operator-independence attestation model and its limitations.
- Specify the verifiable randomness beacon and exact anti-withholding behavior.
- Specify score policy, observation windows, tenure, cooling-off, registration and appeal windows.
- Define epoch transition and standby rules with no in-flight committee changes.

### Phase B — deterministic reference implementation
- Implement canonical candidate records and strict parsers.
- Implement snapshot construction from finalized evidence only.
- Implement deterministic eligibility and operator-group filtering.
- Implement election transcript verification against a finalized beacon proof.
- Implement seat/standby transition state machine.
- Implement role-constrained certificate verification for both INTENT and RESULT.
- Publish cross-language test vectors and independent replay fixtures.

### Phase C — adversarial and property testing
- Property-test that all nodes produce the same eligible set and winner from identical finalized inputs.
- Fuzz malformed registrations, duplicate keys, duplicate groups, unknown fields, hidden properties, invalid signatures, and non-canonical encodings.
- Simulate Sybil clusters, operator concentration, score grinding, stake borrowing, bribery, candidate churn, and colluding standbys.
- Fault-inject partitions, delayed messages, stale replicas, database rollback, key rotation, authority crash, lost acknowledgements, and concurrent succession.
- Prove that no 3-signature certificate excluding the community seat is accepted under Policy B.
- Prove that no signature is released without both matching INTENT and RESULT certificates.
- Prove that no new authority set can complete an operation started by the old set.
- Replay the complete election and authority history on two independent implementations.

### Phase D — integration and staged activation
- Add new state-root version without modifying V1/V2 behavior.
- Integrate the community seat into the real signer path only after key-provider idempotency/fencing and independent monotonic checkpoints exist.
- Deploy four genuinely independent authority operators and verify control-plane separation.
- Run a non-signing shadow election and compare every node's transcript.
- Run testnet with protected signing disabled until the complete role-constrained path passes.
- Activate only at a future, explicitly approved height/epoch with rollback-safe migration and a documented emergency halt path.

## 17. Release gates — all mandatory

The community seat is **not production-ready** until:
- election randomness is unpredictable and verifiable;
- Sybil and operator-independence assumptions are explicit and evidenced;
- candidate snapshots and scores are consensus-derived;
- all nodes independently compute the same winner;
- the community signature is required by both INTENT and RESULT certificates;
- key-provider idempotency and fencing are enforced at the actual key boundary;
- every authority has independent rollback-resistant durable state;
- epoch rotation cannot split the authority set or replay old signatures;
- adversarial tests and independent review pass;
- V1/V2 replay and state roots remain unchanged;
- operational recovery, compromise, and succession drills pass.

**Current status:** design only. Existing reputation/lifecycle modules are reference calculators, not consensus state. Existing Witness 3-of-4 coordination does not by itself prove that a community role is mandatory. Current signer/key-provider integration and independent anti-rollback anchoring remain blockers. No website is required, and no central website is proposed.
