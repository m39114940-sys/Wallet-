# SmartNode Zero-Trust Network, Computer Participation, and PQC Integration v1

**Status:** design and implementation contract; not activated.  
**Scope:** desktop computers, servers, phones, relays, auditors, miners, validators, compromise containment, and post-quantum migration.  
**Safety:** no Genesis, consensus, wallet format, validator set, reward, Testnet, Mainnet, or key activation changes in this document.

## 1. Design decision: one peer network, multiple device classes

SmartNode must not be designed as a phone-only network or as a set of clients dependent on one hosted coordinator. Desktop computers and servers are first-class peers. A participant can operate a node on a laptop, desktop, home server, VPS, or compatible phone. Device class is descriptive capability metadata, not proof of identity or trust.

The network is peer-to-peer:
- Nodes establish outbound and inbound authenticated connections to multiple independently operated peers.
- A node can bootstrap from manually configured peers, QR/shared invitations, or optional community directories. Directories are hints only; they are not authorities.
- Learned peers remain untrusted candidates until certificate pinning, fresh challenge-response, chain/Genesis binding, and operator trust policy all pass.
- No single seed, DNS service, website, pool, app, or operator is required for consensus or continued operation.
- Nodes compare chain evidence from multiple independent peers; one peer's answer is never sufficient to rewrite a committed local history.

The existing operator trust-list model remains the enrollment baseline until a separately reviewed decentralized enrollment protocol is implemented. Automatic discovery must never silently enroll a peer as trusted.

## 2. Device roles and privilege separation

| Role | Typical device | Permitted work | Must not receive by default |
|---|---|---|---|
| Light miner | phone, laptop, desktop | bounded PoW search and proof submission | validator keys, vote rights, block-finality authority |
| Observer | phone, desktop, server | verify headers/checkpoints and compare peers | signing authority |
| Relay | always-on computer/server or capable phone | forward bounded authenticated traffic | consensus key or authority to rewrite payloads |
| Full auditor | desktop/server | independently replay and validate blocks/state | validator authority merely for running an auditor |
| Validator | independently operated server or suitable hardened host | only explicitly enrolled consensus actions | general-purpose wallet secrets or unrelated user data |
| Witness authority | separately administered hardened service | narrowly scoped durable witness operations | mining or general node control |

A machine can implement several roles only after meeting each role's independent requirements. Mining, uptime, device count, bandwidth, CPU power, IP address, and reputation do not create voting weight or validator status.

## 3. Threat model: assume one computer can be fully compromised

Assume an attacker may obtain administrator/root access to one participant computer, read ordinary files and process memory, control that node's network traffic, steal its node identity key, and send malicious but correctly signed messages as that node.

The design goal is containment, not the impossible promise that a compromised machine leaks nothing.

### Mandatory containment boundaries

1. **Separate identities and keys:** node transport identity, wallet keys, validator consensus keys, Witness authority keys, and TLS keys are distinct. A node identity must never be accepted as a validator identity.
2. **No validator secrets on ordinary miners/relays:** phones, desktop miners, observers, and relays must not store validator or Witness signing keys.
3. **Least privilege:** run node services under a dedicated OS account; use restrictive file permissions, encrypted keyfiles, separate data directories, and minimal network listeners. Do not run as root/Administrator unless the platform requires a narrowly documented operation.
4. **Process/service isolation:** separate public P2P listener, mining worker, wallet UI/API, and any signer service. The miner worker receives only the current public job and returns a nonce/proof; it never receives wallet or consensus secrets.
5. **Signer isolation:** validator signing occurs in a separate process or remote signer with mutual TLS, explicit client allowlists, narrow request schemas, durable anti-equivocation, and independent authorization. Hardware-backed key custody is preferred where available but must not be falsely assumed.
6. **No transitive trust:** an authenticated peer may relay data but cannot enroll another peer, authorize a key, change a trust list, or grant consensus rights.
7. **Bounded ingress:** strict schemas, canonical encoding, message size caps, rate limits, timeouts, bounded queues, replay protection, and backpressure before expensive work.
8. **Independent validation:** every receiver verifies signatures, chain ID, Genesis hash, message domain, height/round, parent hash, target, proof-of-work, and consensus evidence locally. Never trust a peer's "valid" flag.
9. **Revocation and recovery:** operators need a documented way to remove a compromised node ID and TLS pin, rotate its node key, re-enroll a replacement, and preserve audit evidence. Revocation must not silently revoke unrelated wallet or validator keys.
10. **No secrets in telemetry:** logs contain identifiers and error codes, not private keys, passphrases, full authorization tokens, or wallet seed material.

### What one compromised computer can still do

It can lie as itself, censor or delay its own traffic, submit invalid proofs, flood peers within admission limits, or leak data available to that host. If it holds a validator key, the attacker may act with that validator's existing authority until revocation and consensus safeguards take effect. Therefore validator keys must not be placed on general-purpose miner/relay computers, and validator quorum administration must be independent.

Do not claim that millions of devices must be compromised simultaneously to disrupt the network. Availability attacks, routing failures, cloud-provider concentration, software supply-chain compromise, and quorum/operator collusion can affect many nodes without compromising every device.

## 4. Network architecture and transport

### Peer connection lifecycle

1. Discover an address as an untrusted candidate.
2. Establish TLS 1.3 with the configured certificate pin / trust anchor.
3. Exchange chain ID, Genesis hash, protocol versions, and capability declarations.
4. Complete a fresh mutual challenge-response binding the node public key to the TLS peer.
5. Apply local admission policy and per-role quotas.
6. Only then add the peer to authenticated routing and gossip sets.
7. Revalidate trust after certificate/key rotation; reject silent identity changes.

No HTTP header, claimed node ID, IP address, device fingerprint, or self-declared role substitutes for the authenticated TLS socket and signature proof.

### Topology and resilience

- Maintain multiple peers across independent operators, networks, regions, and hosting providers.
- Avoid a fixed list of four authorities as the sole network entry path or sole source of chain truth.
- Use peer diversity and independent evidence, not a single bootstrap server.
- Gossip uses bounded fanout, hop limits, message expiry, per-peer quotas, and duplicate suppression.
- Do not require all peers to be online. Store-and-forward and reconnection must not turn stale messages into valid current commands.
- Detect eclipse and partition symptoms by comparing peer views, checkpoint ancestry, and independent operator sources. Do not treat mere disagreement as proof of maliciousness without verifiable evidence.

## 5. Trust model: evidence, not a reputation score

Keep four separate dimensions:

- **Identity assurance:** a message is signed by the key enrolled for this node identity.
- **Protocol correctness:** the node's submitted object independently passes deterministic validation.
- **Operational reliability:** availability, latency, and service quality measured over time.
- **Administrative independence:** whether operators, credentials, infrastructure, and failure domains are genuinely separate.

These dimensions must never be collapsed into one score that grants consensus authority.

Suggested trust states:
- Candidate: discovered but unauthenticated; no privileged traffic.
- Authenticated peer: identity and transport proof succeeded; may exchange bounded messages.
- Verified observer/relay: has demonstrated role-specific protocol behavior; may contribute observations or forwarding.
- Full auditor: independently validates the chain; its evidence is considered only under the existing protocol rules.
- Validator/Witness: separately enrolled by the explicit governance and key-custody process; never inferred from any lower tier.

A signed equivocation proof or invalid consensus signature can be objective evidence. Offline periods, low CPU, device type, network delay, or a single uncorroborated accusation are not proof of dishonesty. Reputation must not decide block validity or replace cryptographic quorum rules.

## 6. Mining across phones, computers, and servers

Mining is an opt-in workload with a common protocol but device-specific resource policies.

### Compatibility and resource policy

- Detect required runtime capabilities instead of trusting a user-agent or OS label.
- Desktop/server workers may use bounded worker pools; mobile defaults to one worker and low duty cycle.
- Provide explicit Start/Stop and visible status. No hidden mining, persistence after consent is withdrawn, or unexpected background execution.
- Pause on user request, hidden/inactive state where appropriate, low battery, power saver, sustained worker stalls, stale job, or chain-tip change.
- Browser APIs cannot reliably report CPU temperature, and software cannot guarantee thermal safety. Provide a manual stop and conservative duty cycle.
- Ask only for permissions strictly required by the platform. Browser mining should need no camera, microphone, contacts, or location permission.
- Never claim a phone is compatible or safe without testing that exact device/runtime.

### Common verification rules

- The protocol derives job commitment, target, parent hash, height, expiry, and eligible proposer/round.
- A miner cannot set target, timestamp, reward, block contents, or chain tip.
- Receivers recompute the proof and validate the job against current chain/consensus state.
- Duplicate valid submissions are idempotent; overlapping work is acceptable as a simple safe baseline.
- No global nonce-lease database or central mining pool is required.
- A miner identity or work assignment is not a unique physical-device identity and does not establish trust.
- Invalid proofs are rejected; ordinary network delays and offline devices are not punished as malicious behavior.

## 7. Post-quantum cryptography: migration, not a marketing label

The repository already has an ML-DSA-65 runtime/vector verification path and hybrid-crypto CI evidence. That is a useful cryptographic prototype, not proof that production node identity, TLS, wallet signatures, validator votes, or all network messages are post-quantum protected.

### Algorithm roles

- **ML-DSA (FIPS 204):** post-quantum digital signatures for a future versioned identity and application-signature format.
- **ML-KEM (FIPS 203):** post-quantum key encapsulation for future session-key establishment; it is not a signature and does not authenticate a peer by itself.
- **SLH-DSA (FIPS 205):** alternative hash-based signature family for independent review and recovery-profile research.

### Required staged rollout

1. Inventory every cryptographic boundary: TLS handshake, node identity, gossip envelope, wallet transactions, block proposals/votes, validator signer, Witness receipts, backups, and recovery.
2. Introduce algorithm-tagged, versioned key/signature structures. Never infer algorithms from byte length.
3. Prototype hybrid authentication in which both legacy and PQC signatures verify over the same domain-separated canonical payload. No automatic downgrade if either required signature fails.
4. For transport, evaluate a supported hybrid TLS key exchange and certificate/signature profile in the actual Node/OpenSSL deployment matrix. Application-level ML-DSA alone does not make TLS post-quantum.
5. Extend peer enrollment and key rotation to bind both classical and PQC public keys to one operator-authorized identity.
6. Add hybrid transaction and consensus formats only through a separately approved versioned protocol upgrade.
7. Test malformed encodings, downgrade attempts, algorithm confusion, cross-chain replay, large messages, memory pressure, and mixed-version partitions.
8. Obtain independent cryptographic review and publish migration/recovery procedures before activation.

Until each boundary is implemented and tested, label it accurately as classical, hybrid prototype, or PQC-enabled. Do not claim the network is quantum-proof.

## 8. Implementation work packages

### P0 — Computer and server admission
- Document and test computer/server node installation, identity provisioning, trust-list setup, peer discovery, relay mode, and firewall/listener requirements.
- Add cross-platform tests for Linux, Windows, and macOS where supported.
- Add multi-operator peer topology tests and verify no bootstrap dependency.

### P0 — Compromise containment
- Audit all key paths and prove miners/relays cannot load validator/Witness secrets.
- Split mining worker from node/signer processes and define narrow IPC/job schemas.
- Add node-key revocation/rotation and trust-list update workflow.
- Add hostile-peer tests for credential mismatch, peer identity swapping, replay, flooding, and malicious relay behavior.

### P0 — Actual P2P mining integration
- Add an authenticated gossip receiver bound to the completed mutual-auth peer and TLS fingerprint.
- Strictly validate each message type and dispatch to real job/solution handlers; do not return success for unhandled messages.
- Announce only protocol-eligible work; validate all jobs and solutions independently.
- Add multi-peer, duplicate, conflicting assignment, restart, timeout, and partition tests.

### P1 — Trust evidence
- Implement role-specific capability claims and evidence records without granting authority from reputation.
- Add verifiable equivocation evidence and safe revocation workflow.
- Keep validator enrollment and quorum policy separate from miner/observer trust.

### P1 — PQC deployment path
- Extend the existing ML-DSA prototype to node identity and gossip authentication in a separate versioned test harness.
- Evaluate ML-KEM hybrid TLS in actual supported runtimes.
- Measure signature/key/message sizes and CPU/memory impact on desktop, server, and low-memory Android devices.
- No Testnet/Mainnet activation until the explicit upgrade and review gates pass.

## 9. Release blockers and acceptance criteria

Do not declare decentralized network or Mainnet-ready until:
- desktop/server peers can join without a mandatory central service;
- a peer cannot enroll another peer or gain validator rights through gossip;
- one compromised miner/relay cannot access validator/Witness keys;
- authenticated gossip is connected to actual bounded mining handlers;
- peers independently validate jobs, proofs, blocks, and consensus evidence;
- node key revocation and recovery are tested;
- multi-operator partitions, eclipse attempts, replay, equivocation, and flooding are tested;
- each PQC-enabled boundary is explicitly identified and passes hybrid/downgrade tests;
- Android 9 and supported desktop/server targets have real-device/platform validation;
- independent security review has no unresolved critical/high findings.


## 10. Cross-platform support and low-resource policy

Compatibility is capability-based, not tied to one Android release or one operating system. Protocol serialization, hashing, signatures, state transitions, and proof verification must produce identical canonical results on every supported platform.

### Support tiers

- **Supported:** automated CI on the declared OS/architecture/runtime plus at least one real-device or real-host validation record for the release line.
- **Experimental:** automated build/test coverage exists, but real-device coverage or a required capability is incomplete. Do not advertise production support.
- **Legacy restricted:** may run a light wallet, observer, or relay only when required cryptographic and storage capabilities pass; no validator or privileged signer role.
- **Unsupported:** required runtime, cryptographic, storage, or security properties cannot be met.

### Platform and architecture targets

- Desktop/server: Linux, Windows, and macOS; x86_64 and ARM64 are target architectures, not yet blanket support claims.
- Mobile: Android and iOS as light wallet/observer/relay clients where platform APIs permit. Background execution and battery restrictions must be respected.
- ARMv7, BSD, and older operating-system releases remain experimental until CI and physical-device evidence exists.
- Record exact OS release, CPU architecture, Node/runtime version, OpenSSL/provider version, crypto capabilities, and test result for each supported release.
- Do not branch consensus or canonical transaction rules by operating system, CPU, or device class.

### Low-memory policy

A device with 2 GB RAM is not automatically excluded from the network, but it must not be assigned full-auditor, validator, or Witness duties by default. Its safe baseline is a light observer or bounded relay. Low-duty mining is optional and allowed only after device-specific resource benchmarks. Resource limits must be configurable, conservative, and enforced before allocation: message bytes, concurrent peers, queue depth, worker count, cache size, database growth, and per-peer request rate. Resource exhaustion must cause bounded rejection/backpressure, not unbounded memory growth or process-wide crash.

### Release evidence

Each release must publish a compatibility matrix containing OS, version, architecture, runtime, crypto provider, role tested, peak memory, CPU utilization, storage growth, network throughput, and whether the test was CI-only or performed on physical hardware. Android 9 is one requested legacy-device test target, not the network's sole supported platform or minimum OS promise.

## 11. Secure software update requirements

Use The Update Framework (TUF) design principles or a conformant maintained implementation rather than inventing a bespoke updater. The update client must validate trusted root metadata, threshold signatures, delegated roles, target hashes and lengths, metadata versions, and expiry. It must detect arbitrary-file, rollback, freeze, and mix-and-match attacks.

- Keep root signing keys offline and use threshold authorization for root rotation and high-risk releases.
- Separate release authorization from the online file host/CDN; mirrors are untrusted transport.
- Pin metadata versions and persist the highest trusted version using rollback-resistant storage where the platform provides it.
- Reject expired, oversized, unsigned, incorrectly hashed, or older metadata/targets.
- Stage installation and verify the package before activation; preserve a recoverable last-known-good application image where platform policy allows.
- Application updates must not silently change Genesis, consensus, wallet derivation, chain IDs, or validator membership. Protocol upgrades require their own versioned governance/activation procedure.
- If secure monotonic storage is unavailable, label rollback protection as limited and require an independent recovery/checkpoint mechanism.

## 12. Resource isolation and device safety

- Enforce independent budgets for inbound network parsing, peer queues, mining workers, database writes, cryptographic verification, and UI/API requests.
- Apply size and schema checks before JSON parsing or expensive signature verification where possible; stream or reject oversized bodies before buffering.
- Use bounded worker pools and backpressure. Never let peer-controlled values determine unbounded allocations, recursion, loop counts, or database retention.
- Use OS process isolation and least-privilege accounts on desktop/server deployments. Mobile clients must use platform sandboxing and request no unrelated permissions.
- Wallet signing must remain separate from mining and P2P relay workers. A mining job must never receive wallet seeds, private keys, passphrases, or signer handles.
- Resource exhaustion may reduce a node's participation tier, but must never be interpreted as malicious equivocation or punished as consensus misconduct.

## 13. Wallet interoperability boundary

Wallet interoperability is a separate, opt-in integration layer; it must not weaken custody or silently import external wallet trust.

- Keep SNN key derivation, address encoding, signing, nonce management, chain ID, and transaction serialization explicit and versioned.
- Use adapter modules for external wallet providers and chain families. An adapter may request a signature for a clearly displayed canonical payload; it must not receive or export a seed/private key.
- Prefer standard connection protocols where supported (for example WalletConnect for compatible EVM wallets) and explicit provider APIs for browser wallets. Do not claim universal compatibility.
- Never reuse an Ethereum address or key as an SNN identity unless a separately reviewed, versioned cryptographic binding is approved.
- Display chain/network, recipient, asset, amount, fee, nonce, and signing domain before user approval. Reject chain mismatch, unknown token contracts, replay, malformed payloads, and unsupported transaction types.
- Start with watch-only address import and explicit Testnet signing; add hardware-wallet and other wallet-provider support only after adapter-specific threat review and tests.
- No bridge, cross-chain custody, automatic asset conversion, seed import, or Mainnet transfer is included in this work package.

## 14. Immediate implementation gates

1. Implement and test bounded resource budgets and capability reporting without changing consensus.
2. Add secure update metadata verification or integrate a maintained TUF client; do not write an ad-hoc signature-only updater.
3. Add cross-platform CI and record physical-device validation separately.
4. Complete authenticated P2P mining receiver/dispatch and key-revocation lifecycle.
5. Complete independent PQC transport feasibility and measurements before any network activation.
6. Only after the above foundations are reviewed, begin wallet custody hardening and provider adapters under a separate PR.


## 15. References

- Existing peer discovery contract: [docs/peer-discovery.md](../peer-discovery.md)
- Existing PQC readiness plan: [post-quantum-readiness.md](post-quantum-readiness.md)
- NIST FIPS 203 ML-KEM: https://csrc.nist.gov/pubs/fips/203/final
- NIST FIPS 204 ML-DSA: https://csrc.nist.gov/pubs/fips/204/final
- NIST FIPS 205 SLH-DSA: https://csrc.nist.gov/pubs/fips/205/final
