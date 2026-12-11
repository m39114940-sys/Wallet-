# Remote signer startup reconciliation protocol

**Status:** design specification plus executable local reconciliation orchestration and CLI startup gate; production Witness adapter and external anti-rollback trust are not implemented.
**Scope:** fail-closed recovery for the remote validator signer path in PR #185.
**Non-goals:** changing consensus rules, Genesis, validator economics, key rotation policy, or enabling Mainnet.

## 1. Security objective

Before a validator node can issue any new consensus signature after startup or recovery, it must reconcile three independently persisted views:

1. the node's V2 consensus safety journal;
2. the node's replay-verified chain and committed tip;
3. the signer-side durable anti-equivocation journal.

The objective is not to make these stores agree by rewriting them. The objective is to prove that every relevant signing intent and outcome is mutually consistent and that no store is missing, stale, rolled back, corrupt, or bound to another validator/chain.

A reconciliation failure MUST keep remote signing disabled. There is no automatic local-key fallback, journal reset, record deletion, or conflict repair.

## 2. Current implementation boundary

The current HTTPS signer exposes `POST /v1/sign` and an authenticated, bounded read-only history endpoint (`POST /v1/history`). The signer journal persists a write-ahead intent before invoking the key provider and serializes requests within one process. Complete history snapshots include a challenge echo, deterministic record ordering, record count, and state digest; truncated snapshots are explicitly marked incomplete.

The node-side executable orchestration is now implemented in `node/signer-startup-reconciliation.js`. It reads and validates complete chain-replay, node-safety, and signer-history views; checks record/preimage consistency and local signatures; obtains a per-startup challenge-bound Witness proof; calls the provider's quorum verifier; re-reads chain/node tokens and signer history; and returns a reconciled receipt only when these checks pass. `node/signer-cli.js` requires `--startup-reconciliation-module` and opens the HTTPS listener only after the gate returns `signingAllowed: true`. Missing, incomplete, conflicting, changed, or unverifiable evidence halts startup. CLI integration tests use an explicitly test-only deterministic provider.

This is **local orchestration, not a production trust implementation**. No production adapter is supplied that independently extracts replay-verified chain/node snapshots and verifies actual Witness quorum signatures against an independently pinned, versioned validator-set trust root. The Node CometBFT LightBlock verifier and Go commit-proof envelope are not wired into that adapter. The local history snapshot's `freshness` remains `unproven-local`; it does **not** establish anti-rollback freshness. No independent multi-host anti-rollback witness/backend is deployed. A local lock file and valid journal digest do not prove that an older valid journal was not restored.

**First-enrollment/rollback ambiguity remains open:** `ValidatorSignerJournal.load()` currently treats a missing `validator-signer-journal.json` as a valid empty journal. The code cannot distinguish a genuinely new signer deployment from deletion, storage loss, or restoration to a state predating the first record. Because the journal is the source of the signer's local high-water mark, accepting that absence can reset the in-process anti-regression floor. Production design must require an explicit, auditable first-enrollment state anchored outside the journal rollback domain; after enrollment, a missing journal or enrollment marker MUST halt signing. A local marker stored beside the journal is insufficient if both can be rolled back together.

The provider-neutral external Witness HTTPS client and wire contract are specified in [signer-witness-http-api.md](signer-witness-http-api.md), but they do not provide a deployed quorum or rollback trust root. The production adapter, trusted validator-set bootstrap/transitions, external freshness anchor, and independent operational review remain release gates. The executable gate is not evidence that real-key production signing is safe.

## 3. Trust and identity binding

Every reconciliation session MUST be bound to all of:

- protocol version;
- exact `chainId`;
- exact validator public key;
- signer instance identity and deployment identity;
- node identity authenticated by TLS 1.3 mutual authentication;
- a fresh node-generated challenge/nonce;
- a monotonic signer journal generation or an equivalent externally witnessed anti-rollback value;
- the exact chain tip and V2 safety-journal checkpoint observed by the node.

The signer MUST derive chain and validator identity from its configured authorization, not trust caller-supplied identity fields. The node MUST verify the returned identity against Genesis and its configured remote signer.

A response MUST be authenticated and integrity-protected. TLS authenticates the live peer, but TLS alone does not prove journal completeness, freshness, or single-writer ownership.

## 4. Required read-only reconciliation view

The future signer interface MUST return a bounded, deterministic, read-only view sufficient to compare every record relevant to the node's safety-journal horizon. At minimum, each record includes:

- chain ID and validator public key;
- height, round, operation;
- proposal polka round when applicable;
- target hash or the exact protocol NIL value;
- canonical message/preimage or a cryptographic commitment to its exact bytes;
- request ID derived from the canonical semantic envelope;
- durable status: intent or signed;
- signature for signed records, plus enough data to verify it;
- journal sequence/generation and integrity commitment.

The response MUST also state the exact queried range, whether the view is complete, the journal generation, and the authenticated anti-rollback witness used to establish freshness. Pagination MUST be snapshot-consistent: all pages belong to one immutable generation, and missing, duplicated, reordered, or cross-generation pages invalidate the result.

A partial listing, a timeout, an unsupported range, a stale generation, or an ambiguous completeness claim MUST be treated as unavailable—not as an empty journal.

The signer MUST NOT expose private-key material, provider secrets, passphrases, or unrelated validators' records.

## 5. Canonical tuple and request identity

The anti-equivocation tuple is:

`(chainId, validator, height, round, operation)`.

For every tuple, compare the full canonical semantic envelope, not only its request ID. The request ID is a correlation/integrity identifier; it is not a substitute for checking the exact chain, validator, height, round, operation, proposal polka round, target, and canonical message bytes.

The signer MUST independently recompute the consensus preimage from structured fields. The node MUST independently validate any returned signature against the exact expected preimage and validator public key.

A second request for the same tuple is recoverable only when every semantic field and canonical preimage is identical.

## 6. Startup state machine

The node starts in `SIGNING_DISABLED`.

1. Acquire the node storage lock.
2. Replay the local chain from Genesis and validate all certificates.
3. Load and validate the V2 consensus safety journal against the replay-verified chain.
4. Establish the authenticated signer session and obtain one complete, snapshot-consistent history view.
5. Verify signer identity, chain ID, validator key, freshness witness, generation, and completeness.
6. Compare all records across the three sources for the overlapping safety horizon.
7. Verify every signed record's signature and every request's canonical message.
8. Persist a local reconciliation receipt bound to the observed chain tip, node journal checkpoint, signer generation, signer identity, and challenge.
9. Re-check that none of the local source generations/tips changed during reconciliation.
10. Only then transition to `SIGNING_ENABLED`.

Any error, mismatch, unavailable witness, incomplete view, concurrent mutation, or ambiguous outcome transitions to `HALTED`. A later retry requires a new authenticated session and complete reconciliation; it must not silently reuse an expired view.

A reconciliation receipt is evidence of one successful observation, not a permanent authorization. It becomes invalid when the chain tip, node safety journal, signer generation, validator identity, or signer trust configuration changes.

## 7. Mandatory outcome matrix

| Node journal | Signer journal | Replay-verified chain | Required outcome |
| --- | --- | --- | --- |
| Exact intent | Exact same intent | No contradiction at height/target | Recover only the exact same request; do not create a different target. |
| Exact intent | Exact same signed record | Chain consistent | Verify signature and recover the exact result. |
| Intent exists | Record absent | Chain consistent | Halt unless the signer supplies an authoritative complete-view proof and the protocol proves intent-before-sign atomicity for this signer generation. Never infer that signing did not occur from a timeout or ordinary empty response. |
| Record absent | Signer has intent or signature | Any | Halt; preserve evidence. Do not synthesize or delete the node record automatically. |
| Same tuple | Different request ID or semantic fields | Any | Halt immediately as equivocation/conflicting history. |
| Record exists | Signer record targets a different block/NIL value | Any | Halt immediately. |
| Any | Any | Chain contradicts recorded lock, checkpoint, height, or target | Halt; possible rollback or conflicting history. |
| Any | Any | Signer generation is older than the last trusted witness | Halt; possible signer journal rollback. |
| Any | Any | View is incomplete, corrupt, unavailable, unauthenticated, or identity-mismatched | Halt; fail closed. |
| Exact records | Exact records | Chain and journals agree | Permit only the normal consensus path after the receipt is durably recorded. |

## 8. Intent and unknown-outcome semantics

A node-side timeout, connection reset, process crash, or lost response does not prove that the signer did not persist intent or produce a signature.

The only safe retry is the exact same canonical request. A new target for the same tuple is forbidden until authoritative reconciliation establishes a safe state. If the signer cannot provide a complete and freshness-proven history, the validator remains halted for operator investigation.

An intent-only signer record is not permission to issue a different request. It is an anti-equivocation reservation.

## 9. Anti-rollback and single-writer requirements

A local file lock protects only the supported local single-process deployment. It does not establish safety across hosts, restored snapshots, copied data directories, or weak network filesystems.

Before production use, the design MUST choose and validate one explicit deployment model:

- a provably single signer writer with exclusive storage ownership and operational fencing; or
- a durable coordination/storage primitive with atomic compare-and-set or transactional sequence advancement, independently reviewed and crash-tested.

A freshness witness MUST live outside the rollback domain it is intended to detect. Merely storing a generation counter beside the signer journal is insufficient because both can be rolled back together.

The proposed external witness API, first-enrollment ceremony, compare-and-set semantics, local-write ordering, startup matrix, and focused acceptance cases are specified in [signer-anti-rollback-witness-contract.md](./signer-anti-rollback-witness-contract.md). That contract remains design-only until a concrete independently administered backend and trust root are selected and validated.

Two signer instances MUST NOT be allowed to sign for the same validator identity concurrently unless the chosen coordination mechanism proves single-writer/fencing semantics under partitions, process pauses, host restart, and storage failover.

## 10. Retention, pagination, and bounded responses

The signer must retain enough history to cover every node safety-journal intent that can still affect signing safety. Pruning by height/round alone is not sufficient unless a separately approved checkpoint protocol proves that pruned records are covered by a durable, externally witnessed commitment.

The reconciliation view must be bounded in bytes and time. If the required history cannot fit in a single response, use snapshot-consistent pagination with:
- a stable generation and snapshot identifier;
- deterministic ordering;
- explicit start/end range;
- per-page integrity commitments;
- a final completeness commitment;
- strict page count and byte limits.

If the implementation cannot prove that the view covers the full required horizon, it MUST fail closed. Do not silently truncate or report a partial view as complete.

## 11. Operator recovery

A detected mismatch is a security incident, not a self-healing condition.

The recovery procedure must:
1. stop signing and preserve both node and signer data directories read-only;
2. capture chain tip, node journal checkpoint, signer generation/witness, signer identity, and reconciliation diagnostics;
3. verify backups and provenance independently;
4. require an authorized operator decision with dual control for any recovery that changes trusted state;
5. preserve original evidence and record every action;
6. resume only after a reviewed recovery plan and a fresh successful reconciliation.

No CLI flag may bypass reconciliation in production mode. A development-only bypass, if ever approved, must be impossible to enable in a production build/configuration and must never be presented as safe.

## 12. Focused acceptance and fault-injection plan

Avoid duplicating the existing envelope, TLS, and anti-equivocation unit suites. Add only tests that prove this new cross-store behavior:

1. Exact node intent + exact signer intent + consistent chain permits exact recovery.
2. Exact signed record is recovered only after signature verification.
3. Node-only intent with absent signer record halts by default.
4. Signer-only intent/signature halts and preserves evidence.
5. Same tuple with different request ID, message, polka round, target, or NIL value halts.
6. Chain rollback/conflict against either journal halts.
7. Corrupt, unavailable, unauthenticated, stale, incomplete, or wrong-identity signer view halts.
8. Snapshot pagination with a generation change between pages halts.
9. Signer generation rollback against an external witness halts.
10. A crash at every boundary between intent persistence, signature creation, response delivery, reconciliation receipt persistence, and signing enablement never enables a conflicting signature.
11. Two signer processes racing on the same tuple cannot sign different targets under the approved deployment model.
12. Reconciliation receipt becomes invalid after any bound source changes.

Run the narrow reconciliation suite once per coherent implementation change. Run the full CI matrix once after the integrated feature is complete. Do not repeat unrelated tests unless a change affects them.

## 13. Implementation gates

Implementation MUST remain blocked until these design decisions are explicitly resolved:

- authoritative source and storage of the anti-rollback witness;
- single-writer/fencing model and its failure semantics;
- exact completeness proof and retention horizon;
- snapshot-consistent pagination and response limits;
- receipt persistence and invalidation rules;
- operator recovery authorization and evidence format.

After those decisions, implement in separate reviewable stages: protocol types and validators; signer read-only snapshot; node reconciliation engine; startup signing gate; fault-injection tests; deployment and recovery runbooks; independent security review.

Until every gate is complete, remote signer mode remains a prototype and MUST NOT protect production validator keys or real funds.


The implemented bounded history transport is documented in [remote-signer-history-api.md](./remote-signer-history-api.md). Its complete-view digest is an integrity commitment only; it is explicitly not an anti-rollback freshness proof.
