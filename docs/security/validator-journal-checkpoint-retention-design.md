# Validator journal checkpoint and retention protocol

**Status: design proposal only — not implemented, not consensus-approved, and not an operator procedure.**

This note defines the minimum properties a future bounded-retention design must satisfy for the local consensus-safety journal and the validator signer journal. It deliberately does not change either journal, signing behavior, consensus rules, Genesis, validator membership, or network configuration.

## 1. Problem statement

The two journals protect different boundaries:

- The node-side V2 consensus-safety journal preserves proposal/vote intents, the current lock and its proof, and the committed chain anchor.
- The signer-side journal independently prevents a key from signing conflicting messages, including when the node-side journal is incomplete or a signing response is lost.

The node journal logically compacts old rounds within a height, but a retained block and polka can still be large. The signer journal currently retains records across heights. Neither has a protocol-derived serialized-size bound. A record-count cap or byte cap alone is unsafe: it can discard evidence, create ambiguous recovery, or turn storage pressure into silent signing without durable state.

## 2. Non-negotiable invariants

Any implementation must preserve all of these:

1. **Write-ahead:** the exact signing intent is durably committed before private-key use.
2. **Tuple uniqueness:** for a given `(chainId, validatorKey, height, round, operation)`, at most one canonical preimage/target may ever be signed.
3. **Monotonic floor:** after the signer has durably accepted a higher height, it must never sign at a lower height. Within the highest height, it must never sign below the highest durably accepted round. This rule applies across proposal, prevote, and precommit operations.
4. **Unknown outcome:** timeout, process crash, lost response, or failed publication never proves that signing did not happen.
5. **Lock preservation:** a node checkpoint must retain the current lock's block and independently verifiable polka evidence until a protocol-defined transition proves that evidence is no longer needed.
6. **Fail closed:** missing, corrupt, stale, incomplete, or unverifiable checkpoint state prevents signing. No fallback to in-memory-only state.
7. **No implicit repair:** software must not delete, truncate, rewrite, or auto-upgrade existing journals to make a checkpoint fit.
8. **Chain-domain binding:** every checkpoint is bound to chain ID, validator public key, journal schema, and the exact consensus protocol version.

## 3. Candidate signer checkpoint model

The signer journal is the first place where a compact high-water representation may eventually be useful. The current signer already serializes requests through one queue and rejects lower heights and lower rounds at the highest height. A future checkpoint could summarize old detailed records only if the summary preserves that exact rejection behavior.

A candidate checkpoint record would contain:

- schema and checkpoint format versions;
- chain ID and validator public key;
- monotonically increasing checkpoint sequence;
- highest accepted height and, for that height, highest accepted round;
- for the retained high-water tuple, the complete per-operation request identities, canonical messages, targets, and signatures or durable intent status;
- a cryptographic digest/root over the complete prior record history being compacted;
- the previous checkpoint digest, forming an append-only checkpoint chain;
- the last replay-verified committed chain height/hash known at checkpoint creation;
- creation metadata needed for audit, without treating local wall-clock time as authority.

**Important:** the high-water fields are not sufficient by themselves. The checkpoint must prove that every earlier signer record was included in the compacted prefix. A hash chain or Merkle root can commit to the prefix, but does not by itself prove that the prefix is complete or prevent an attacker from restoring an older valid file.

### Safe compaction transition (candidate)

1. Stop accepting new signer requests and drain the serialized signing queue.
2. Verify the current journal schema, every record, signer identity, request/preimage binding, and all existing high-water constraints.
3. Build a checkpoint covering the complete current history, preserving all records needed at the highest height/round and retaining the digest of the compacted prefix.
4. Persist the checkpoint to a new exclusive temporary file; fsync it; atomically publish it; fsync the containing directory.
5. Verify the published checkpoint by reopening it and checking its complete chain of digests and all retained records.
6. Only after the checkpoint is independently verified may detailed records strictly below the retained high-water boundary be omitted from the next canonical state.
7. Preserve the prior journal/checkpoint as a recoverable generation until backup and anti-rollback requirements are satisfied. Never delete the only complete copy during the same transition.

This sequence is a design outline, not permission to implement compaction yet. Atomic rename protects against partial writes, not rollback to an older valid generation.

## 4. Anti-rollback is the decisive unresolved requirement

A local hash chain is not enough. An attacker, faulty restore, or operator can replace the current journal and checkpoint with an older internally valid snapshot. If the older snapshot has a lower high-water floor, the signer could forget a previously issued signature.

Before signer compaction can be enabled, at least one independently protected monotonic witness is required, for example:

- a hardware-backed monotonic counter or secure element with a documented rollback model; or
- a separately administered remote signer service whose durable state is authoritative and whose authenticated reconciliation cannot return a stale snapshot; or
- another independently reviewed, chain/governance-anchored mechanism that proves checkpoint freshness and completeness.

A normal file backup, a second copy on the same host, a hash stored beside the journal, or a local timestamp is not an anti-rollback witness. If the chosen platform cannot provide a trustworthy monotonic witness, the local signer must retain its complete history and fail closed when storage is exhausted; it must not claim bounded storage.

A remote witness must authenticate chain ID and validator identity, enforce strictly increasing checkpoint sequence/high-water values, reject stale sequence numbers, and make checkpoint acceptance atomic with the corresponding signer state. Its outage or ambiguous response blocks new signing.

## 5. Node-side consensus-safety checkpoint requirements

The node journal cannot be compacted using the signer high-water summary alone. It must preserve enough evidence to safely recover the consensus state:

- committed height and hash, checked against a replay-verified local chain;
- current height and all current-height durable vote/proposal high-water information;
- current lock round, block, and full polka evidence required to re-propose the locked value;
- any protocol-defined valid-value proof needed for safe unlock/re-proposal;
- a checkpoint digest chain and schema/protocol identity;
- enough information to reject a chain rollback or a conflicting lock after restart.

A commit certificate for a block is not automatically a substitute for the locked block's polka. A checkpoint format must state which exact proof object authorizes each recovery action and must verify it from validator-set membership and weights at the relevant height. Do not discard a lock or polka merely because a later block is locally present unless the consensus protocol proves the transition that makes the evidence obsolete.

For old committed heights, a future design may be able to replace detailed per-round records with a checkpoint anchored to a replay-verified committed block. That is safe only after a protocol proof establishes that no older-height signature can ever be accepted or emitted again, including after restoring a stale node snapshot. This project does not yet have an approved proof or format for that transition.

## 6. Size bounds must be derived, not guessed

A real maximum journal size can be calculated only after the protocol specifies and enforces maxima for every component that may be retained, including:

- validator-set cardinality and canonical validator identity encoding;
- signature, vote, proposal, polka, and commit-certificate encoding sizes;
- block header, transaction, evidence, and nested proof sizes;
- maximum retained lock/valid-value payload;
- checkpoint metadata and digest-chain overhead;
- signer-side per-operation retained state at the active high-water tuple.

The existing optional block `maxBytes` and `maxTxs` settings do not establish these maxima. They are not a substitute for proof-size, validator-count, or checkpoint-format limits. No byte cap should be added until the complete upper bound is derived and the relevant protocol limits are approved.

## 7. Crash, restore, and failure matrix

| Event | Required behavior |
| --- | --- |
| Crash before checkpoint temp file is durable | Keep using the previous complete journal; no compaction is considered committed. |
| Crash after temp fsync but before atomic publication | Ignore the incomplete/unpublished candidate; preserve the previous journal. |
| Crash after publication but before directory fsync | On restart, validate both generations; if the authoritative generation cannot be established, halt signing. |
| Crash after publication and directory fsync but before old-generation cleanup | Select the newest checkpoint only after anti-rollback witness verification; preserve old generation until backup policy allows cleanup. |
| Disk full, fsync/rename error, corrupt checkpoint, or witness unavailable | Stop signing; preserve all files and diagnostics; no pruning or in-memory fallback. |
| Restore from an older backup | Reject unless an independent monotonic witness proves it is current or a separately approved recovery/identity-transition procedure is completed. |
| Checkpoint chain gap, digest mismatch, wrong chain/key, or lower sequence | Fail closed and raise an operator security event. |
| Node chain tip conflicts with checkpoint or retained lock | Fail closed; do not repair by adopting whichever source is newer. |
| Signer and node checkpoints disagree | Halt signing; preserve both; perform authenticated three-way reconciliation against the replay-verified chain. |

## 8. Implementation gates

No implementation or data deletion should begin until all of the following are approved:

1. A formal safety argument proving that the proposed retained state is sufficient to reject every forbidden signature after restart, timeout, crash, rollback, and restore.
2. A concrete checkpoint schema, canonical encoding, versioning, digest construction, and migration policy.
3. An independently protected anti-rollback witness and a clear authority model for local versus remote signer state.
4. A node/signer reconciliation protocol with explicit stale, unavailable, partial, and conflicting response behavior.
5. A backup/restore and disaster-recovery runbook that never reuses a key when completeness cannot be proven.
6. Derived protocol maxima for all retained payloads and a mathematically justified storage bound.
7. Deterministic crash-point tests, disk-full and filesystem-failure tests, stale-snapshot/rollback tests, and multi-process/multi-machine fault injection.
8. Independent consensus-protocol and security review, followed by explicit production approval.

Until then, the current behavior remains: do not prune anti-equivocation records; monitor growth; stop signing on storage failure or exhaustion; preserve evidence; and keep validators offline when journal completeness cannot be established.

## 9. Explicit non-goals

This proposal does not change consensus thresholds, round rules, validator membership, Genesis, transaction/block limits, token economics, Testnet/Mainnet activation, VRF, PQC, or EVM behavior. It does not authorize merging the integration PR, migrating V1 journals, or operating with real funds.
