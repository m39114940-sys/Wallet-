# Distributed Randomness Beacon Protocol — Design v1

**Status:** design proposal only. No beacon implementation, committee activation, consensus change, or signer integration is included in this document.

## 1. Goals and non-goals

The beacon must provide one publicly verifiable, unpredictable, non-grindable output for each epoch, bound to a finalized validator snapshot. Any honest full node must independently derive the same result from public protocol messages and finalized chain data.

The beacon must not depend on:
- a project website, hosted API, company-operated server, or privileged operator;
- a single validator, miner, community representative, or wallet vendor;
- caller-supplied random bytes, timestamps, transaction ordering, or local process state;
- reputation or stake giving one operator extra random-selection tickets.

This document does not select a cryptographic library or claim that a threshold-signature implementation is already available in SmartNode.

## 2. Proposed construction: threshold unique signature

Preferred research direction: a publicly verifiable threshold BLS signature with a unique output for one exact, consensus-pinned message.

Why this direction:
- a valid threshold signature for the same message has one canonical signature/output under the chosen scheme;
- combining different valid subsets must not create different randomness for the same message;
- a participant withholding its share can harm liveness, but must not be able to choose among several valid outputs;
- every node can verify the resulting signature using the epoch's distributed public key.

This is a design target, not an implementation claim. Before adoption, the project must select a maintained, audited threshold-BLS implementation, document its ciphersuite and encoding, and obtain an independent cryptographic review. Do not substitute ordinary multi-signatures, concatenated hashes of revealers, or the current variable-time VRF module without a separate security decision.

## 3. Epoch message binding

For epoch e, every signer must sign exactly one canonical message:

`SNN-RANDOMNESS-BEACON-V1 || chainId || protocolVersion || epoch || snapshotHash || previousBeacon`

Encoding requirements:
- fixed-width integers with specified byte order;
- canonical lowercase/byte encoding for hashes and public keys;
- explicit domain separation string and protocol version;
- no optional fields, JSON serialization, locale-sensitive sorting, or ambiguous concatenation;
- reject any message whose fields do not match finalized consensus state.

The snapshot must be finalized before the epoch beacon message can be signed. It includes the eligible validator IDs, independently verified operator-group evidence references, authority public-key commitments, and the exact threshold public key for this epoch. A signer must not accept a caller-provided snapshot hash.

## 4. Distributed key generation and rotation

The threshold public key must be created by a distributed key generation (DKG) protocol. No coordinator may ever know the full private key.

Required DKG properties:
1. authenticated peer-to-peer messages and transcript domain separation;
2. public verification of each dealer's polynomial commitments and each participant's share;
3. complaints and disqualification rules that are deterministic and replayable;
4. a transcript hash finalized by consensus before the key is active;
5. threshold and participant set fixed for the full epoch;
6. refresh/rotation that preserves the key or creates a new key through a separately finalized DKG;
7. no silent replacement of missing participants and no lowering of the threshold;
8. erasure and recovery procedures that do not permit a backup operator to reconstruct the whole key.

A DKG coordinator may relay messages but must not choose participants, alter complaints, rewrite transcripts, or certify its own result. Every node verifies the same transcript.

The exact threshold (for example, a value greater than two-thirds of the DKG committee) remains a protocol parameter requiring analysis. It must not be inferred from the existing validator-weight quorum or Witness 3-of-4 rule.

## 5. Beacon protocol phases

1. **Snapshot finalization:** consensus finalizes the epoch participant snapshot and its hash.
2. **DKG readiness:** nodes verify the epoch DKG transcript and threshold public key.
3. **Request:** any peer can broadcast the canonical beacon request for the epoch.
4. **Share generation:** eligible participants independently verify the request and produce one threshold-signature share.
5. **Share verification:** every receiving node verifies each share against the participant's public verification key and the exact message.
6. **Combination:** any peer may combine a sufficient set of valid shares. The combiner is untrusted.
7. **Output verification:** every node verifies the combined threshold signature against the finalized group public key and canonical message.
8. **Finalization:** consensus commits the beacon output and transcript reference. The output becomes eligible for later committee selection only after finalization.

No node trusts a combiner's assertion. The signature is the proof.

## 6. Failure and withholding policy

Safety takes precedence over liveness.

- Fewer than threshold valid shares: no output is accepted.
- Invalid or duplicate shares: reject and retain evidence.
- Shares for another epoch, snapshot, chain, or previous beacon: reject.
- Conflicting outputs for the same exact message: treat as a cryptographic/protocol alarm; halt beacon acceptance and preserve evidence. Do not pick the first or most popular output.
- Network partition: each side may collect shares, but no side can lower the threshold. If neither reaches threshold, the beacon stalls.
- Delayed shares: accept only within the epoch's consensus-defined window; late shares cannot rewrite a finalized output.
- Participant outage: do not switch to a weaker algorithm or accept a caller-supplied seed.

A threshold-signature system should yield the same output regardless of which valid threshold subset combines. This property must be tested against the chosen implementation, not assumed from an API name.

## 7. Committee selection and anti-grinding

The beacon participant set must be selected from a snapshot committed before the relevant beacon output is known. The selection algorithm in the committee-selection reference model must consume only finalized snapshot data and a finalized beacon output.

Controls:
- one verified operator group contributes at most one committee seat unless a separately reviewed policy explicitly permits otherwise;
- unknown group identity is not treated as independent;
- stake and reputation affect eligibility only under a finalized policy; they do not create repeated lottery tickets;
- candidate registration closes before the snapshot commitment;
- no candidate may submit many identities and later choose which one to reveal;
- selection transcript and rejected candidates remain publicly auditable;
- no local clock, mempool order, transaction hash chosen by the proposer, or caller random value enters the seed.

The threshold-signature beacon does not solve Sybil identity. Independent operator-group evidence and permissionless admission remain separate hard requirements.

## 8. Phones, servers, and availability

Phones may run full nodes, relay P2P messages, validate beacon outputs, and participate in ordinary network operation. A phone may be eligible for threshold signing only if it can satisfy the same key protection, uptime window, durable-state, anti-rollback, and recovery requirements as any other signer.

Do not grant a phone extra trust because it is a phone or deny a server trust because it is a server. Evaluate evidence and operational controls. For constrained or intermittently connected devices, prefer observer/relay roles or pre-elected standby status rather than weakening the threshold.

No central hosted service should be required to discover peers, request shares, combine signatures, or verify outputs.

## 9. Adversarial analysis

| Attack | Required defense | Residual risk |
|---|---|---|
| Last-share withholding | Unique output; fixed threshold; fail closed | Liveness loss if threshold unavailable |
| Share forgery | Per-share cryptographic verification | Library or implementation flaw |
| Share replay | Exact chain/epoch/snapshot/message binding | Canonical encoding mistakes |
| Snapshot grinding | Snapshot finalized before beacon request | Governance/admission capture before snapshot |
| Participant Sybil attack | Independently verified operator groups | No perfect global identity oracle |
| DKG dealer equivocation | Public commitments, complaints, transcript finalization | DKG protocol complexity |
| Coordinator censorship | Permissionless relaying and independent combination | Network-wide partition |
| Threshold collusion | Threshold assumption, operator diversity, key rotation | Coalition at or above threshold can sign |
| Old-key/backup rollback | Epoch-bound keys, monotonic state, anti-rollback recovery | Compromised external key custody |
| Beacon fork | One canonical message and one unique output; finality binding | Consensus finality failure |
| Emergency fallback manipulation | No weaker fallback accepted | Beacon may stall |

## 10. Interaction with the four Witness authorities

The community Witness role and the randomness beacon serve different purposes.

- The beacon selects committees; it does not authorize protected ledger operations.
- The four Witness authorities authorize operation-bound INTENT and RESULT according to their separate role-constrained policy.
- A valid beacon cannot replace a missing community signature.
- The three other Witness authorities cannot bypass the community seat by changing the beacon.
- Community standby succession must use its separately finalized epoch transition; it must not change the beacon participant set mid-epoch.

No beacon key or committee may be silently reused as a Witness authority key.

## 11. Required tests before implementation

Cryptographic vectors:
- valid and invalid threshold shares;
- exact threshold and threshold-minus-one;
- all valid threshold subsets produce byte-identical output;
- malformed point encodings, identity points, subgroup failures, and non-canonical encodings;
- wrong domain, chain, epoch, snapshot, or previous beacon;
- DKG transcript mismatch, complaint, dealer equivocation, and invalid share.

Distributed fault injection:
- message loss, duplication, reordering, delay, and partitions;
- coordinator disappearance and malicious relay;
- share withholding by up to threshold-minus-one participants;
- conflicting DKG transcripts and stale snapshots;
- restart from old backups and monotonic-counter rollback;
- epoch boundary races and late shares;
- adversarial participant sets with concentrated operator control.

Cross-implementation:
- at least two independently maintained implementations verify the same public vectors;
- deterministic test vectors are pinned in the repository;
- fuzz canonical encodings and all parser boundaries;
- independent cryptographic audit before any mainnet consideration.

## 12. Release gates

The beacon remains design-only until all are true:
1. cryptographic scheme and maintained implementation selected;
2. independent cryptographic review completed;
3. DKG and complaint protocol specified and tested;
4. operator-group identity evidence is independently verified;
5. snapshot and beacon finality are consensus-pinned;
6. anti-withholding and partition behavior is fault-tested;
7. full nodes can verify without a hosted service;
8. committee selection consumes only finalized beacon outputs;
9. signer and Witness v2 integration has separate operation-bound authorization;
10. rollback-resistant key custody and recovery are demonstrated.

**Non-goal:** do not claim SmartNode is more decentralized or secure than Bitcoin merely because it has a randomness beacon. Security depends on the actual threshold assumptions, operator diversity, admission resistance, consensus finality, key custody, and production implementation.
