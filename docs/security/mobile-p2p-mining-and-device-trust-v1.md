# Mobile P2P Mining and Device Trust Protocol v1

**Status:** Draft architecture proposal. Not activated. No Genesis, consensus, reward, validator-set, Testnet, Mainnet, or key-policy changes.

## Goals

1. Let an ordinary phone contribute useful proof-of-work with one clear Start/Stop control, conservative power use, and no mandatory account, hosted mining pool, central website, or central application operator.
2. Let phones strengthen the network as independently verifiable observers and relays without silently granting them validator or signer privileges.
3. Make every peer follow the same cryptographic message-validation rules while keeping capability, role, and trust evidence separate.
4. Ensure that one compromised phone, peer, bootstrap source, or operator cannot rewrite accepted history or manufacture network-wide trust.

## Non-goals and hard boundaries

- A phone miner is not automatically a validator, auditor, Witness authority, or consensus voter.
- Device count, uptime, IP address, user-agent, self-reported hardware, and a miner ID are not proof of honesty or unique physical devices.
- No mandatory central pool, account service, remote attestation vendor, app store, DNS seed, or hosted website.
- No device fingerprinting or broad Android permissions. Do not collect location, contacts, microphone, camera, or persistent hardware identifiers.
- Do not promise profitability, guaranteed rewards, thermal safety, or Sybil resistance from client-side checks.
- This proposal does not activate PoW on the current Testnet or change any existing consensus parameters.

## Roles: one protocol, separate privileges

| Role | Minimum capability | Allowed actions | Explicitly forbidden |
|---|---|---|---|
| Light phone miner | HTTPS, Web Crypto SHA-256, BigInt, worker support | Verify signed/committed job fields, search a bounded nonce range, submit proof, verify acknowledgement | Vote, sign blocks, alter target, issue jobs, claim finality |
| Phone observer | Light-client verification and bounded storage | Verify block certificates/checkpoints, compare independent peers, gossip signed evidence | Finalize blocks or declare a peer malicious from one unverified report |
| Phone relay | Observer checks plus network availability | Forward bounded, authenticated messages and signed checkpoints | Rewrite messages, change chain context, become trusted by forwarding volume |
| Full auditor node | Full deterministic validation, durable state, stable identity | Replay blocks, verify consensus and proofs, publish signed observations | Obtain validator authority automatically |
| Validator / Witness | Existing separately approved enrollment and hardened key custody | Only the existing authorized consensus or Witness operations | Derive authority from phone participation, hashrate, reputation, or device count |

A device may implement more than one role only when it independently satisfies each role's requirements. The user must be able to disable mining while retaining observer/relay functions.

## Decentralized operation without a mandatory service

- A participant chooses a peer address supplied by a person they trust, a local community, a QR invitation, or a peer learned from an already authenticated peer. A self-hosted node can publish the static browser client from its own HTTPS origin.
- Bootstrap lists and public mirrors may exist as optional convenience only. The protocol must remain usable when every listed bootstrap endpoint disappears.
- Peer discovery is untrusted gossip. Learned addresses remain candidates until TLS pinning, node-identity challenge/response, chain-id binding, and trust policy succeed.
- No single peer is authoritative for chain state. A phone compares signed checkpoints from multiple independently administered peers and validates certificates against the chain's consensus rules.
- The client must clearly display the connected peer(s), chain ID, last verified height, and whether the view is single-source or independently cross-checked.
- A central pool is not required. Work commitments are gossiped by nodes participating in the existing block-proposal protocol. Any peer may relay a commitment, but relaying does not make it valid.
- The proposer remains a protocol role for a particular height/round, not a permanent mining company or global coordinator. Existing consensus rules determine which proposal is eligible.

## Mobile mining flow

1. **Compatibility check:** Test required browser APIs rather than trusting the OS version string. If unsupported, explain why and offer observer-only mode.
2. **User consent:** Start only after an explicit user action. Default to one worker, low duty cycle, small batches, and pause when the page is hidden or the device is under power-saving mode.
3. **Power guard:** Pause on low battery (default threshold 20%, unless charging), charging-state uncertainty, repeated worker stalls, or user-reported heat. Browser APIs cannot reliably measure CPU temperature; never claim thermal protection is guaranteed.
4. **Job validation:** Check schema, chain ID, height, parent hash, Merkle root, target, expiry, and commitment. The target comes from protocol-derived candidate data, never from a miner-supplied value.
5. **Bounded work:** Search short nonce chunks and yield between chunks. Keep the UI responsive. Persist progress only as best-effort local recovery; never treat local storage as trusted consensus state.
6. **Submission:** Submit only the job ID and nonce plus the lease/assignment token if the selected transport uses one. Never submit a block, signature, validator identity, or arbitrary target.
7. **Server/peer verification:** The receiver independently recomputes the PoW, checks the job is current and the nonce is permitted, and applies replay protection. Client-side success is not acceptance or finality.
8. **Stop/recover:** Stop immediately on user request, stale job, expiry, chain-tip change, or safety guard. After an ambiguous timeout, retry only the exact same submission identity; do not silently invent a new proof or claim a reward.

### Avoiding a central lease allocator

The current browser-miner draft uses a single proposer's in-memory nonce leases. That is a useful compatibility step but is not a decentralized global scheduler and is vulnerable to restart loss and Sybil-created miner IDs.

For a future protocol revision, compare these alternatives before implementation:
- **Duplicate-tolerant search:** allow overlapping work; accept only one valid proof for a job and treat duplicates as harmless waste. This is the simplest safe baseline and needs no global allocator.
- **Deterministic work partitions:** derive disjoint ranges from a versioned job commitment and an ephemeral miner public key, with explicit collision handling and a nonce representation that supports the partition space. Do not assume random client IDs provide uniqueness.
- **Peer-gossiped assignments:** optional efficiency layer; signed, short-lived assignment receipts are hints, not a source of consensus truth. Conflicting assignments must not invalidate a mathematically valid proof unless the consensus protocol explicitly specifies this rule.

No assignment method may let a miner choose the target, block contents, timestamp, or chain tip. A miner can always ignore client restrictions; the receiving node must validate everything.

## Uniform peer trust and anti-tamper protocol

Every network message is processed through the same mandatory validation pipeline:

1. **Transport identity:** TLS 1.3 with pinned peer certificate fingerprint where the trust model requires it; bind the certificate to a stable public-key node identity using a fresh challenge-response.
2. **Domain separation:** sign canonical, versioned messages containing protocol domain, chain ID, Genesis hash, sender identity, sequence/nonce, expiry, and payload hash. Reject cross-chain and cross-protocol replay.
3. **Canonical encoding:** strict schema, duplicate-key rejection, bounded lengths, canonical serialization, and deterministic hashing before signature verification.
4. **Freshness and replay:** per-peer monotonic sequence/high-water tracking, short expiry windows, duplicate suppression, and durable persistence for safety-critical operations. Unknown freshness state fails closed for signing.
5. **State verification:** verify block ancestry, transaction/state roots, PoW, validator signatures, checkpoint certificates, and committed-prefix invariants independently. Never trust a peer's claimed height or score.
6. **Resource limits:** bounded message size, connection count, queues, CPU work, request rate, and sync bytes. Apply fair per-identity limits while accounting for shared mobile carrier NAT.
7. **Evidence handling:** invalid cryptographic proofs are machine-verifiable evidence. A peer accusation is not evidence by itself.
8. **Quarantine:** quarantine only on reproducible, attributable protocol violations. Require local verification and, for severe network-wide sanctions, corroboration from independent observers. Preserve evidence and allow appeal/recovery for false positives.
9. **Recovery:** persist critical anti-equivocation/high-water state; detect rollback and conflicting valid statements. A normal backup or file hash is not a hardware monotonic anti-rollback anchor.
10. **Upgrade safety:** version protocol changes, require explicit activation rules and compatibility windows, and reject downgrade/replay across protocol versions.

## Trust model: objective evidence, not a popularity score

Use separate, explainable dimensions rather than one opaque trust number:

- **Identity confidence:** whether key ownership and transport binding were proven.
- **Protocol correctness:** locally verified valid/invalid messages and reproducible fault evidence.
- **Availability:** recent successful responses, with decay and allowance for mobile sleep/offline periods.
- **Independence:** operator/network diversity evidence where available; never infer independence solely from different IP addresses.
- **Capability:** measured ability to verify/replay/relay within resource limits; capability is not honesty.
- **History:** signed, auditable records of protocol behavior, with bounded retention and privacy controls.

Only protocol correctness evidence can trigger cryptographic quarantine. Low availability or low capability reduces routing preference; it must not be treated as malicious behavior. No trust score may create voting weight, validator status, mining reward, or Witness authority.

## Detecting manipulation and coordinated attacks

- Detect equivocation by comparing two valid signed statements from the same identity for the same chain/height/round/sequence.
- Detect replay with domain separation, chain/Genesis binding, operation IDs, expiry, and persisted high-water marks.
- Detect forged work by recomputing the canonical PoW hash and checking target, job commitment, parent, and expiry.
- Detect false checkpoints by verifying the complete certificate and comparing with independent peers; a checkpoint endpoint response alone is untrusted.
- Detect eclipse attempts using multiple independently sourced peers, diversity-aware sampling, outbound and inbound peer rotation, and warnings when all views share one operator/network.
- Detect Sybil flooding through bounded admission, proof-of-work/cost-based abuse throttles where appropriate, per-identity quotas, and diversity-aware peer selection. IP limits alone are not Sybil resistance.
- Detect rollback by comparing monotonic signed sequence/checkpoint history across independent stores. If the anti-rollback anchor is unavailable, disable production signing rather than claim protection.
- Never punish a peer solely because it disagrees with one observer; first distinguish a valid fork, stale peer, clock drift, network partition, and provable invalid signature.

## PQC and cryptographic agility

- Keep the current signature and TLS identity scheme explicitly versioned; do not silently replace algorithms.
- Design a staged hybrid-signature envelope so classical and post-quantum signatures cover the same canonical message and domain. Verification policy, key sizes, fragmentation, CPU, memory, and mobile energy cost must be benchmarked.
- Use a reviewed standard implementation and published test vectors. Do not invent a home-grown post-quantum primitive or treat a library dependency as completed PQC integration.
- Until hybrid verification is implemented and activated through a reviewed upgrade, report PQC status as not active.

## Mobile privacy and safety defaults

- No location, contact, camera, microphone, notification, or advertising permission is required for mining or auditing.
- Use ephemeral miner identifiers by default. A stable auditor identity is opt-in and separate from mining identity.
- Do not fingerprint hardware or use battery/CPU hints as identity.
- Default to one worker and low duty cycle; expose pause, stop, and observer-only modes.
- Do not run hidden mining in the background. Background suspension must stop or pause work cleanly.
- Do not store private validator/Witness keys in browser storage or on ordinary mining phones.

## Required implementation gates

Do not mark this protocol complete until all of these are demonstrated:

1. A self-hosted, same-origin phone client works without a mandatory central account, pool, or hosted service.
2. At least two independently administered nodes can gossip the same valid job and verify a proof without a central lease allocator.
3. Duplicate and replay submissions are harmless across restart and multi-node propagation.
4. A malicious miner cannot alter target, chain ID, parent, timestamp, or candidate commitment.
5. Mobile tests cover Android 9-era browser capabilities, low RAM, low battery, tab suspension, network loss, thermal throttling, and shared NAT. Actual device measurements are required; emulation alone is insufficient.
6. A phone observer detects a conflicting signed checkpoint, verifies evidence, and refuses to treat a single peer's claim as finality.
7. Sybil/eclipsing simulations include many ephemeral identities, shared NAT, malicious bootstrap peers, and partition/recovery.
8. Quarantine tests prove that false accusations and ordinary offline behavior do not ban honest phones.
9. Critical sequence/high-water rollback tests cover crash, restore, stale snapshot, equivocation, and unavailable anti-rollback anchor.
10. Security review confirms that mobile participation never grants consensus, signer, or Witness privileges.

## Existing implementation status and known gaps

- Existing mainline has a peer identity/trust-list model, TLS pinning, challenge-response, bounded peer admission, and a PeerGuard keyed by pinned TLS fingerprint.
- Existing mining engine has a strict job contract, submission registry, external HTTPS transport, and server-side PoW verification.
- Draft PR #371 adds a browser/mobile PoW client and per-proposer pseudonymous nonce leases. It is not a decentralized global scheduler; lease and idempotency state are in memory.
- Draft PR #370 adds a read-only audit checkpoint endpoint. Its response is not a signed global freshness proof and does not turn a wallet-only phone into a full auditor.
- The current phone client needs actual Android 9 device testing. Browser-reported CPU/RAM/battery information is incomplete and cannot provide reliable thermal telemetry.
- Full multi-peer job gossip, cross-node durable replay coordination, independently verifiable phone checkpoint quorum, anti-rollback hardware/external anchor, and end-to-end PQC hybrid activation remain separate work.

## Recommended implementation sequence

A. Keep PR #371 as a non-activated browser compatibility layer; do not merge or activate until its dependencies and review are complete.

B. Implement duplicate-tolerant, peer-gossiped job propagation and multi-node proof acceptance first. Avoid a global scheduler until measurements show it is necessary.

C. Add a phone observer mode that verifies certified checkpoints from multiple independent peers, with explicit single-source warnings and no signing authority.

D. Add objective evidence records and quarantine rules with false-positive protections.

E. Add restart-safe, cross-node replay/high-water storage and a real anti-rollback trust anchor for any production signer path.

F. Benchmark hybrid PQC on representative low-end phones before selecting activation policy.

**Owner decisions still required:** exact PoW activation scope and parameters, acceptable phone battery/thermal defaults, whether persistent observer identity is opt-in, and the required independent-peer threshold for warning versus quarantine. Until approved, this document is design-only.


## Peer-to-peer work distribution: concrete message protocol

This section defines a proposed transport-independent gossip contract. It is not active consensus code. A node may expose the same messages over its existing authenticated peer channel; it must not introduce a new mandatory pool endpoint.

### Message envelope

Every gossip message is encoded canonically and carries:

- `protocol`: fixed domain string `snn-mobile-work-gossip-v1`.
- `chainId` and `genesisHash`: exact network binding.
- `messageType`: one of `WORK_ANNOUNCE`, `WORK_REQUEST`, `WORK_RESPONSE`, `WORK_SOLUTION`, `WORK_STATUS`, `WORK_REJECT`.
- `senderNodeId`: identity derived from the authenticated node key, not a caller-provided miner ID.
- `messageId`: domain-separated hash of the canonical envelope body.
- `sequence` and `expiresAt`: replay/freshness controls.
- `hopLimit`: bounded gossip forwarding budget.
- `bodyHash` and node signature: signature covers the protocol domain, chain/genesis, message type, sender, sequence, expiry, hop limit, and body hash.

A mobile miner may remain anonymous to the P2P layer if it connects through a peer, but the peer must rate-limit that local session. Do not mistake a miner session ID for a cryptographic node identity.

### Work announcement

A valid `WORK_ANNOUNCE` contains the complete immutable job commitment and the consensus proof that the candidate is eligible under the currently active protocol. The receiver checks:

1. chain ID and Genesis hash match its locally configured network;
2. sender identity and signature are valid for the authenticated peer;
3. message sequence is fresh and message expiry/hop limit are within policy;
4. job fields and commitment recompute exactly;
5. height, parent hash, timestamp, and target match locally derived chain state;
6. the candidate/proposer authorization is valid under the existing consensus rules;
7. the job is not stale, expired, or for a different fork.

A receiver must reject an announcement if any check fails. It must not accept a target supplied solely by the announcing peer. If the receiver is behind or partitioned, it requests the missing certified chain context and does not start mining on an unverified candidate.

### Gossip and discovery

- An authenticated peer forwards a valid announcement to a bounded, rotating subset of authenticated peers, excluding the sender and peers that already acknowledged the same message ID.
- Each node keeps a bounded, expiring seen-message cache keyed by message ID. The cache is an optimization only; all cryptographic and chain checks still run on receipt.
- Forwarding decrements hopLimit. A message with zero remaining hops may be processed locally but is not forwarded.
- A node must not forward an invalid, expired, wrong-chain, or unverified candidate.
- Peer selection should rotate across independently configured identities and network paths where possible. Do not treat different IPs as proof of different operators.
- A phone asks any authenticated peer for currently eligible work. It may query several peers and compare identical job IDs and chain context. It should not mine if peers disagree on the parent or target; it switches to observer mode and reports a conflict with evidence.
- Bootstrap peers are optional discovery hints only. A node must be able to add peers manually and continue through authenticated gossip if every public bootstrap disappears.

### Work request and response

A `WORK_REQUEST` contains only supported protocol versions, local chain ID/Genesis hash, last verified height/hash, device capability class, and a bounded request nonce. It must not include a hardware fingerprint, location, contacts, or a stable phone identifier.

A `WORK_RESPONSE` may contain one or more already validated announcements and the minimum certified chain context needed to verify them. It must not ask the phone to trust a server-supplied target, reward, or claimed finality. Response size and item count are bounded.

### Solution propagation and duplicate handling

- A miner sends `WORK_SOLUTION` to one or more authenticated peers, carrying the exact job ID, nonce, and proof hash. The miner's transport identity is not part of the PoW result and must not affect validity.
- Each receiving node independently checks the job commitment, current parent, consensus eligibility, expiry, canonical PoW hash, and target. It does not trust a remote acceptance acknowledgement.
- A valid proof is converted into the ordinary candidate-block path and gossiped as a candidate for independent validation. Existing consensus/finality rules decide whether it is accepted.
- The same valid solution arriving from multiple peers is a duplicate delivery, not evidence of fraud. Deduplicate by the domain-separated submission ID and candidate block hash; return the same local acknowledgement where possible.
- Do not require a globally shared mutable nonce-lease database. Duplicate search wastes some energy but avoids making a central lease allocator or shared database a safety dependency.
- A local durable store may reduce duplicate work after restart, but it is not global truth. If local state is lost, peers still verify the proof from the job and candidate data.
- If two different valid candidates compete for the same height, do not punish their miners automatically. Resolve the conflict using the already approved consensus fork-choice/finality rules; retain both signed evidence records for auditors.

### Failure and adversarial cases

| Scenario | Required behavior |
|---|---|
| One peer lies about target | Reject: target must be locally derived from consensus context. |
| Peer sends an old job | Reject as stale/expired; do not penalize unless the message is provably malicious rather than delayed. |
| Peer replays a solution | Idempotently identify the same submission; never pay/credit twice. |
| Peer floods fake work | Signature/schema/rate/size checks before expensive PoW verification; bounded queues and per-identity limits. |
| Malicious bootstrap eclipses a phone | Warn on single-source view; compare independent authenticated peers and retain manual peer entry. |
| Peers disagree on parent hash | Stop mining on that job, verify certified ancestry, and report the conflicting signed statements. |
| One node goes offline | Another authenticated peer can serve the same announcement; no single scheduler is required. |
| All peers are offline | Pause mining. Never continue on an unverified stale job or invent a new target. |
| Many phones share one carrier NAT | Prefer authenticated peer/session quotas over a strict global IP-only quota; retain coarse network abuse limits. |
| Attacker creates many miner IDs | Do not grant trust or priority from IDs; apply bounded anonymous-session quotas and verify every proof. |

### Why this is not a mining pool

There is no pool operator deciding valid work, calculating rewards, or holding user balances. A node may relay a job or proof, but it cannot make invalid work valid. The phone computes the PoW locally. Every receiving node recomputes the proof and checks the same chain rules. Rewards, if any are later approved, are derived only by the existing deterministic consensus/state-transition rules and never by a pool's private ledger.

### Activation gate

This protocol must remain design-only until there is a reviewed, interoperable P2P message implementation and multi-node tests proving:
- two or more independently operated nodes can originate/relay the same eligible job without a central coordinator;
- phones can query multiple peers and detect conflicting chain contexts;
- replay, duplicate, malformed, expired, wrong-chain, and target-tampering cases are rejected or handled idempotently;
- valid solutions are independently verified after node restart without a global lease database;
- partitions and peer churn do not cause a phone to mine on stale or unverified work;
- the existing consensus layer, not the mining transport, determines proposal eligibility and finality.
