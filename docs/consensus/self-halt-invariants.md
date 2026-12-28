# Self-halt invariants

This document inventories every path where the node stops itself (`stop()` / `startup-error` / fatal storage fault) and the invariant each path protects.

| Path | Trigger | Protected invariant | Negative test | Correct restart behavior |
|---|---|---|---|---|
| `node/cli.js` startup catch | `node.init()` throws (storage lock, consensus safety, migration) | Fail closed on uncertain storage state | CLI integration tests | Operator fixes storage/migration, then restarts |
| `node/chain-node.js` `assertConsensusChainCompatible()` | Peer/local chain conflicts with durable lock without overriding proof | Anti-equivocation: no adoption of a conflicting block at the lock height | `tests/consensus-safety.test.js`, `tests/stateroot-v2-peer-sync.test.js`, `tests/b58-consensus-lock-recovery.test.js` | Accept only a chain finalized strictly above H with valid proof; otherwise remain stopped |
| `node/chain-node.js` `persistConsensusTip()` | Cannot advance consensus safety journal | Journal height/hash must match committed tip | `tests/node-block-log.test.js` | Reconcile journal to stored tip on startup if proof exists; else stay stopped |
| `node/chain-node.js` `commitBlock()` catch | Persisting committed block or consensus tip fails | No consensus progress on uncertain storage | `tests/network.test.js` | Restart replays chain and reconciles journal |
| `node/chain-node.js` `adoptSyncedChain()` catch | Persisting synced chain or consensus tip fails | No partial adoption | `tests/stateroot-v2-peer-sync.test.js` | Restart retries sync; local chain unchanged |
| `node/chain-node.js` sync loop | `storageFault !== null` or `STORAGE_FAULT` | Stop processing network traffic on storage fault | `tests/network.test.js` | Operator inspects storage; restart after repair |
| `chain/consensus.js` `ensureHeight()` | `beginHeight()` persistence fails | Vote/proposal journal must be durable before signing | `tests/validator-signer.test.js` | Restart reconciles safety state |
| `chain/consensus.js` `recordProposal()` / `recordVote()` | Durable write fails | No unsigned/ambiguous signing commitment | `tests/validator-signer.test.js` | Restart replays durable intent or stays stopped |
| `chain/consensus.js` `setLock()` | Durable lock write fails | Lock must be durable before unlocking work | `tests/validator-signer.test.js` | Restart restores lock from journal |
| `node/consensus-safety.js` `load()` | Missing/migration-required/rollback/corrupt journal | Anti-rollback and migration safety | `tests/consensus-safety.test.js` | Operator performs explicit migration; no silent reset |
| `node/consensus-safety.js` `markCommitted()` | Rollback or conflicting hash | Monotonic committed height/hash | `tests/consensus-safety.test.js` | Restart reconciles from stored chain |
| `node/storage-recovery.js` external anchor | Anchor beyond stored chain | Prevent signing after rollback beyond external anchor | `tests/storage-recovery` tests | Restart after trusted checkpoint recovery |

Restart behavior rule: a self-halt caused by a storage fault requires operator inspection. A self-halt caused only by a stale durable lock must clear once a peer chain supplies valid finality proof strictly above the lock height.
