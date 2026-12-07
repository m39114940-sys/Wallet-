# SmartNode Validator Signing and Anti-Rollback: Current-State Gap Assessment

**Assessed baseline:** `main` at `01ef71a36001275e879b660eb71e324ea99424f0`  
**Status:** source review only; no code changed by this assessment  
**Purpose:** distinguish protections present in the current source from protections still only proposed.

## 1. Executive finding

The current code has a meaningful local anti-equivocation foundation: validator vote intent is durably recorded before a vote signature is requested, and storage uncertainty stops the node. It also has a separate asynchronous signer interface and a durable consensus-safety journal.

However, this is **not** the proposed distributed anti-rollback witness system. A coordinated rollback of both the chain data and the local safety journal is outside what the local journal can independently detect. Proposal signing also has a different persistence gap: the per-round proposal marker is held in process memory, not in the durable vote journal. The current consensus signing path is Ed25519, not an activated Ed25519 + ML-DSA-65 hybrid consensus path.

Therefore, the current source must not be described as having production anti-rollback witness protection or active post-quantum consensus signatures.

## 2. Protections verified in current source

### 2.1 Durable vote intent before signing

In `chain/consensus.js`, `Consensus.vote()` reads the previous vote target from `node.consensusSafety`. If no prior target exists, it calls `recordVote()` before calling `signValidatorMessage()`. A retry uses the persisted target rather than a new target. This is a strong local anti-equivocation ordering for prevote/precommit.

### 2.2 Atomic local journal persistence

In `node/consensus-safety.js`, `ConsensusSafetyStore.persist()` writes a uniquely named temporary file, loops until all bytes are written, fsyncs the file, renames it over the journal, and fsyncs the containing directory on non-Windows platforms. The journal is opened with restrictive file permissions.

### 2.3 Fail-closed storage handling

The consensus engine treats critical journal write failures as storage faults and stops the node. Startup requires a safety journal for an existing validator chain; missing journal state is not silently initialized for a non-genesis chain. Startup checks chain identity, validator identity, committed height/hash, and lock compatibility.

### 2.4 Separate signer callback boundary

`chain/crypto.js` supports an asynchronous signer callback without requiring a `privateKeyDer` field on that signer object. It verifies the returned Ed25519 signature against the configured public key before the consensus layer publishes it. The existing encrypted-keyfile path remains supported.

### 2.5 Existing design documentation

`docs/security/validator-signing-interface.md` already describes future remote-signer request binding, timeout handling, unknown outcomes, operator controls, and durable signer-side anti-equivocation as requirements. It explicitly says those remote signer/HSM/recovery capabilities are not implemented.

## 3. Blocking gaps

### G1 — Coordinated rollback of chain and local journal

The journal compares its committed height/hash with the replay-verified local chain. This detects many mismatches, such as restoring an older chain while retaining a newer journal. It cannot independently prove freshness if an attacker restores a mutually consistent older copy of both the chain and `consensus-safety.json`. Both files can then agree with each other while forgetting a later reservation or commit.

**Required next control:** an independently administered, durable witness/freshness system whose current checkpoint is outside the validator's local backup/restore domain. No such runtime integration is present in the reviewed source.

### G2 — Proposal intent is not durably journaled

In `chain/consensus.js`, `propose()` adds the round to the in-memory `proposed` set before requesting a signature. This prevents an automatic same-process retry after a signing failure. The marker is not part of `ConsensusSafetyStore`. After a process restart, `ensureHeight()` reconstructs its round from the durable lock and persisted vote rounds, not from a durable proposal intent record.

A crash or timeout around proposal signing can therefore leave an uncertain proposal outcome that cannot be resolved from the local vote journal alone. The current signing-interface document recognizes this unknown-outcome issue, but durable signer-side proposal idempotency is still a future requirement.

**Required next control:** extend the reviewed signer protocol to reserve proposal slots durably and reconcile exact proposal requests after restart, without allowing a different proposal payload in the same slot.

### G3 — The local journal is not an external freshness anchor

The journal is local JSON storage. Its atomic write pattern protects against ordinary process interruption and many partial-write failures, but it is not a quorum, a replicated log, an external monotonic counter, or a protection against a privileged coordinated snapshot restore.

**Required next control:** specify and test external freshness and witness quorum assumptions; do not treat local fsync as rollback protection.

### G4 — Hybrid post-quantum signatures are not active in consensus

The current `chain/crypto.js` signing helper invokes WebCrypto Ed25519 and verifies an Ed25519 signature. The reviewed `chain/consensus.js` imports the existing Ed25519 signing and verification functions. The ML-DSA-65 hybrid envelope/verifier work is a separate helper and interoperability test path; it is not yet wired into validator consensus signing, validator-key authorization, or finalized validator-set state.

**Required next control:** separate design approval for hybrid key authorization, proof of possession, rotation, historical verification, and a non-downgradable consensus activation plan. Do not enable a hybrid mode by merely changing a helper import.

### G5 — No active signer-side witness quorum gate

The current asynchronous signer interface can call an external signer, but the reviewed code does not require a fresh witness quorum certificate before private-key use. The node verifies the returned Ed25519 signature, but that is not equivalent to witness authorization or anti-rollback enforcement.

**Required next control:** implement the gate only after the quorum, receipt, freshness, storage, and key-registry specifications are approved and independently reviewed.

## 4. Important scope distinctions

| Capability | Current source status |
|---|---|
| Local durable prevote/precommit intent | Present |
| Local fsync/rename journal | Present |
| Stop on critical journal storage failure | Present |
| Local chain/journal consistency checks | Present |
| Out-of-process signer interface | Present as an interface |
| Production remote signer/HSM | Not established by the reviewed code |
| Durable proposal reservation across restart | Not present in the local journal |
| Protection against coordinated rollback of chain + journal | Not present |
| Independent witness quorum | Not implemented |
| External monotonic freshness anchor | Not implemented |
| Signer requires quorum certificate before key use | Not implemented |
| Validator key authorization registry | Proposal only |
| Ed25519 + ML-DSA-65 active in consensus | Not implemented |
| Production post-quantum consensus protection | Not established |

## 5. Required implementation sequence

1. Complete and independently review the witness fault model, quorum protocol, operator independence, external freshness anchor, and authenticated receipt format.
2. Define canonical proposal/vote reservation requests and a signer-side durable idempotency state machine.
3. Build a durable witness prototype in isolation from consensus and production keys.
4. Prove crash/restart/restore/partition safety, including whole-cluster rollback detection.
5. Implement an isolated signer gate that rejects every request without fresh verified quorum evidence and a durable local reservation.
6. Add proposal and vote crash-boundary tests, including lost response after signing and restart reconciliation.
7. Complete validator hybrid key registry and key rotation design; then test hybrid consensus in a separate opt-in Testnet configuration.
8. Require independent security review and explicit approval before any Testnet integration. Mainnet remains blocked until prolonged Testnet evidence and a reviewed recovery/operations plan exist.

## 6. Safety decision

Do not remove, weaken, or bypass the existing local journal while building the witness system. The witness is an additional independent safety boundary, not a replacement for the local anti-equivocation journal.

Do not merge the stacked documentation PRs merely to imply the feature is complete. Do not activate hybrid signatures, external signing, or witness enforcement on the live network until the complete end-to-end behavior has been implemented, tested, reviewed, and explicitly approved.

## 7. Non-claims

This assessment is not a penetration test, formal proof, cryptographic audit, or guarantee that the current node is immune to compromise. It does not change code, dependencies, consensus, Genesis, Testnet/Mainnet, validator membership, keys, or economics.
