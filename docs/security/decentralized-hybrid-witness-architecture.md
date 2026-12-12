# Decentralized hybrid signer-witness architecture

**Status:** selected architectural direction for design and pre-launch engineering; proposal only until the backend, custody boundary, and operational policy pass their approval gates.
**Scope:** anti-rollback witness state and signer-instance fencing.
**Non-goals:** putting consensus, transaction validation, balances, RPC availability, or block production behind a central service; changing Genesis, validator membership, consensus thresholds, economics, EVM/PQC activation, or Mainnet launch.

## 1. Decision and guiding principle

SmartNode should use a **shared, independently operated witness quorum** to protect signer safety state, while keeping the blockchain itself peer-to-peer.

The witness is an auxiliary safety control plane. It is not a blockchain authority and must never:
- produce, order, finalize, or censor blocks or transactions;
- choose validators, alter stake/weights, or change consensus parameters;
- hold user funds or validator consensus private keys;
- become a required dependency for ordinary node-to-node gossip, block verification, or historical chain replay.

A node may continue validating and relaying already committed chain data when the witness is unavailable. A validator must not create a new consensus signature unless its signer can prove that its local durable intent and ownership epoch agree with fresh authoritative witness state. This deliberately prefers safety over signing availability.

## 2. Recommended low-cost topology

### Shared 4-operator witness group

Target production design: **four witness replicas operated by four independent administrative domains, with a 3-of-4 authorization/commit quorum**.

- Each replica stores the same validator-scoped monotonic witness records and append-only transition receipts.
- A transition is accepted only after the selected, independently reviewed Byzantine-fault-tolerant replication protocol establishes the 3-of-4 quorum result.
- Every replica has its own service identity and signing key. No single operator can fabricate a quorum receipt.
- Place replicas across independent operators and failure domains. Different virtual machines under one administrator do not count as independent operators.
- Use small commodity virtual machines or community-operated infrastructure initially. Do not require dedicated HSM hardware for every replica in the first Testnet phase.
- The witness group is shared across validators; do not deploy a separate four-node cluster for each validator.

**Protocol gate:** the repository does not yet implement a distributed consensus protocol for this witness group. The candidate comparison and prototype recommendation are recorded in [witness-consensus-protocol-evaluation.md](./witness-consensus-protocol-evaluation.md); CometBFT is the preferred prototype candidate, not an approved production dependency. Do not implement an ad-hoc voting algorithm. Before production, select a mature, reviewed protocol and prove its safety, liveness assumptions, quorum intersection, membership-change procedure, and behavior under partitions, equivocation, crash, restore, and Byzantine replicas. The 3-of-4 target is a fault-model requirement, not proof that a protocol already exists.

### Why not one central server?

A single server is cheaper but becomes a single administrative and rollback failure domain. A 3-of-4 quorum requires compromise or collusion beyond one operator to forge an accepted transition, assuming the selected protocol's safety proof and independent key custody hold.

### Why not HSMs everywhere?

HSMs and secure elements can strengthen key custody, but imposing one on every validator or witness operator would increase the entry cost. Start with software-only witness replica keys protected by OS isolation, least privilege, encrypted backups, and independent operator control. Add hardware-backed custody where a threat review or value-at-risk justifies it. This cost choice does **not** make an exportable validator key safe for unattended multi-host failover.

## 3. Separate the blockchain data plane from the witness control plane

| Function | Authority / dependency |
| --- | --- |
| Block production, consensus, transaction execution and validation | Distributed SmartNode protocol and validator nodes |
| Chain history and committed state | Peer-replicated chain data; independently replay-verifiable |
| Signer intent and anti-equivocation journal | Durable local signer journal plus validator-scoped witness quorum |
| Signer ownership epoch and handoff receipts | Witness quorum, with independently authorized operator approval |
| RPC, explorers, indexers and dashboards | Optional replaceable services; never consensus authorities |
| Witness availability | Required only to authorize new protected signing transitions; outage halts signing, not ordinary chain verification |

The witness quorum must not be able to make an invalid block valid. Consensus verification must reject invalid signatures, invalid state transitions, and invalid certificates regardless of witness availability or response.

## 4. State and authorization model

The authoritative record is keyed by (chainId, validatorPublicKey), not by signer instance. It contains:
- schema and protocol version;
- chain ID and validator public key;
- active signer instance ID;
- monotonically increasing ownership epoch;
- highest durable signer-journal generation and digest;
- monotonic audit sequence and previous-receipt commitment;
- operation/idempotency identifier and the last committed transition receipt;
- explicit state (unenrolled, active, or revoked).

Every read used to authorize signing must be authenticated and fresh. Every mutation must be a quorum-committed compare-and-set against the expected owner, epoch, generation, and digest. Exact retries return the original receipt; conflicting or stale requests fail closed. A wall-clock lease or heartbeat timeout must never transfer ownership automatically.

Witness receipts must be verifiable by the signer and bind at least the chain ID, validator key, signer instance, ownership epoch, journal generation/digest, audit sequence, operation ID, and quorum certificate. A plain HTTP success, local hash, TLS connection, or unsigned response is not proof of freshness or quorum commitment.

## 5. Signing-key custody: the critical boundary

A witness quorum alone cannot stop a paused process that still holds an exportable private key from signing offline. Therefore:

### Initial low-cost operating model

- Keep one active signer host/process per validator key.
- Keep the validator private key out of the witness service and out of ordinary node/RPC processes.
- Commit the exact signing intent to the local durable journal before asking the key to sign.
- Require a fresh quorum-backed witness authorization for every new signing transition.
- Do not permit automatic multi-host takeover, unattended key copying, or timeout-based owner replacement.
- A planned host replacement requires dual-controlled operator approval, complete journal/chain reconciliation, a monotonic epoch change, and verified disabling or destruction of the old signing capability before the new signer is enabled.

This model reduces infrastructure cost but does not claim that software key custody can defeat a fully compromised former host. If the old host cannot be proven unable to sign, keep the validator offline and use an explicit key-replacement/recovery procedure rather than silently transferring ownership.

### Later stronger custody option

For unattended multi-host failover, move the signing operation behind an HSM or remote key service that itself enforces the current ownership epoch/fencing token on every signature. An application-level epoch check is insufficient if the old process can access the raw key. This stronger mode is optional for early Testnet and a gate for any production topology that promises automatic signer failover.

## 6. Failure and partition policy

| Condition | Required behavior |
| --- | --- |
| One witness replica unavailable | Continue only if the selected protocol still establishes a valid 3-of-4 quorum. |
| Two witness replicas unavailable | No new protected signing; do not lower the quorum. |
| Witness partition or split-brain suspicion | No signing unless a valid quorum certificate proves one authoritative transition. |
| Witness response stale, unsigned, malformed, or unverifiable | Reject; preserve local journal and evidence. |
| Local journal missing, corrupt, or behind witness state | Halt signing; no automatic reset or reconstruction from an untrusted snapshot. |
| Witness quorum unavailable | Nodes continue ordinary chain verification/gossip; validators stop producing new signatures. |
| Former signer resumes after handoff | It must be unable to sign at the key-custody boundary; otherwise handoff is unsafe and must not be enabled. |
| Backup restore would reduce epoch/sequence | Reject restore for signing; require independent reconciliation and operator recovery. |

Do not create a local fallback mode that signs while disconnected from the witness. Such a fallback defeats the anti-rollback guarantee.

## 7. Cost controls

1. One shared witness group for the network, not one cluster per validator.
2. Four small general-purpose hosts at first; size them using measured storage, request rate, retention, and recovery tests rather than guessed quotas.
3. Prefer operator/community-hosted replicas where administrative independence and uptime can be demonstrated; paid VPS hosting is not mandatory for every replica.
4. No mandatory HSM purchase for every early Testnet participant.
5. Keep RPC, explorer, analytics, and monitoring services outside the witness quorum and allow multiple providers.
6. Avoid paid managed databases until the selected backend's linearizability, durability, restore, and anti-rollback behavior is demonstrated.
7. Never trade away quorum, independent administration, durable writes, or fail-closed behavior merely to save hosting cost.

Actual monthly cost is intentionally not stated until providers, regions, traffic, retention, backup policy, and operator contributions are known.

## 8. Phased delivery

### Phase A — Design and local reference model
- Specify the validator-scoped record, receipt format, authorization model, and failure semantics.
- Extend deterministic tests for cross-instance enrollment, stale epochs, conflicting CAS, idempotent retry, and journal/witness mismatch.
- Keep the in-memory backend test-only.

### Phase B — Public Testnet pilot
- Deploy a non-value-bearing 4-operator witness group using a reviewed protocol and disposable Testnet identities.
- Exercise one-replica failure, two-replica outage, network partitions, delayed/duplicate requests, crash, restore, stale snapshots, and operator handoff.
- Publish operational costs and measured resource usage.
- Do not use Mainnet keys or funds.

### Phase C — Production hardening
- Complete signer journal write ordering and ambiguous-outcome recovery.
- Complete startup reconciliation among replay-verified chain state, node safety journal, signer journal, and fresh quorum witness state.
- Complete dual-control enrollment/revocation/recovery, backup/restore drills, monitoring, incident runbooks, and independent security review.
- Select and validate the key-custody model for every supported failover promise.

### Phase D — Explicit launch authorization
- Mainnet genesis, validator roster, key enrollment, and activation require separate explicit approvals. Testnet success does not authorize Mainnet.

## 9. Acceptance gates

Do not call the architecture production-ready until all are true:
- one validator-scoped owner exists across all signer instances;
- quorum safety is demonstrated under the documented fault model;
- no single witness operator can forge an accepted transition;
- stale or rolled-back witness state cannot authorize signing;
- signer journal intent is durable before key use;
- the actual key boundary rejects a former owner or the operating model prohibits unsafe multi-host takeover;
- startup reconciliation is mandatory and fail-closed;
- partition, crash, disk-full, restore, and ambiguous-response tests pass;
- independent security and consensus reviews approve the implementation.

## 10. Explicitly unchanged

This design does not modify SmartNode consensus, validator count/weights/quorum, Genesis, chain IDs, token supply/distribution, fee policy, EVM, VRF, PQC activation, block limits, or Mainnet/Testnet activation. It does not create real validators, user funds, or a live network.

## 11. Current implementation boundary

The repository currently contains a TLS 1.3 mTLS transport adapter and a provider-neutral witness service foundation. The HTTPS adapter's in-memory test backend is not a deployment. The distributed 4-operator quorum, durable backend, quorum certificates, independent trust root, production operator ceremony, signer-journal integration, startup reconciliation, and key-custody fencing described here are design requirements, not implemented features.
