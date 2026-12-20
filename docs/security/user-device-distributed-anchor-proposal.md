# Validator-device distributed rollback-anchor proposal

**Status:** owner-approved direction for design work; proposal only. Not implemented, deployed, or activated.
**Scope:** distributed storage, gossip, freshness checking, and anti-rollback evidence for signer/Witness safety state.
**Release boundary:** Testnet design and disposable experiments only after separate review. No Mainnet, Genesis, consensus, validator-set, economic, or key-activation changes are authorized here.

## 1. Owner direction

Reuse the devices already participating as SmartNode transaction/block auditors (validators or audit-capable nodes) as the decentralized replication and verification layer for checkpoint evidence. Do not create a separate standalone phone network, separate membership system, or parallel consensus network. Do not make one company, cloud account, server, or fixed operator group the sole holder of the newest security state.

An already enrolled audit-capable participant's phone, laptop, desktop, or independently operated node may:
- retain signed checkpoint history and its predecessor links;
- verify checkpoint signatures and chain/genesis/policy bindings locally;
- gossip checkpoint bytes and signed observations to peers;
- report stale, conflicting, malformed, or unavailable checkpoint views;
- help other peers recover checkpoint history from multiple sources.

This direction does **not** mean every device is automatically a trusted signer or a Witness authority. Device participation, checkpoint storage, checkpoint attestation, validator status, and consensus voting are separate privileges.

## 2. Threat model and honest limitation

The design aims to make rollback or forged checkpoint acceptance require compromise/collusion beyond one device, one operator, or one storage provider, under a stated and tested membership/quorum model.

It cannot promise that an attack requires compromising millions of devices. Device count alone does not prevent Sybil attacks, collusion, malicious software updates, supply-chain compromise, or a common cloud/ISP/control-plane failure.

A device is not a trustworthy monotonic clock or immutable storage device merely because it belongs to a user:
- phones can be rooted, reset, reinstalled, cloned, restored from backups, or run modified clients;
- app storage can be rolled back with the device backup;
- device keys may be exportable or lost;
- devices may be offline for long periods or share one owner, household, network, cloud backup, or software supply chain.

Therefore, local device state is evidence/cache, not an independent anti-rollback root by itself.

## 3. Three-layer architecture

### Layer A — reuse the existing auditor/validator peer network

The existing SmartNode auditor/validator peer network carries canonical, signed checkpoint objects alongside ordinary audit duties. Eligible audit participants store and verify the same checkpoint chain using their existing peer identities, authenticated connections, peer discovery, and lifecycle. This is an added audit responsibility, not a second overlay with separate enrollment or a separate phone-only network.

Replica peers are untrusted sources. A client must verify every checkpoint and signature locally; receiving a checkpoint from many peers does not make it valid. Peers must not be able to rewrite, truncate, or silently replace a signed history.

### Layer B — derive audit evidence from existing participants (future gate)

If the protocol later requires a threshold attestation, select a bounded, rotating subset from the existing eligible auditor/validator set—not from arbitrary newly created phone identities. This requires the project to specify and review:
- Sybil-resistant admission and the unit of independence (person, operator, device, or another measurable entity);
- committee selection using unpredictable, publicly verifiable randomness;
- a threshold and fault model with quorum-intersection proof;
- duplicate-owner/device and correlated-failure controls;
- identity/key enrollment, revocation, rotation, and recovery;
- membership snapshots and delayed activation rules.

Do not use "one public key = one independent user" as an admission rule. Do not treat device attestation, phone number, IP address, or wallet balance alone as proof of a unique human or independent operator. Hardware attestation may be an optional risk signal, never the only admission path.

No committee size, threshold, stake amount, identity provider, or randomness source is selected by this proposal. In particular, do not copy the separate Witness 3-of-4 threshold or the governance council 4+4 seats into this committee.

### Layer C — signer safety gate

The signer continues to require authenticated, fresh, quorum-backed evidence before a new protected signing transition. Device gossip and local cache alone cannot authorize signing.

The signer must reject:
- a checkpoint for another chain ID or Genesis hash;
- invalid, duplicate, revoked, or below-threshold attestor signatures;
- stale sequence, broken predecessor digest, conflicting valid checkpoints, or policy-version rollback;
- a checkpoint that does not match the locally replay-verified chain at the stated height/hash;
- an unknown or ambiguous update outcome;
- a freshness check that cannot meet the approved policy.

Ordinary nodes may continue verifying and relaying already committed chain data when this control plane is unavailable. Protected validator signing halts safely when authoritative freshness cannot be established.

## 4. Checkpoint object and monotonic rules

The canonical signed checkpoint should bind at least:
- domain and protocol version;
- chain ID and canonical Genesis hash;
- checkpoint policy and membership-set version;
- strictly increasing sequence;
- finalized block height and block hash;
- previous checkpoint digest;
- operation/transition identifier;
- attestor identities and threshold certificate, in a canonical envelope.

All encodings must be deterministic and domain-separated. Unknown fields, duplicate fields, non-canonical encodings, integer overflow, and ambiguous optional values must be rejected.

A valid checkpoint extends the prior accepted checkpoint. No device may lower its stored high-water sequence or accept a different predecessor chain merely because a peer, mirror, backup, or operator supplied it.

A device that has been offline cannot prove that its cached checkpoint is still the newest one. On reconnect it must synchronize from multiple peers and satisfy the approved freshness/quorum policy before it can contribute an attestation. It must not attest from a stale cache.

## 5. Anti-Sybil and independence requirements

Before user devices can count toward an attestation threshold, the protocol needs an explicit admission model. It must account for:
- one actor creating many keys/devices;
- one actor controlling many apparently unrelated devices;
- rented, emulated, farmed, or remotely controlled devices;
- devices sharing one administrator, cloud account, backup domain, ISP, ASN, region, or software distribution channel;
- compromised enrollment/revocation authorities;
- selective denial of service against committee members.

The system should measure and limit correlated control where practical, while acknowledging that perfect proof of unique humans is not available from cryptographic keys alone.

Admission must be privacy-preserving and minimize collection of personal data. Do not require public disclosure of a user's real-world identity or precise location as a default. Do not expose a device's private key to the network.

## 6. Random committee selection

A committee must not be chosen by a single server or by a participant after seeing candidate outcomes. Selection must be deterministic for all honest nodes, unpredictable before the selection window closes, publicly verifiable, and resistant to selective withholding or rerolling.

The current SmartNode VRF work is not, by itself, proof that a production-safe committee randomness pipeline exists. The selected VRF option and its consensus integration must be independently reviewed before being used here. Until then, committee selection remains unimplemented.

## 7. Network, storage, and device constraints

- Use phones already admitted to SmartNode auditing as lightweight checkpoint verifiers/replicas where their hardware and uptime permit; do not require phones to stay online continuously. Keep the existing auditor membership and peer network as the source of eligibility.
- Allow laptops, desktops, and full nodes to retain larger histories and serve repair data.
- Bound disk use with authenticated snapshots plus a verifiable checkpoint chain; snapshots never replace signature and predecessor verification.
- Use encrypted local storage where available, but do not mistake encryption at rest for anti-rollback protection.
- Rate-limit peer requests, bound message sizes, use authenticated transport, and defend against eclipse, spam, replay, and resource exhaustion.
- Do not punish a device merely for going offline; remove it from an active committee when its participation window expires under a deterministic rule.
- Do not let a device's local clock determine checkpoint order or committee fairness.

## 8. Failure policy

| Condition | Required behavior |
| --- | --- |
| One or several replica devices go offline | Continue if the approved attestation quorum and freshness policy remain satisfied. |
| Too few eligible attestors remain | No new protected signing; do not lower threshold automatically. |
| Conflicting valid checkpoints at one sequence | Halt protected signing and preserve evidence for incident review. |
| Device returns with an older backup | Treat it as stale; reconcile against the accepted checkpoint chain before participation. |
| Peer sends malformed or unsigned data | Reject and rate-limit; never update high-water state. |
| Network partition prevents fresh quorum | Ordinary chain verification may continue; protected signing stops. |
| Committee-selection randomness is biased, withheld, or unverifiable | Do not select a committee or authorize a checkpoint. |
| Enrollment/Sybil controls are unavailable or compromised | Freeze committee changes; preserve last verified policy and fail closed for new attestations. |

## 9. Relationship to existing SmartNode components

This proposal supplements, and does not silently replace:
- the validator's local anti-equivocation journal;
- the existing Witness v2 INTENT/RESULT protocol work;
- the signer-side quorum coordinator;
- external finality checkpoint design;
- the separate governance council design;
- consensus validator membership and consensus quorum.

The current single-host Witness file backend is not a distributed device mesh and is not a rollback-resistant high-water anchor. The current 4-authority Witness design is not automatically equivalent to a user-device committee. These boundaries must remain explicit until an approved migration plan exists.

## 10. Phased implementation gates

### Phase 0 — design (this proposal)
Document roles, threats, data formats, privacy constraints, and unresolved policy choices. No runtime changes.

### Phase 1 — passive Testnet auditor integration prototype
Extend the existing auditor/validator node path to receive, store, verify, and gossip already-authorized checkpoint objects using existing peer identities and transport. No new phone network, enrollment registry, committee voting, or signer authorization is introduced. Test stale snapshots, malicious auditors, replay, malformed data, offline/rejoin, storage exhaustion, and privacy leakage.

### Phase 2 — controlled attestation experiment
Only after explicit approval of Sybil admission, independence measurement, randomness, committee size, threshold, key lifecycle, and quorum proof. Use disposable Testnet keys and no real funds. Run independent implementations and adversarial simulations.

### Phase 3 — signer integration
Only after the committee protocol has a reviewed safety proof and production-grade anti-rollback persistence. Integrate through the mandatory Witness v2 signing gate; no legacy bypass. Require exact INTENT quorum before key use and exact RESULT quorum before signature release.

### Phase 4 — independent review and launch decision
Require external cryptographic/security review, multi-region device diversity evidence, partition/Byzantine/rollback drills, reproducible builds, incident/recovery procedures, and a separate explicit launch approval. Testnet success does not authorize Mainnet.

## 11. Acceptance criteria

Do not claim the user-device anchor is production-ready until:
1. a documented Sybil and correlated-control model exists;
2. committee selection is unbiased and publicly verifiable;
3. quorum intersection and Byzantine fault assumptions are formally reviewed;
4. old snapshots and offline devices cannot authorize stale signing;
5. conflicting checkpoints halt protected signing;
6. key enrollment, rotation, revocation, and recovery are safe;
7. resource, privacy, eclipse, spam, and denial-of-service limits are tested;
8. the actual signer entry points require the verified checkpoint quorum;
9. independent reviewers approve the protocol and implementation.

**Current result:** owner direction refined to reuse the existing SmartNode auditor/validator network. This remains a design proposal. No new device is enrolled, no separate network or committee is active, no production signing path is changed, and no Testnet/Mainnet behavior is activated.
