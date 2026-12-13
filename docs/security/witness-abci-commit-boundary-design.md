# Witness ABCI commit boundary and durable batch design

**Status:** implementation design gate for the disposable CometBFT v0.40.1 prototype. Not production approval.
**Scope:** define how the deterministic witness state machine is staged and durably committed by the pinned ABCI application.
**Non-goals:** SmartNode block consensus, validator selection/stake, user balances, token economics, EVM, VRF, PQC activation, Genesis, Testnet/Mainnet activation, or real signing keys.

## 1. Verified pinned API contract

The prototype is pinned to CometBFT v0.40.1 and Go 1.25.0. The exact upstream CometBFT v0.40.1 ABCI interface separates the application hash from the durable commit acknowledgement:

- FinalizeBlock receives the decided block and its transactions, and ResponseFinalizeBlock carries AppHash.
- Commit is called after FinalizeBlock and ResponseCommit carries RetainHeight; it does not return AppHash.
- Info reports the last committed application height and hash for restart/replay coordination.
- Snapshot methods are part of the interface; until a complete authenticated snapshot format exists, snapshot installation must fail closed.

The current witness/abci_disabled.go is intentionally safe: it rejects every non-empty transaction and accepts only empty proposals. It must not be replaced with a permissive application until the persistence boundary below is implemented.

## 2. Required state lifecycle

The ABCI application must keep two distinct states:

1. **Committed state** — the state represented by the durable WAL and the last acknowledged CometBFT application commit.
2. **Pending finalized state** — a deterministic candidate produced by FinalizeBlock, not yet published as committed.

FinalizeBlock MUST:
- validate every transaction's envelope, chain ID, body encoding and command tag;
- evaluate the block's commands in order against an isolated clone of the last committed state;
- produce deterministic per-transaction results and the candidate application hash in ResponseFinalizeBlock.AppHash;
- retain the candidate in memory with its exact height, CometBFT block hash, previous app hash and ordered transaction bytes;
- perform no durable mutation to the committed WAL.

Commit MUST:
- require exactly one pending finalized candidate and reject an absent or mismatched candidate;
- atomically append one batch record containing the committed height, CometBFT block hash, previous app hash, resulting app hash, and every ordered transaction byte sequence;
- fsync the complete batch before publishing the new in-memory committed state or acknowledging success;
- return only the required ResponseCommit fields (including RetainHeight policy); the app hash was already returned by FinalizeBlock.
- be idempotent for a retry of the exact same height/block/batch after an ambiguous response;
- fail closed if the same height is presented with different block ID, transaction bytes, previous root, or resulting root.

A process restart before Commit must discard the uncommitted pending candidate. A restart after the batch is durably written but before the Commit response is delivered must replay the batch; Info must report the same committed height and app hash. No partially applied subset of a block may become visible.

## 3. Why the current WAL adapter is not yet an ABCI commit store

witness/durable_store.go currently persists and fsyncs each command separately in DurableStore.Apply. It is a useful single-process reference WAL, but it does not provide an atomic multi-command block commit record with CometBFT height/block identity.

Calling DurableStore.Apply directly from FinalizeBlock would publish commands before CometBFT's application Commit boundary. Calling it repeatedly from Commit would permit a crash to leave a prefix of one block committed. Neither integration is acceptable.

The next storage implementation therefore needs a batch-level API and a versioned WAL record. It may reuse the state-machine transition logic, but it must not reuse per-command persistence as if it were an atomic block transaction.

## 4. WAL batch record and replay invariants

The prototype batch record must be canonical and bounded. At minimum it binds:
- record format version;
- witness chain ID;
- CometBFT height and block ID;
- previous committed application hash;
- ordered canonical transaction bytes (including authorized conflict-evidence commands);
- resulting application hash;
- a domain-separated checksum over the entire record.

Replay MUST verify the complete record checksum, exact monotonic height progression, previous-root continuity, canonical command decoding, deterministic transition results, and resulting root. A torn final record may be truncated only when its framing proves it is an incomplete tail. A complete malformed, checksum-invalid, height-skipping, or root-mismatching record must halt startup.

A repeated exact commit is a no-op that returns the already committed root. A conflicting replay at an already committed height is corruption and must halt.

No snapshot may be accepted until snapshots bind the same chain ID, height, block ID, application root, state schema, and independently authenticated freshness evidence. The current scaffold's snapshot abort behavior remains correct.

## 5. Determinism and transaction result rules

All replicas must derive identical results from identical committed block inputs:
- no wall-clock time, random values, local paths, environment-dependent data, or map iteration order in consensus state;
- command authorization verification must be deterministic and configured identically on all replicas;
- invalid transactions produce deterministic rejection results and do not mutate state;
- authorized operation-ID conflicts may be committed as explicit audit evidence only when the reference state machine says the conflict is authorized;
- a malformed envelope or wrong chain ID must never be normalized into a valid command.

The prototype must not ship a permissive or test-only authorization verifier as a production default. Missing verifier configuration is a startup failure.

## 6. Required implementation and tests

Implement in a separate, disposable witness prototype:
1. a pending-block object keyed by height and block ID;
2. a pure block evaluator over a cloned committed state;
3. a versioned atomic batch-WAL append/replay API;
4. FinalizeBlock staging and Commit publication using the exact v0.40.1 ABCI interface;
5. Info reporting committed height and app hash;
6. deterministic transaction results and fail-closed handling for duplicate/conflicting heights;
7. crash-injection tests before batch append, during a torn append, after fsync/before response, and during restart replay;
8. two-replica and four-process tests proving equal app hashes for the same committed block sequence;
9. tests proving an uncommitted finalized block is discarded on restart and never leaks into committed state;
10. tests proving snapshots remain rejected until authenticated snapshot semantics are implemented.

The current per-command WAL tests remain useful but do not satisfy these block-atomicity tests.

## 7. Explicit hold

This design does not create a replicated witness network, a production authority policy, an independent trust root, a commit-proof verifier, an anti-rollback anchor, or signer key fencing. Four local processes are only a process-wiring prototype, not four independent operators or failure domains.

Do not connect this application to the production signer or real validator keys. Keep DisabledABCIApplication as the only selectable runtime until the complete batch-commit implementation, exact-head CI, multi-process fault tests, independent proof verification, and independent security review all pass.
