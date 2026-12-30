# Snapshot trust and recovery design

Status: B78 implements local state snapshot export/import in `node/state-snapshot.js`. Snapshots are verified against Genesis identity and a recomputed state root before use; they are not a peer-authoritative checkpoint and do not change consensus rules or Genesis.

## 1. Current implementation: verified facts

- Node startup and peer synchronization rebuild state by replaying the block sequence from the configured Genesis using `replayChain()`.
- A committed block is accepted only after its certificate is checked against the validator state active before that block, and its state transition is applied.
- The optional `stateRootV1` block commitment currently combines the SNN ledger root and the EVM account root.
- The SNN ledger root commits to canonical balances and nonces. It does not commit to validator stakes, the jailed-validator set, or the ledger transaction history. That history currently carries withdrawal IDs used for treasury-withdrawal replay protection; a snapshot must preserve/reconstruct this data and prove it against the authenticated history.
- The EVM state currently contains account nonce and balance only. Its root is a deterministic SHA-256 hash of sorted accounts; it is explicitly not an Ethereum Merkle Patricia Trie root.
- The current EVM slice is value-transfer-only. Contract code, contract storage, receipts and logs are not part of this account-state root.
- `Ledger.fromSnapshot()` is a local integrity/rebuild facility: it replays the ledger transaction history and compares the resulting serialized ledger. It is not a compact, independently authenticated network checkpoint.
- The block log is append-only and hash-linked, but startup still replays all blocks and verifies certificates.

## 2. Critical trust gap

The existing `stateRootV1` must not be treated as a complete snapshot commitment.

In particular, validator stake and jail status affect validator weights and certificate verification, but are absent from the current composite state root. A future snapshot format that restores only the current ledger/EVM root could therefore restore balances while silently restoring an incorrect validator state.

The current root also must not be described as a complete Ethereum state root or as proof of contract execution state. Its scope is narrower by design.

**Gate:** no peer-provided snapshot may be accepted as authoritative, and no historical block pruning may be enabled, until a versioned commitment covers every consensus-critical state component and is anchored to a verifiable finalized checkpoint.

## 3. Required snapshot envelope

A future format should be versioned and strictly schema-validated. At minimum it should bind:

- protocol/snapshot format version;
- chain ID and exact Genesis hash;
- checkpoint height, block hash, parent hash and timestamp;
- checkpoint certificate and the validator-set context needed to verify it;
- the full committed state payload and its canonical state root;
- explicit component roots and schema versions;
- block-history anchor and the range of history retained after the checkpoint;
- deterministic serialization rules and integer/string encodings;
- declared byte length, chunk count and cryptographic chunk/Merkle commitments.

Unknown fields, duplicate keys, non-canonical encodings, unsupported versions, mismatched chain identity, invalid lengths and missing mandatory components must be rejected.

## 4. Consensus-critical state inventory

The snapshot inventory must be derived from the actual transition functions and include, where enabled:

- SNN balances, account nonces and all ledger replay-protection data;
- validator public keys, stake values and jailed/slashed status;
- any future validator-set transition state and evidence/slashing state that affects later transitions;
- EVM accounts and, if introduced, contract code, storage, and all execution state;
- treasury configuration-derived state and withdrawal replay protection;
- economic pool, fee, issuance and vesting state;
- any other state read by block validation, certificate validation, fork choice or future transition rules.

Derived indexes (for example receipts) may be rebuilt from retained authenticated history, but must not be mistaken for authoritative consensus state. If an index is included in a snapshot, its consistency must be checked against the canonical source.


## 4A. Refined inventory from current transition code

The following is the current code-level inventory to carry into Phase A tests:

| State | Current source / behavior | Snapshot treatment |
|---|---|---|
| SNN balances and account nonces | `Ledger` private maps; transfer, issue and protocol-move transitions | Must be included and recomputed |
| Ledger transaction history | `Ledger.toJSON()`; replay validates record order/signatures and rebuilds balances/nonces | Required for safe replay unless a separately authenticated compact representation is designed |
| Treasury withdrawal replay IDs | Stored in ledger withdrawal set and reconstructed from protocol records carrying `withdrawalId` | Must be included or provably reconstructed; omission permits replay |
| Validator stakes | `state.stakes` map; read by validator weights and slashing | Must be included |
| Validator jailed set | `state.jailed`; read by validator weights and evidence validation | Must be included |
| EVM transfer accounts | `state.evm`; account nonce and balance | Must be included on chains where EVM is enabled |
| Economics configuration | Genesis-bound rules, fee split, issuance parameters, addresses and vesting schedule | Bind exact Genesis/config hash; do not accept peer overrides |
| Treasury authorization policy | Genesis/config-bound multisig policy and signer set | Bind exact configuration; withdrawal replay state remains dynamic state |
| Block certificates and history | Block log; certificates are checked against validator state active before each block | Preserve authenticated checkpoint context and enough history/proofs for later verification |
| EVM receipts index | Rebuilt from committed blocks by node receipt-index synchronization | Derived cache; rebuild or verify against authenticated blocks |
| SNN/EVM mempools and pending evidence | Node-local pending queues, not yet committed by a block | Do not treat as canonical snapshot state; clear/revalidate after restore |
| Consensus round caches | Proposals, votes, seen rounds and in-memory maps in the consensus engine | Ephemeral runtime state; must not be imported as canonical chain state |
| Local anti-double-sign safety record | Local durable consensus-safety metadata, including committed height/hash | Separate local safety-critical storage, not peer-supplied snapshot payload; preserve monotonically and fail closed on corruption |

This table is an initial code-path inventory, not proof that all state reads have been found. Phase A must trace every transition and every read in block validation, certificate validation, fork choice, and restart safety before a snapshot implementation is approved.

Important distinction: the current composite root covers the SNN ledger root and the simple EVM account root only. It does not commit to the validator stake/jail maps, the transaction history/replay IDs, the Genesis-bound economics policy, the certificate history, or local anti-double-sign safety metadata. The latter categories need different treatment: some are consensus state, some are immutable chain configuration, some are authenticated history, and some are node-local safety metadata.

## 5. Verification and trust model

A snapshot is not trusted because a peer serves it, because it is the largest, or because its claimed height is high.

Before activation, the protocol must specify:

1. How the checkpoint is proven to be finalized under the chain's actual consensus rules.
2. How the certificate is checked against the correct validator set and chain identity.
3. How the checkpoint hash is linked to the retained block-history anchor.
4. How every component is recomputed and compared with the checkpoint's committed state root.
5. How independent peers, bounded downloads and retries reduce withholding/equivocation risk.
6. How a node falls back to full replay when the checkpoint or snapshot cannot be verified.

A checkpoint signature alone is not a substitute for validating the correct validator set. A peer-supplied state root without a consensus-authenticated checkpoint is not a trust anchor.

## 6. Download and installation safety

- Fetch in bounded chunks with strict per-chunk and total byte limits.
- Verify chunk hashes and the complete snapshot commitment before decoding or installing.
- Apply strict limits to nesting, object counts, string lengths and numeric ranges.
- Stage data in a separate temporary location; never expose partially imported state.
- Verify the staged state and checkpoint before an atomic switch.
- Preserve the previous verified state until the new state is durably installed.
- On crash or disk error, recover either the complete old state or the complete verified new state; never continue signing with ambiguous storage.
- Keep archive nodes that retain and serve complete history. Pruning nodes must be a separately specified role with explicit retention and recovery policy.

## 7. Implementation sequence and release gates

### Phase A — inventory and tests
Map every state read and written by block validation, certificate verification, fork choice, economics and EVM execution. Add tests proving that every consensus-critical mutation changes the proposed full-state commitment.

### Phase B — new commitment version
Design a new domain-separated, versioned state commitment that includes all consensus-critical state. Do not silently change the meaning of `stateRootV1`; any new commitment version requires an explicit protocol/Genesis activation decision and compatibility analysis.

### Phase C — local export/import only
Implement deterministic local export/import with strict validation, atomic installation and adversarial tests. Do not accept network snapshots or prune history in this phase.

### Phase D — authenticated checkpoint sync
Only after checkpoint finality, validator-set proof, history anchoring, peer diversity and fallback are specified and tested, add opt-in snapshot download and verification.

### Phase E — pruning proposal
Treat pruning as a separate owner-approved protocol and operational decision. Preserve archive history, define retention windows and recovery/bootstrap guarantees, and test rollback, interrupted installation and malicious snapshots.

## 8. Mandatory adversarial tests

- wrong chain ID or Genesis hash;
- checkpoint height/hash/parent mismatch;
- invalid, stale or wrong-validator-set certificate;
- modified balances, nonces, stake, jailed status or replay-protection data;
- omitted or duplicated state components;
- altered chunk, chunk order, length, Merkle root or canonical encoding;
- oversized, deeply nested or malformed payloads;
- stale checkpoint replay and conflicting checkpoints;
- peer withholding, inconsistent responses and fallback to another peer/full replay;
- crash at every installation boundary and disk-full/write/fsync failures;
- import followed by replay of subsequent blocks produces exactly the same state and roots as a full replay from Genesis.

## 9. Explicit non-goals

This design does not enable snapshot sync, trust-on-first-use checkpoints, state pruning, validator-set changes, a new consensus rule, EVM contract storage, or a new cryptographic primitive. It does not change Testnet or Mainnet configuration. All such changes require separate implementation review and explicit activation approval.

## 4B. Phase A transition-path audit (main at 358379b)

This section records the transition paths inspected in `chain/core.js`, `chain/stateroot.js`, `js/ledger.js`, `evm/state.js`, `econ/rules.js`, and `econ/treasury.js`. It refines the inventory; it does not authorize a protocol change.

### State reads and writes by transition

| Path | State read | State written | Commitment / recovery implication |
|---|---|---|---|
| Genesis construction | Exact Genesis config | Initial ledger allocations/mints, validator stakes, empty jailed set, optional EVM allocations | Genesis block hash commits to the canonical full Genesis config through its Merkle-root field. Restore must require the exact configured Genesis, not peer-supplied economics or validator settings. |
| Evidence in `applyBlockBody` | Active stake and jailed status; evidence signatures and prior validator membership | Stake reduced by `SLASH_PERCENT`; validator added to `jailed` | Evidence bytes are committed by `evidenceRoot`, then by block hash. Resulting stake/jail state is reconstructed by replay, but neither map is included in `stateRootV1`. |
| SNN user transfer | Chain ID, sender signature, nonce, balance; vesting lock when economics is enabled | Balances, sender nonce, transaction history | Transaction is committed by block `merkleRoot` and block hash. Ledger balances/nonces are in `ledgerRoot`; history is not in that component root. |
| Treasury withdrawal | Genesis treasury policy, chain ID, timelock, signer approvals, withdrawal ID, spendable treasury balance, prior withdrawal set | Treasury-to-recipient protocol move; withdrawal ID added to replay set | Withdrawal transaction is in block `merkleRoot`; the ledger protocol record carries `withdrawalId` and replay reconstructs it. The withdrawal set itself is not in `stateRootV1`. |
| Fee and issuance settlement | Parent block fullness, configured fee/issuance parameters, prior certificate signers, active validator weights, vesting schedule, pool and circulating balances | Fee transfers, validator rewards, treasury share, burn, pool drawdown or new issuance | Resulting SNN balances are committed by the ledger root. The economics policy is immutable Genesis-derived configuration; the snapshot must bind the exact Genesis hash. |
| EVM transfer | EVM chain ID, account nonce/balance and signed transfer fields | EVM sender/recipient balances and sender nonce | EVM account root is included in `stateRootV1`; only the current transfer account model is covered, not contract code/storage or receipts. |
| Certificate verification | Parent-state validator stakes and jailed set; signatures and quorum | No chain-state write | Certificate is checked against the validator set active before the block. Snapshot verification needs the correct checkpoint validator context, not merely a certificate blob. |

### Exact scope of current commitments

- `ledgerRoot()` hashes only canonical SNN balances and nonces.
- `compositeStateRoot()` hashes the ledger root and the EVM account root.
- `blockHashOf()` commits to the SNN transaction Merkle root, evidence root, optional EVM transaction list, optional work proof fields, and optional state root.
- A block certificate signs the block hash. `applyCommitted()` verifies that certificate against the parent state before applying the block.
- Therefore, a complete replay from the exact Genesis and authenticated, sequential certified block history reconstructs the stake/jail and withdrawal replay state. The narrower `stateRootV1` is not, by itself, a standalone commitment to all of that state and cannot authenticate a compact snapshot without additional checkpoint/history proofs.

This distinction is important: do not claim that transaction or evidence contents are uncommitted by the chain. They are committed through the block Merkle roots and block hash. The gap is that the current *state root alone* does not commit to all resulting consensus state, and a compact snapshot cannot safely discard the history needed to reconstruct or authenticate omitted components.

### Phase A audit result and remaining work

Inspected transition paths confirm the following mandatory components for any future complete state commitment:

1. SNN balances and nonces.
2. Validator stake values and jailed status after evidence/slashing.
3. EVM account nonce/balance state when enabled.
4. Withdrawal replay-protection IDs, or a separately authenticated canonical representation that proves the same set.
5. Any additional mutable field later introduced that is read by block validation, certificate validation, fork choice, or transition execution.

Genesis-derived economics, vesting, treasury policy, chain ID, and validator initial configuration should be bound by the exact Genesis hash rather than redundantly accepted from a snapshot peer. Block history and certificates remain the authentication path for checkpoint finality and replay unless a separately specified proof system replaces them.

Phase A is not complete merely because these paths were inspected. Remaining tasks are to enumerate every state read in fork-choice/recovery and local signing safety, build focused regression tests that demonstrate the current V1 scope without changing V1 semantics, and independently review the resulting test coverage before proposing V2.

## 4C. Fork-choice, restart, and local signing-safety audit

Additional inspection of `chain/forkchoice.js`, `chain/consensus.js`, `node/consensus-safety.js`, and `ChainNode.init()` confirms three separate trust domains:

1. **Chain history and fork choice.** Startup and peer synchronization replay candidate block history from the configured Genesis and validate each commit certificate. Fork choice refuses a candidate that changes the local committed prefix; on hybrid chains it then compares cumulative work among candidates preserving that prefix. A longer or heavier peer chain is not sufficient if it rewrites the committed prefix. The current sync path is full-history validation, not checkpoint bootstrap.
2. **Consensus round state.** Proposals, votes, seen-round tracking, outboxes, and per-height caches are runtime state. They are rebuilt or reset as the chain tip changes. A persisted lock is restored only from the local safety journal and its polka is re-verified before reuse.
3. **Validator-local safety journal.** `consensus-safety.json` binds chain ID and validator identity, persists vote intent before signing, stores locks/polka and the committed height/hash, and rejects rollback or identity mismatch. Startup validates the chain first, then reconciles the journal to the verified local tip. This journal is not chain-wide consensus state and must never be overwritten by a peer snapshot.

### Consequence for a future checkpoint

A checkpoint at height N cannot be accepted merely because it has a block hash, a certificate, or a high cumulative-work claim. The verifier must establish the validator set that was active before N, validate the certificate and the chain-specific finality rules, authenticate the state payload, and preserve the node's local anti-double-sign journal independently. The existing implementation does not yet provide a compact proof that replaces full replay from Genesis.

The audit therefore keeps two distinct requirements:
- **Network checkpoint trust:** consensus-authenticated finality, validator-set context, complete state commitment, and a verifiable history anchor.
- **Local validator rollback safety:** preserve and monotonically reconcile the validator's own durable safety journal; peer data must never reset or lower it.

This inspection documents current behavior only. It does not implement checkpoint sync, alter fork choice, or relax full-history replay.

## 5. Draft stateRootV2 commitment shape (design only; not protocol-approved)

The audit supports a versioned, domain-separated commitment over the *minimal canonical state that can affect future validation and transitions*. It should not blindly hash every historical or operational record.

### Proposed component inventory

| Component | Canonical content | Why it is included |
|---|---|---|
| SNN ledger | Sorted account address, balance, and nonce tuples | Current spend authorization and balance state |
| Validator set state | Sorted public key and stake tuples, plus sorted jailed public keys | Certificate weights, validator eligibility, and slashing outcome |
| Withdrawal replay state | Sorted canonical withdrawal IDs (or a rigorously specified authenticated accumulator with equivalent membership semantics) | Prevents replay of an already executed treasury withdrawal |
| EVM account state | Existing deterministic EVM account root, when enabled | EVM transfer balances and nonces |
| Chain domain | State-root version, chain ID, and configured Genesis hash | Prevents cross-chain and cross-version root reuse |

Genesis-derived economics, vesting, treasury signer policy, validator initial configuration, and chain rules should be bound by the exact Genesis hash. They should not be accepted as independent peer-controlled snapshot fields.

Historical transaction bodies and block certificates remain necessary to authenticate the checkpoint and reconstruct omitted derived indexes unless a separately reviewed proof format replaces full replay. They are not automatically part of the minimal state payload merely because they are needed for replay. Mempools, pending evidence, receipt indexes, consensus caches, and the local anti-double-sign journal remain outside the network state root; the local journal must remain independently durable.

### Proposed deterministic construction

1. Define a strict schema for every component, including integer ranges, lowercase fixed-width keys/hashes, and explicit empty-set encodings.
2. Sort every map/set by bytewise canonical key order; encode all large integers as canonical unsigned decimal strings or fixed-width big-endian integers. Never rely on JavaScript object insertion order or floating-point numbers.
3. Hash each component with a distinct domain tag and schema version (for example, separate tags for ledger, validator state, withdrawal replay state, and EVM state).
4. Combine component hashes in a fixed, versioned order under a separate top-level domain tag that includes chain ID and Genesis hash.
5. Reject duplicate keys, duplicate withdrawal IDs, non-canonical encodings, out-of-range values, unknown mandatory fields, and mismatched chain/version identifiers before comparing the root.
6. Keep V1 verification behavior unchanged. V2 activation must be an explicit protocol-version/Genesis decision with a defined activation height and migration/replay rules; never infer activation from the presence of a field.

This is a proposal for review, not a final serialization specification. Before implementation, the design must answer whether withdrawal replay IDs are bounded, how their accumulator evolves without false negatives, and how a checkpoint proves the validator set active immediately before its certified block. A plain hash of an unbounded set may be correct but expensive; a Merkleized set or authenticated accumulator requires its own membership, non-membership, update, and canonical-proof specification.

### Mandatory V2 acceptance gates

- Independent implementation reproduces identical roots from equivalent states created in different insertion orders.
- Mutating any single consensus-critical component changes the root.
- Equivalent states with different historical transaction ordering produce the same root when their canonical future-transition state is identical.
- Wrong chain ID, Genesis hash, version, duplicate entries, malformed integers, and non-canonical encodings are rejected.
- Slashing, jail/unjail policy (if later introduced), treasury withdrawal replay, SNN transfers, fee settlement, issuance, and EVM transfers each have transition-to-root tests.
- Snapshot restore from an authenticated checkpoint matches a full Genesis replay byte-for-byte at the canonical state layer.
- Cross-version, rollback, truncation, omission, and malicious-peer tests pass before any activation proposal.

No V2 code, protocol activation, Genesis edit, state pruning, or snapshot import is included in this PR.
## 4D. Phase A code-level snapshot audit (2026-12-06)

This section records the concrete implementation boundary found in the current main source. It is an audit refinement, not an activation decision.

### What the current V2 root actually commits

The implementation in chain/stateroot-v2.js currently computes three component commitments:

| Current component | Included by code | Not included / important boundary |
|---|---|---|
| ledgerRootV2 | Sorted balances, account nonces, executed treasury-withdrawal IDs, and faucet-recipient replay markers | Full transaction history, ledger record count/height, and the private Ledger.#sealed guard |
| validatorRootV2 | Sorted validator public keys, stake values, and jailed flags | Local validator signing journal and consensus round caches |
| EVM root | Sorted EVM account addresses, nonces, and balances | Contract code/storage, receipts, logs, and Ethereum MPT semantics; the current EVM slice is transfer-only |
| Composite V2 | Domain-separated hash of the three roots above | The composite function itself does not directly encode chain ID or Genesis hash; the checkpoint envelope and block/certificate verification must bind those explicitly |

The existing tests in tests/stateroot-v2.test.js cover balance, nonce, faucet marker, withdrawal replay marker, stake, jail status, and EVM-root sensitivity. They do not make the current V2 root a self-contained checkpoint authentication mechanism.

### Ledger-specific import constraint

Ledger.toJSON() currently exports the full transaction history as well as balances and nonces. Ledger.fromSnapshot() replays that history, verifies signatures/record order, reconstructs withdrawal/faucet replay markers, and compares the reconstructed canonical ledger. It is therefore a full-history integrity/rebuild operation, not a compact authenticated-state importer.

The private Ledger.#sealed flag is set by transfer, issuance, and protocol movement, and prevents later genesis minting. It is not part of ledgerRootV2. It is not currently mutated by normal post-Genesis chain replay except through the corresponding ledger operations, and consensus block execution does not call genesisMint after constructing Genesis state. Nevertheless, any future compact importer must not restore a post-Genesis ledger with this guard accidentally open: it must conservatively seal the imported ledger (or introduce a separately reviewed, versioned commitment/restore rule). This is an API-integrity requirement, not evidence that current block validation accepts post-Genesis minting.

### Checkpoint identity and local safety separation

A future envelope must carry and validate, at minimum, the exact chain ID and canonical Genesis hash in addition to the checkpoint height, block hash, parent hash, timestamp, certificate, and validator-set context. The V2 composite root is not sufficient on its own to distinguish two chains that happen to have identical component state.

The local consensus-safety.json journal remains a separate durable trust domain. Startup currently replays the chain before reconciling this journal; a future snapshot importer must preserve the journal monotonically and must never replace it with peer-provided data. A checkpoint cannot authorize lowering committed height, changing validator identity, or discarding vote/lock history.

### Implementation boundary

The source audit confirms that the next safe engineering step is still a local-only deterministic snapshot format and round-trip verifier, not network snapshot sync or pruning. It must:
1. Export a versioned envelope bound to the exact Genesis identity and a locally verified checkpoint.
2. Carry canonical SNN balances/nonces, withdrawal and faucet replay markers, validator stake/jail state, and EVM account state when enabled.
3. Restore into a staged, isolated state; reject unknown versions, duplicate/non-canonical entries, chain/Genesis mismatch, missing replay markers, and inconsistent component roots.
4. Keep the full block log and local consensus-safety journal untouched; do not replace or prune either.
5. Compare the restored canonical state against an independent full replay from Genesis in tests before any future performance claim.
6. Force the restored post-Genesis ledger into a sealed state, without making a peer snapshot authoritative.

This step must not accept network-provided checkpoints, change the active Testnet/Mainnet Genesis, activate StateRoot V2, change consensus, or prune historical blocks. Any future network snapshot trust or pruning remains a separate, explicitly approved phase.


## B78 implementation notes

- `node/state-snapshot.js` exports `exportStateSnapshot` (alias `createSnapshot`) and `importStateSnapshot` (alias `loadSnapshot`).
- A snapshot directory contains `manifest.json` plus `segments/segment-XXXX.json`.
- The manifest binds format/version, chain ID, Genesis hash, height, state root, timestamp, transaction count, segment count and per-segment SHA-256/size/range.
- Import validates the manifest schema, segment hashes/sizes/ranges, Genesis identity, height, transaction count, timestamp and recomputed state root. Import is atomic: it writes `chain.json` only after verification.
- CLI: `node node/cli.js snapshot export --data <dir> --genesis <file> --out <dir>` and `node node/cli.js snapshot import --data <dir> --genesis <file> --snapshot <dir-or-manifest>`.
- A node started from an imported snapshot verifies the replayed state root during `init()` before serving.
