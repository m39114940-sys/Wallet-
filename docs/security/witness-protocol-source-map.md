# Witness protocol source map: current runtime versus design prototypes

## Status and safety boundary

This is a read-only source assessment for the SmartNode `main` branch as inspected on 2026-12-07. It maps the logical requirements in the witness state-machine draft (PR #158) to actual source paths.

**This document changes no runtime behavior.** It does not authorize changes to consensus, signer, validator registry, keys, Genesis, Testnet/Mainnet, or economic parameters. It does not claim that distributed anti-rollback witnesses are implemented.

The source refs below identify the inspected `main` files. Experimental PRs #150–#158 are design/reference work on separate branches and are not part of the runtime described here.

## Executive finding

SmartNode currently has meaningful **local validator anti-equivocation and crash-consistency controls**, plus weighted BFT-style commit certificates. It does **not** have an independent distributed freshness/witness quorum, an external monotonic checkpoint, or a production READY/quarantine gate driven by witness evidence.

The strongest current guarantee is therefore bounded by the local machine and its persisted state. If an attacker can restore a mutually consistent old image of both the chain and local safety journal, the local journal alone cannot prove that the restored state is current.

## Runtime execution map

| Requirement / behavior | Current source boundary | Observed implementation | Status |
|---|---|---|---|
| Validator process startup | `node/cli.js` → `ChainNode.init()` | CLI loads encrypted validator key material; node acquires a per-data-directory storage lock; chain replay and validator safety-journal initialization must complete before the node starts. | Implemented locally |
| Validator identity and signing | `chain/crypto.js:signValidatorMessage`; `node/cli.js` | Signing supports an async signer interface or local DER key material. The returned signature is checked against the supplied public key. CLI currently opens an encrypted keyfile into the process; no OS/HSM-backed key store is present. | Ed25519 runtime |
| Consensus proposal | `chain/consensus.js:propose` | Proposal state is tracked in in-memory `proposed`, `proposals`, and outbox structures. The proposal is signed after block assembly; there is no durable proposal-intent journal wired into this path in the inspected main source. | Runtime, but proposal intent is volatile |
| Vote anti-equivocation | `chain/consensus.js:vote` → `ConsensusSafetyStore.recordVote` | For a real validator with storage lock, the vote target is durably recorded before the signer is called. A conflicting target for the same height/round/type is rejected; uncertain storage failures stop the node. | Implemented locally |
| Lock persistence | `chain/consensus.js:step` → `ConsensusSafetyStore.setLock` | A prevote quorum lock, block and polka are persisted and restored. Conflicting lock/chain adoption is rejected. | Implemented locally |
| Commit certificate | `chain/consensus.js:quorum`, `tryCommit`; `chain/weights.js`; `chain/core.js` | A block is committed after a precommit quorum exceeding two-thirds of active validator weight. This is certificate-based finalization, not a fixed number of later confirmations. | Runtime consensus |
| Durable chain-tip checkpoint | `node/node.js:commitBlock`, `persistConsensusTip`; `node/consensus-safety.js:markCommitted` | Chain data is persisted, then the local journal records committed height/hash. On startup, chain replay is checked against the journal and a verified chain ahead of the journal can be reconciled. | Local checkpoint only |
| Local data-directory exclusion | `node/storage-lock.js:StorageLock` | Exclusive lock-directory creation prevents two processes from owning the same data directory. The lock is scoped to that directory; it is not a cross-host consensus lock and does not coordinate separate validator directories. | Local filesystem boundary |
| Peer authentication | `node/tls.js`, `node/node.js` | Mutual TLS and pinned peer certificates authenticate configured peers. TLS identity is not a witness freshness statement and does not prove a peer's disk state has not been rolled back. | Transport authentication |
| Chain synchronization | `node/node.js:syncInternal` | Candidate suffixes are checked against the trusted local prefix and replayed/validated before adoption; local committed-prefix and durable-lock protections apply. Sync does not query an independent witness quorum. | Chain validation, no external freshness |
| Recovery after restart | `node/node.js:init`; `node/consensus-safety.js:load` | Startup rejects missing safety journals for existing validator chains, malformed identity/state, journal-ahead rollback, mismatched committed hashes, and conflicting locks. | Local fail-closed recovery |
| Witness request/response lifecycle | No production runtime entry point found in inspected main files | No witness membership, request challenge, signed freshness statement, response validator, witness quorum, non-equivocation ledger, or READY/quarantine gate is wired into the validator signer path. | Missing |
| Independent anti-rollback anchor | No production runtime entry point found | No hardware monotonic counter, remote trusted checkpoint, or independently operated witness quorum is consulted on startup or before signing. | Missing |
| Economic isolation of witness path | No witness runtime path exists | No witness fee/reward/slashing/ledger mutation can be attributed to a runtime witness subsystem because that subsystem is not integrated. Future integration must explicitly preserve economic non-interference. | Not applicable today; acceptance gate for future work |

## Key source observations

### 1. Local vote journal is useful but not an external freshness oracle

`node/consensus-safety.js` persists the chain ID, validator identity, current height, vote targets, lock, and committed height/hash. Writes use an exclusive temporary file, complete-write loop, file fsync, atomic rename, and directory fsync on non-Windows platforms.

At startup, `load()` rejects a missing journal for an existing chain, checks chain/validator identity, compares committed height/hash with replay-verified blocks, and checks lock compatibility. These checks detect many ordinary crashes, partial writes, local chain rollback without matching journal rollback, and inconsistent restoration.

They do not detect a coordinated restore in which an attacker restores both the chain data and its matching older journal (and any related local backups) to a mutually consistent snapshot. A checksum or atomic rename does not create an independent monotonic reference. This is the precise gap a future external freshness mechanism must address.

### 2. Local storage lock does not provide multi-host coordination

`node/storage-lock.js` uses atomic directory creation under one data directory and records a random ownership token, PID, hostname, and path. This prevents two processes from concurrently claiming the same local data directory when the filesystem semantics are reliable.

It does not serialize validators that use separate data directories, and it cannot coordinate independent machines. Several validators on separate devices can each hold their own keys and local journal, but distributed safety still comes from the consensus protocol and any separately approved witness protocol—not from these local locks.

### 3. Consensus finality is weighted, not “five blocks”

`chain/consensus.js` tallies authenticated votes by validator weight. A block is committed when a precommit group crosses the greater-than-two-thirds weighted quorum. The integration test in `tests/network.test.js` exercises four validator processes, agreement, a three-of-four commit, and a halt when only two active validators remain in that test configuration.

The five-block sync test in `tests/network.test.js` is a data-transfer/replay test: it verifies that a relay can validate and append a five-block missing suffix. It does not establish that five blocks are a universal finality threshold. A block's finality must be interpreted through its valid consensus certificate and the network's validator/fault assumptions.

### 4. Proposal persistence remains a distinct gap

The inspected main `Consensus` instance stores proposal progress in memory. Durable prevote/precommit intents and locks exist, but proposal intent is not persisted in the same way in the inspected runtime. The separate proposal-intent file prototype and its concurrency review (PRs #152–#154) are not integrated into main. In particular, the review identified a multi-process read/modify/write race that must be resolved before concurrent use.

### 5. Current cryptographic boundary is Ed25519

`chain/crypto.js` imports and verifies Ed25519 keys/signatures. No ML-DSA-65 hybrid signature path or post-quantum witness authentication is wired into the production consensus signer path in the inspected main source. Any post-quantum or hybrid prototype must remain clearly separated until algorithm identifiers, key binding, proof-of-possession, lifecycle, and interoperability are fully specified and independently reviewed.

## Existing test coverage versus missing evidence

| Test/source | What it demonstrates | What it does not demonstrate |
|---|---|---|
| `tests/network.test.js` | Four local validator processes; weighted commit agreement; forged block rejection; crash/restart catch-up; halt when the active set cannot reach quorum; peer TLS pinning and rate limiting. | Independent machines, coordinated chain+journal image rollback, external witness quorum, multi-host partitions, or durable proposal-intent concurrency. |
| `tests/hybrid-network.test.js` | Four local processes can progress and agree under the configured hybrid PoW+consensus test rules. | Production hybrid signing or witness freshness; the test's “hybrid” refers to chain rules/proof-of-work, not Ed25519+ML-DSA signatures. |
| `tests/lossy.test.js` | Four local processes continue under configured 30% outbound message loss and agree on committed blocks. | Byzantine witness behavior, asymmetric witness partitions, correlated host compromise, or rollback resistance. |
| PR #150 | Hardens an in-memory witness-reference snapshot model and its validation tests. | Runtime integration, independent durable witness deployment, or production quorum. |
| PR #151 | Prototypes a durable file adapter for witness-reference state. | Cross-host coordination, inter-process locking, external monotonicity, or production integration. |
| PR #152–#154 | Prototype durable proposal-intent storage, then document/read-hardening and concurrency concerns. | A proven concurrent multi-process transaction boundary or integration into the signer path. |
| PR #156–#158 | Threat model, quorum option analysis, and logical witness state-machine/message lifecycle. | Selected quorum/fault model, wire protocol, cryptographic binding, implementation, or deployment. |

## Requirements-to-source implementation gates

The next implementation stage must not begin until these gates are satisfied:

1. **Specify the threat model:** distinguish one compromised validator host, multiple colluding validators, witness compromise, correlated cloud/backup compromise, and network partition. State the tolerated Byzantine and crash faults separately.
2. **Resolve consensus checkpoint semantics:** define exactly which finalized height/hash a witness may attest to, how chain reorganization/finality disputes are handled, and how witness statements cannot override consensus.
3. **Approve witness independence and membership:** define operational independence, identity enrollment/revocation, policy-generation authorization, and key rotation. Never copy validator private keys to witnesses.
4. **Prove freshness and non-equivocation:** a signed response must bind chain, policy generation, validator identity/key epoch, purpose, checkpoint/finality context, and unique challenge. Witnesses need durable non-equivocation state and a defensible anti-rollback anchor of their own.
5. **Define fail-closed signer gating:** after every restart or ambiguous outcome, protected signing remains disabled until current independent evidence is verified. Timeout, partial responses, partitions, stale evidence, or witness outage must never silently downgrade to local-only permission.
6. **Resolve local concurrency:** proposal/vote intent persistence must have one proven serialization boundary for every process that can use the same validator identity. A local file lock alone cannot coordinate separate hosts.
7. **Build isolated adversarial simulation:** model multiple validator processes on separate logical hosts, independent witness stores, asymmetric partitions, delayed/replayed/conflicting messages, crashes around persistence/acknowledgement, and coordinated disk-image rollback. Keep the harness outside production signer/consensus code until reviewed.
8. **Prove economic non-interference:** witness success, failure, timeout, recovery, or policy changes must not alter balances, supply, issuance, fees, validator rewards, staking, slashing, treasury, or burn. Any future operating cost must be separately proposed and approved.
9. **Review cryptography and interop:** choose no algorithm by assumption. Require independent review and cross-runtime vectors for every approved signature/encoding before activation.
10. **Separate testnet activation from mainnet approval:** passing CI on a docs/prototype branch is not a launch gate. Require multi-host Testnet evidence, recovery drills, independent security review, and explicit operator approval before any production activation.

## Current no-go statement

**Distributed anti-rollback witness protection is not implemented or enabled in the inspected `main` runtime.** Local anti-equivocation journaling is present and valuable, but it is not sufficient against coordinated rollback of all local state. Do not claim that SmartNode is rollback-proof, quantum-proof, or ready for Mainnet on the basis of the current prototypes or CI results.

## Evidence snapshot

Inspected on 2026-12-07 from `main`:
- `chain/consensus.js` — blob `5025426888fc2a225dfc5164960e2d4cae7923db`
- `chain/crypto.js` — blob `eccd90125a506e9da5bda24597468c48949d8db`
- `node/consensus-safety.js` — blob `3bc6bff1c6491cc26a03204aed13e5b99bd10dfd`
- `node/storage-lock.js` — blob `2317f6b76508e4cc5c042a6efef0cc3db9df85e1`
- `node/node.js` — blob `49e9b213f1a374a29ef93741dc9397b7b934c4f0`
- `node/cli.js` — blob `f8cd20a8c2fc4735e8d46bfc8c102d1a772470c4`
- `node/tools.js` — blob `[inspected source]`
- `tests/network.test.js` — blob `e0d2538f2c8990d794ffd6d02b4e8c9b1a43028f`
- `tests/hybrid-network.test.js` — blob `1b4a43b7d6cfede7d7b199be2b281dd9354fc1d0`
- `tests/lossy.test.js` — blob `dd27d75f58b1aff09509e4ae829f4cb06a4b6be1`

This is a source-level mapping, not a runtime execution, formal verification, cryptographic audit, or security certification.
