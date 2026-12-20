# SmartNode Unified Device Admission, PQC, Trust, and Mining Architecture v1

**Status:** design proposal; not activated.  
**Base:** current `main` snapshot.  
**Scope:** phones, desktop/laptop computers, dedicated servers, peer admission, device compromise containment, trust tiers, mining participation, and post-quantum migration.

## 1. Security objective and non-goals

SmartNode must accept independently operated phones, computers, and servers without making any one device, operator, bootstrap host, website, mining coordinator, or authority a universal point of trust.

A device joining the network must not receive validator, Witness, signer, treasury, governance, or finality authority merely because it:
- has a valid node identity;
- completed a TLS handshake;
- solved a proof-of-work challenge;
- has high CPU/GPU capacity;
- has been online for a long time; or
- was introduced by an existing peer.

The architecture aims to contain a compromised device, limit information exposed to it, detect provable protocol misconduct, and keep honest peers operating. It does **not** promise that an attack would require compromising millions of devices simultaneously. Partitions, routing attacks, software supply-chain compromise, and correlated operator failures remain possible and need separate controls.

## 2. Device classes and roles

Device class describes available resources; role describes protocol authority. They are separate dimensions.

| Device class | Typical participation | Default authority |
|---|---|---|
| Phone / tablet | light client, observer, relay, optional bounded PoW worker | no consensus vote, no signing authority |
| Desktop / laptop | full node, auditor, relay, optional CPU/GPU PoW worker | no validator authority by default |
| Dedicated server | full node, archival service, relay, auditor, optional miner | no validator authority by default |
| Validator host | consensus duties under separately approved validator policy | only the exact configured validator key and role |
| Witness authority host | isolated signing service under Witness v2 policy | only its assigned authority key and operation scope |

One physical machine may run more than one process, but sensitive roles should use separate OS accounts, service identities, storage, network policy, and keys. Co-location must be declared and treated as a correlated failure domain, not as independent operators.

### 2.1 Computer participation is first-class

A desktop or server joins through the same peer protocol and validation rules as a phone. It may:
1. discover peers from multiple independently administered sources or manually configured peers;
2. authenticate the peer and negotiate an approved cryptographic profile;
3. sync and independently verify headers, blocks, state transitions, and proofs;
4. relay bounded, validated messages;
5. request and perform mining work;
6. submit proofs to multiple peers; and
7. optionally run an auditor or validator process only after separate eligibility and operator approval.

There is no requirement to register at one central website, use a single mining pool, or entrust a central coordinator with private keys. Bootstrap sources are discovery hints only: they cannot authorize a peer, alter consensus, or supply trusted chain state without independent verification.

## 3. Peer admission: identity is not trust

Admission is a sequence of separate checks:

1. **Discovery:** obtain candidate endpoints from several independent peers, optional signed snapshots, or operator configuration. Never trust an address merely because it came from a seed.
2. **Transport authentication:** authenticate both endpoints and bind the authenticated public keys to the node identity. Verify certificate pins or the configured trust policy. Reject identity/certificate mismatch.
3. **Cryptographic profile negotiation:** negotiate a mutually supported, explicitly versioned classical-plus-PQC profile. Do not silently fall back to classical-only when policy requires hybrid protection.
4. **Proof of possession:** require the peer to prove possession of the private keys bound to its identity, using fresh domain-separated challenges. The proof must bind protocol version, chain ID, Genesis hash, peer IDs, nonces, and negotiated profile.
5. **Protocol eligibility:** verify message schema, chain context, sequence/replay bounds, quotas, and role-specific rules.
6. **Local admission:** only after all preceding checks succeed, add the peer to the active peer book. Failure must leave no partially authenticated peer or broadcast state.
7. **Ongoing evaluation:** apply quotas and behavior monitoring. A successful handshake is not a permanent trust grant.

Node identity must be self-certifying and bound to the public keys. IP address, DNS name, TLS certificate alone, device fingerprint, and operator label are not identity or Sybil resistance.

## 4. Post-quantum cryptography (PQC) profile

### 4.1 Required direction

The intended migration profile is **hybrid**, preserving classical interoperability while adding standardized post-quantum primitives. Candidate standards:

- **ML-KEM-768 (FIPS 203):** post-quantum key establishment.
- **ML-DSA-65 (FIPS 204):** post-quantum signatures for node identity and protocol authorization.
- **SLH-DSA (FIPS 205):** optional conservative hash-based signature profile for selected long-lived recovery or root-authority use cases, after performance and key-size review.

The exact library, encoding, transcript format, and protocol profile must be selected and independently reviewed before production use. This document does not claim these algorithms are already active in all transports or consensus paths.

### 4.2 Hybrid channel establishment

For a PQC-required connection:
- combine an approved classical ephemeral key exchange with ML-KEM-768;
- derive traffic keys using a reviewed KDF over both shared secrets and the complete authenticated transcript;
- bind both peer identities, chain ID, Genesis hash, protocol version, cipher suite, and downgrade-protection flags into the transcript;
- fail closed if the required PQC component is missing, invalid, or stripped;
- rotate traffic keys and limit session lifetime; and
- keep transport encryption separate from application-level signatures.

Do not invent an ad-hoc KEM combiner. Use a reviewed standard/library construction and test cross-implementation interoperability.

### 4.3 Hybrid identity and signatures

For identity or message classes that require post-quantum authenticity:
- bind the classical public key and ML-DSA-65 public key to one versioned node identity;
- require proof of possession for both keys during enrollment and key rotation;
- sign the same canonical, domain-separated transcript with both schemes;
- verify both signatures where hybrid policy applies;
- include algorithm identifiers, key IDs, chain context, and validity/version metadata; and
- reject unknown critical algorithms or ambiguous encodings.

A classical-only signature must not be accepted as equivalent to a hybrid signature under a PQC-required policy. Avoid changing existing block, Genesis, or transaction formats until a separately reviewed migration plan and activation decision exist.

### 4.4 Migration and downgrade controls

Use versioned profiles such as `classical-v1` and `hybrid-pqc-v1`, with an explicit policy per network and message class. Maintain a capability matrix and minimum supported profile. Roll out in stages: test vectors, cross-library vectors, handshake interoperability, message-signature interoperability, load testing, key rotation, recovery, then opt-in Testnet activation. A network-wide activation requires an explicit owner decision, compatibility analysis, and rollback plan. No silent downgrade is permitted for a peer or operation marked PQC-required.

## 5. Device trust model: separate dimensions, not one reputation score

Do not use a single opaque trust score to grant protocol power. Track independently:

- **Identity confidence:** proof of possession and key binding.
- **Protocol correctness:** valid messages, blocks, proofs, and signatures.
- **Availability:** observed responsiveness, with tolerance for mobile sleep and intermittent connectivity.
- **Resource capability:** declared and measured safe limits for the current session.
- **Operational independence:** ownership, hosting, network, and administrative failure-domain evidence.
- **Security posture:** software version, update provenance, local key protection, and optional attestation evidence.

These dimensions inform admission, routing, quotas, and operator review; they do not automatically become consensus weight.

### 5.1 Suggested trust/role levels

| Level | Meaning | Permitted capability |
|---|---|---|
| T0 — Unknown | discovered but not authenticated | handshake only; strict rate limits |
| T1 — Authenticated peer | identity and transport proof valid | bounded gossip and sync |
| T2 — Verified participant | follows protocol and resource limits | relay, observer, light-client services |
| T3 — Auditor candidate | independently verifies chain data and publishes verifiable evidence | audit evidence; no automatic vote |
| T4 — Validator candidate | meets separately defined validator eligibility and independence requirements | may be considered for validator set by approved consensus/governance rules |
| T5 — Independent authority | separately administered Witness/critical service with audited controls | only its explicitly assigned signing scope |

Trust levels are not transferable between devices and do not accumulate merely with uptime or mining output. T4/T5 require independent admission processes, key custody controls, and operational review. No level grants treasury or arbitrary remote execution privileges.

### 5.2 Evidence-based penalties

Only verifiable evidence may trigger protocol penalties: conflicting signed statements, invalid signatures, invalid proofs, replay, equivocation, or a provable attempt to violate a defined state transition. Do not punish a phone for sleeping, battery saver, network switching, clock drift within tolerance, or being offline. Do not treat shared IP/NAT as proof that multiple identities are one operator.

## 6. Compromised device containment

Assume any ordinary peer can be compromised. A compromised computer must not reveal secrets belonging to other peers or allow its operator to impersonate the network.

### 6.1 Key and secret isolation

- Every node/device has its own identity keys. Never copy one private identity key across a fleet.
- Validator, Witness, treasury, release-signing, and user-wallet keys must not be stored in ordinary peer/miner processes.
- Prefer hardware-backed key storage where available, but do not assume it exists on every phone or computer.
- Keep private keys non-exportable where supported; restrict filesystem permissions and service accounts.
- Separate wallet keys from node identity keys and mining worker identifiers.
- Never send private keys, seed phrases, signing secrets, or unrestricted administrative credentials to peers, miners, browser workers, or telemetry.
- Use scoped, short-lived capabilities for local IPC and management APIs. No peer RPC may execute shell commands or arbitrary code.

### 6.2 Process and network isolation

- Run node, miner, wallet, auditor, and signer as separate processes/accounts where practical.
- Miner workers receive only a bounded job commitment, target, expiry, and submission endpoint/peer set. They cannot choose transactions, block fields, rewards, validator set, or consensus state.
- Apply OS sandboxing, least privilege, filesystem restrictions, outbound network allowlists where feasible, CPU/memory limits, and request/body limits.
- Do not expose admin, debug, profiling, or key-management ports to the public peer network.
- Keep signing services on a separate host or isolated execution boundary with explicit authenticated IPC.
- Encrypt backups and test restoration; a backup is not a rollback-resistant monotonic trust anchor.

### 6.3 Detection, quarantine, and recovery

When a device is suspected compromised:
1. stop accepting its new privileged requests and revoke its peer session/certificate;
2. quarantine the node identity, not every device behind the same IP;
3. preserve signed evidence and minimal diagnostic metadata;
4. reject stale sessions and rotate/revoke affected keys;
5. require fresh proof of possession and operator recovery before readmission;
6. check whether any validator/Witness key or signing operation was exposed; if so, use the separate emergency key-rotation and signer-stop procedure;
7. continue operating with unaffected peers where quorum and safety rules permit; otherwise halt the affected privileged operation rather than lowering quorum requirements.

A peer's compromise must not reveal another peer's private key. It may still expose public chain data and data intentionally shared with that peer; private user data must not be replicated to ordinary nodes.

## 7. Decentralized mining across phones and computers

### 7.1 Shared work protocol

Phones, computers, and servers may request work from multiple authenticated peers. A work announcement must be signed, bounded, chain/Genesis-bound, expiring, and committed to one exact candidate. A miner must independently verify the job before hashing.

- A consensus-eligible proposer constructs the candidate; a miner cannot rewrite its transactions or block fields.
- Work may be gossiped to multiple peers; no single pool is mandatory.
- Each submission includes the job ID/commitment, nonce/proof, worker identity, and protocol version.
- Every receiving node independently recomputes the PoW and validates the candidate against the live chain tip and ordinary block rules.
- Duplicate submissions are idempotent; stale jobs are rejected.
- A node-local replay journal is not a network-wide replay barrier. Consensus/finality remains authoritative.
- Never trust miner-reported hashrate or device class as proof of valid work or identity.

### 7.2 Device-aware scheduling

**Phones:** one worker by default; bounded batches; user-visible start/stop; pause on low battery, thermal warning when genuinely available, low-power mode, foreground/background policy, or user request. If the platform cannot expose temperature, report it as unknown rather than inventing a reading. Request no unnecessary permissions.

**Computers:** allow configurable CPU worker counts and optional GPU backends only after deterministic proof compatibility and resource-safety tests. Default to a conservative worker count. Respect operator limits, suspend/resume cleanly, and avoid starving the OS.

**Servers:** allow operator-defined resource budgets and multiple independent jobs, but do not let server capacity confer voting weight.

A browser miner is a constrained client, not a full node or trusted coordinator. Native miners and browser miners must produce proofs accepted by the same canonical verifier.

### 7.3 No central trust dependency

Peer discovery and work distribution must support multiple independent peers. Any optional bootstrap directory, website, or relay is replaceable and untrusted for consensus. A node must be able to reconnect using manually configured peers or independently learned peers. Do not create a central global nonce allocator or global mining database.

## 8. Network architecture and boundaries

Separate the system into explicit planes:

1. **Discovery plane:** untrusted peer hints and address exchange.
2. **Secure transport plane:** authenticated, profile-negotiated encrypted channels.
3. **Gossip plane:** strict typed messages, signatures, bounded queues, replay/equivocation checks.
4. **Data plane:** block/header/state sync with independent validation.
5. **Mining plane:** candidate commitments, work requests, proof submissions; no consensus authority.
6. **Consensus plane:** validator-only messages and deterministic state transitions.
7. **Witness/signing plane:** isolated, separately authenticated, durable anti-rollback controls and threshold policy.
8. **Wallet/user plane:** user secrets and transactions, isolated from node and miner privileges.
9. **Operations plane:** local administration, signed updates, monitoring, and recovery; never exposed as public peer RPC.

Each plane needs separate message schemas, authorization rules, rate limits, and audit events. A valid signature on one plane does not authorize actions on another.

## 9. Software updates and supply-chain controls

- Release artifacts must be signed by a dedicated release key with a documented rotation and emergency revocation procedure.
- Where feasible, require reproducible builds, dependency pinning, lockfile review, SBOM generation, vulnerability scanning, and provenance attestations.
- Nodes must reject unsigned or wrong-network update metadata.
- A compromised update key must not also control validator/Witness keys.
- Support staged rollout and rollback to a previously approved binary without rolling back security state or monotonic signer checkpoints.
- Avoid automatic installation of unreviewed binaries from peer messages.

## 10. Required implementation sequence and acceptance gates

This is a design specification, not evidence that the listed controls already exist.

| Phase | Work | Minimum acceptance evidence |
|---|---|---|
| A | Inventory current Ed25519/mTLS and PQC modules; define protocol capability registry | accurate call-path map; no claim of PQC where only classical crypto is used |
| B | Implement hybrid handshake/profile negotiation behind an inactive feature flag | cross-implementation vectors; downgrade, transcript mutation, wrong-chain, replay, and malformed-key tests |
| C | Implement dual-key identity binding and proof of possession | both signatures required under hybrid policy; key rotation and revocation tests |
| D | Add device-role and capability policy | phone/computer/server role tests; no role escalation from mining or identity alone |
| E | Add isolated peer/miner process boundaries and scoped IPC | compromised-miner tests; no access to wallet/validator/Witness keys |
| F | Implement authenticated multi-peer work gossip and independent verification | multi-node tests for malicious jobs, duplicate proofs, stale tip, eclipse/partition, rate limits, and peer failure |
| G | Add quarantine and recovery workflow | compromised identity revoked, sessions invalidated, safe re-admission, no unrelated-IP punishment |
| H | Integrate Witness v2 with independent anti-rollback anchor | fault injection, rollback/restore, quorum-loss, collusion, and independently administered authority tests |
| I | Device and operator validation | physical Android 9 test, desktop OS matrix, server deployment test, resource and battery measurements |

### Release blockers

Do not claim production PQC or Mainnet readiness until:
- the actual network handshake and every required message/signature path use the approved hybrid profile;
- downgrade resistance and interoperability are demonstrated;
- key rotation, revocation, and recovery work;
- the device trust policy is wired into real admission and role checks;
- computer and phone mining both submit to the same independent verifier;
- multi-peer gossip is implemented rather than only an envelope helper;
- Witness v2 is integrated with a real rollback-resistant trust anchor;
- exact-head CI and independent security review pass; and
- physical device testing covers the supported operating systems.

## 11. Current repository gaps to keep visible

Based on the current known PR boundaries:
- the authenticated mining gossip envelope is a foundation, not a live gossip receiver or work-distribution network;
- browser mining still has a single-proposer HTTPS scheduling boundary;
- Ed25519/mTLS peer proof is classical authentication, not post-quantum channel security;
- PQC key-ID and proof-of-possession work is isolated and does not imply every node connection or block/message is hybrid-protected;
- the Witness v2 components are not yet a complete production signer integration with an independently administered anti-rollback anchor;
- a device trust classification must not be represented as implemented until admission, authorization, and recovery paths enforce it.

## 12. Explicit safety boundaries

This proposal does not change Genesis, chain IDs, consensus, validator weights, block format, transaction format, token economics, rewards, fees, Testnet/Mainnet activation, or production keys. It does not enable PQC, mining, validator membership, or Witness signing. Those changes require separate implementation PRs, tests, review, and explicit owner approval.
