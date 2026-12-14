# Permissionless P2P Validator Admission and Operator Diversity — Design v1

**Status:** design-only. This document does not add registration transactions, identity verification, reputation policy, or consensus rules.

## 1. Design objective

A validator should be able to join SmartNode without a project website, central account, company approval, or mandatory hosted registration service. Phones and servers may both run nodes. The network must distinguish:
- control of a validator key;
- control of a network endpoint or machine;
- reliable validator behavior;
- operational independence from other validators;
- legal or human identity, which the protocol cannot reliably establish without an external identity system.

These are different claims. A signature proves control of a key, not that the operator is a unique person or an independent organization.

## 2. Permissionless admission flow

1. The operator creates a validator key and a separate operator-management key. Keys are never reused for Witness authority or randomness-beacon DKG unless a separate security review approves it.
2. The node creates a canonical registration announcement containing chain ID, protocol version, validator public key, operator-key fingerprint, supported protocol capabilities, software version, and expiry epoch.
3. The operator signs the announcement with both keys to prove control. This proves key possession only.
4. The node gossips the announcement over authenticated P2P channels. Peers relay it without approving or rejecting the operator.
5. The operator may attach privacy-preserving evidence references for operational independence and availability.
6. Other peers can challenge malformed, replayed, conflicting, or demonstrably false claims with signed evidence.
7. Consensus finalizes only objective registration state transitions under a versioned protocol. Local peer scores never change consensus state.
8. A validator begins in a probationary state. Eligibility for high-impact committees requires finalized evidence and sufficient observation history under a public policy.

There is no central registration API. CLI and P2P messages are sufficient to create, inspect, verify, challenge, and appeal a registration.

## 3. P2P discovery without a mandatory central service

Peer discovery should support multiple independent paths:
- peer exchange from already connected peers;
- a distributed hash-table or equivalent peer-discovery overlay;
- manually entered peer addresses and QR-based peer exchange;
- optional community-operated bootstrap nodes;
- optional DNS seed lists maintained by independent groups.

No single seed, website, DNS provider, or bootstrap operator is authoritative. Seed failure must not prevent a node from joining through another path.

Anti-eclipse controls:
- maintain outbound peers across distinct network prefixes and autonomous systems where observable;
- limit the number of peers learned from one source;
- randomize peer selection using locally verifiable entropy without treating it as consensus randomness;
- retain previously verified peers across restarts;
- compare peer views and finalized headers through independent connections;
- never let peer reputation override cryptographic block and certificate verification.

A phone may bootstrap by scanning a peer QR code, importing a signed peer list, or using any available discovery path. No vendor account is required.

## 4. Operator-group evidence: what it proves and what it cannot prove

### Evidence classes

A future policy may consider several independent evidence classes:
- **Key control:** signed challenges from validator and operator keys.
- **Infrastructure control:** proof of control over distinct endpoints or infrastructure accounts, with sensitive details disclosed only to an appeal process.
- **Network diversity:** observed network prefixes, autonomous systems, hosting providers, and connection paths.
- **Operational separation:** independently controlled deployment, access credentials, backups, monitoring, and incident response.
- **Historical behavior:** finalized uptime, correct duties, timely responses, and absence of proven equivocation.
- **Independent attestations:** signed observations from other operators with their own evidence histories.
- **Public reproducibility:** reproducible builds, published node configuration hashes, and independently verifiable protocol conformance.

### Claims that must not be overstated

| Signal | What it can support | What it does not prove |
|---|---|---|
| Different public keys | Separate key control | Different people or operators |
| Different IP addresses | Network path diversity | Independent ownership |
| Different ASNs/cloud providers | Some infrastructure diversity | No shared administrator or beneficial owner |
| Different devices | Separate device possession | Independent control or no remote access |
| Stake or bond | Economic commitment | Unique identity or honest behavior |
| Long uptime | Availability history | Independence or future honesty |
| Self-declared group ID | Operator's own grouping claim | Truth of the claim |
| Peer attestations | Corroboration | Independence if attesters collude |

The protocol must never treat a nonzero hash or a self-declared group commitment as proof of independence. Unknown means unknown.

## 5. Operator-group commitment lifecycle

A group commitment is a privacy-preserving reference to a reviewed operator-control domain. It is not a real-world identity and must not contain an email, phone number, legal name, or raw infrastructure secret.

Proposed states:
- `UNKNOWN`: only key possession is proven; no independent group claim is accepted.
- `CLAIMED`: operator submitted a group commitment and evidence references.
- `CORROBORATED`: multiple evidence classes and independently controlled attestations meet the published policy.
- `CHALLENGED`: credible conflicting evidence exists; the claim cannot be used to increase committee diversity until resolved.
- `REVOKED`: finalized evidence proves the claim was fraudulent or materially false.
- `EXPIRED`: evidence is stale and requires renewal.

A transition is versioned, evidence-bound, appealable, and recorded in consensus history if it affects committee eligibility. A local database label is not authoritative.

If two validators are proven to share one operator group, committee selection treats them as one group. If evidence is uncertain, the group remains unknown rather than automatically merging or splitting identities based on a single accusation.

## 6. Anti-Sybil policy without a central identity provider

No purely cryptographic protocol can prove that two public keys belong to two different human beings. SmartNode must state this limitation openly.

A layered admission policy can raise the cost and detectability of Sybil attacks:
1. proof of control of both validator and operator keys;
2. age and finalized behavior history before high-impact committee eligibility;
3. randomized, unpredictable operational challenges;
4. independent infrastructure and operational evidence;
5. cross-attestations from operators whose own histories are established;
6. concentration caps applied to verified operator groups, not raw key counts;
7. evidence-based penalties for provable double-signing, falsified evidence, and protocol violations;
8. public challenge and appeal windows with deterministic outcomes.

No single factor should dominate. A large stake must not buy several committee seats or override proven misconduct. A low-stake phone operator must not be excluded solely for device type if it meets the same safety and availability requirements.

The policy must model adversaries who create many keys, rent many servers, control several attesters, rotate IPs, or collude across nominally separate groups. If independence cannot be established, the protocol must not claim that a committee is independent.

## 7. Reputation and trust tiers

Reputation is a bounded eligibility signal derived from finalized, reproducible evidence. It is not a vote, identity certificate, or permission for a central moderator to select validators.

Possible tiers:
- `PROBATIONARY`: key registration is valid; observation window is insufficient.
- `ELIGIBLE`: minimum finalized duty and security evidence is present.
- `TRUSTED`: sustained correct participation and no unresolved safety violation.
- `SENIOR`: longer history, successful recovery drills, and strong operational evidence.
- `INDEPENDENCE_CORROBORATED`: separate operator-control evidence has passed the published verification policy.
- `CHALLENGED` / `SUSPENDED`: evidence conflict or finalized safety violation requires resolution.

Tier changes must:
- use finalized evidence and a versioned deterministic formula;
- apply only at epoch boundaries;
- publish score components and evidence hashes, while protecting private evidence;
- avoid instant promotion or demotion from one transient outage;
- provide notice, challenge, appeal, and correction;
- never automatically change an in-flight committee or authority set.

Trust must not become a popularity contest. Peer ratings, social media, donations, and personal endorsements cannot directly raise consensus eligibility.

## 8. Committee selection interaction

The committee-selection reference model should receive a finalized snapshot in which:
- each validator's eligibility is consensus-derived;
- operator-group commitments are nonzero only when the group evidence policy has been met;
- unknown groups are not silently treated as unique independent operators;
- one verified group contributes at most one seat under the current proposed policy;
- selection randomness is finalized and independently verifiable;
- stake and reputation do not provide multiple lottery tickets.

If the snapshot contains fewer distinct verified groups than committee seats, the protocol must fail closed or use a separately approved smaller-committee rule. It must not silently duplicate a group or lower a safety threshold.

The committee-selection algorithm does not authenticate the snapshot or prove the group commitments. Those are upstream consensus responsibilities.

## 9. Privacy and appeals

Public data should be limited to:
- public keys and protocol capabilities;
- group commitment and its state;
- evidence type, version, expiry, and cryptographic digest;
- finalized score components needed to reproduce eligibility;
- signed challenges, appeal status, and finalized outcomes.

Private evidence should be encrypted for a narrowly defined review/appeal process and must not be broadcast in gossip. Do not store personal identity documents or raw infrastructure credentials on-chain.

Appeal controls:
- challenge must cite evidence and the exact claim;
- accused operator receives a signed notice and response window;
- reviewers are selected by a deterministic, conflict-aware process;
- decisions require multiple independent reviewers and public reason codes;
- a reviewer cannot secretly rewrite a score or group assignment;
- appeals do not erase historical evidence or bypass a finalized safety penalty;
- malicious or spam challenges are rate-limited without preventing valid evidence.

A privacy design must be reviewed before collecting sensitive evidence. If evidence cannot be verified without a centralized identity provider, that limitation must be explicit rather than disguised as cryptographic proof.

## 10. Adversarial scenarios

| Scenario | Expected behavior |
|---|---|
| One operator registers 100 keys | Keys prove control only; group diversity remains unknown until evidence is corroborated |
| One operator rents 100 cloud servers | Infrastructure count alone does not establish 100 independent groups |
| Several operators collude and cross-attest | Correlated attesters are treated as one evidence domain; claims remain challenged/unknown |
| A phone sleeps during a duty | It misses that duty; no automatic global punishment without finalized evidence |
| A validator is offline due to partition | No local peer can declare permanent failure; use bounded finalized evidence and epoch transition |
| A validator submits false independence evidence | Challenge, evidence review, appeal, and finalized revocation if proven |
| A reviewer is bribed | Multiple reviewers, conflict disclosures, public evidence hashes, and appeal |
| A peer list is poisoned | Multi-source discovery, peer diversity, and cryptographic chain verification |
| An attacker controls many IPs | Network diversity is only one signal, never proof of independent ownership |
| A high-reputation validator double-signs | Cryptographic evidence overrides reputation; apply the separately approved consensus penalty |
| A group loses its only active operator | Pre-elected standby and finalized epoch succession; no mid-operation replacement |
| Evidence provider disappears | Evidence expires or becomes unknown; no indefinite trust based on stale attestations |

## 11. Required implementation tests

- registration signature and chain-domain replay tests;
- duplicate validator/operator key and conflicting registration tests;
- canonical P2P encoding, malformed payload, and message-size limits;
- Sybil simulations with key farms, cloud fleets, colluding attesters, and rotating network endpoints;
- group merge/split disputes and appeal replay;
- evidence expiry, revocation, stale snapshots, and epoch boundary races;
- peer eclipse, poisoned peer exchange, partition, and bootstrap outage;
- privacy leakage and evidence access-control tests;
- deterministic snapshot reconstruction across independent nodes;
- committee selection with unknown, challenged, revoked, and corroborated groups;
- phone sleep, battery shutdown, clock drift, network switching, and recovery scenarios.

## 12. Release gates

This remains design-only until:
1. the evidence model and privacy boundary are independently reviewed;
2. operator-group claims are verified by a reproducible, multi-source process;
3. Sybil simulations establish explicit limits and residual risks;
4. challenges and appeals are deterministic and conflict-aware;
5. consensus snapshots include only finalized evidence states;
6. P2P discovery is multi-path and no single service is mandatory;
7. committee selection rejects unknown or duplicated group commitments;
8. the randomness beacon and signer integration independently pass their own release gates.

**Critical limitation:** permissionless admission does not equal Sybil resistance. SmartNode can make attacks more expensive, visible, and punishable, but it must not claim perfect one-human-one-validator identity without a trusted external identity system.
