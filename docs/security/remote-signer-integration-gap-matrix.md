# Remote signer integration gap matrix

**Evidence snapshot:** PR #183 head `bdf40fe832bb5e423d7380f5866ac231be2d3316`, compared with the then-current `main` base `5d030883c47c328e4a4a976ce28a268ec8da9a7f`.

**Status: review evidence, not an implementation approval.** This matrix describes the proposed PR #183 branch. It must not be read as a claim that these files or behaviors are present on `main`. Re-check every path and line against the exact head before acting on it.

## Executive finding

PR #183 contains meaningful local hardening: durable signer intents, a node consensus-safety journal, bounded-read helper code, a provider-neutral witness service contract, and a remote signer API. However, the integration is not yet an end-to-end production anti-rollback system. The witness service explicitly ships without a production backend, the two durable journal loaders still use unbounded reads, and the witness state is not shown as transactionally coupled to each private-key operation and local journal commit.

## Evidence matrix

| Area | Evidence in PR #183 head | What it establishes | Remaining gate |
|---|---|---|---|
| Signer write-ahead intent | `node/validator-signer-journal.js`, `signOne()`, lines 380-455 | Persists an intent before calling the local signing callback; retries a previously signed exact request. | Prove the same guarantee for the remote-witness reservation and all crash boundaries; test process-kill outcomes. |
| Signer journal loading | `node/validator-signer-journal.js`, `load()`, lines 235-270 | Rejects symlinks/path replacement and non-canonical JSON. | Uses `readFileSync(fd, "utf8")`; unbounded durable read remains. |
| Consensus safety loading | `node/consensus-safety.js`, `load()`, lines 35-125 | Refuses missing history for an existing chain, validates canonical journal structure, and checks rollback/lock consistency against the supplied replay-verified chain. | Also uses `readFileSync(fd, "utf8")`; unbounded durable read remains. Confirm the caller always supplies independently replay-verified blocks and that signing cannot start before this completes. |
| Bounded-read helper | `node/bounded-file.js`, lines 1-21 | Reads from an already-open descriptor up to maxBytes+1 and detects concurrent in-place growth. | The two loaders above do not call it. No protocol-approved complete journal maximum is established by this helper alone. |
| Witness service contract | `node/signer-witness-service.js`, lines 1-245 | Requires a backend with read/transact methods, an authorization map, and an independent enrollment-approval callback; advances generation through backend transactions. | The module explicitly supplies no production backend. Backend linearizability, durable serialization, authenticated freshness, rollback-resistant backups, multi-host fencing, and operator trust-root separation remain deployment requirements. |
| Witness receipt | `node/signer-witness-service.js`, `receipt()` and `validRecord()` | Creates a deterministic receipt identifier and validates record/receipt continuity. | A deterministic hash is not a digital witness signature. The production transport/trust model must authenticate witness responses and prove freshness against rollback of the witness's own storage. |
| Witness client | `node/signer-anti-rollback-witness.js` | Provides a provider-neutral HTTPS client and validates expected generation/digest transitions. | Confirm certificate trust/pinning, freshness, identity lifecycle, and recovery behavior against the deployed independent backend; a successful HTTPS connection alone does not prove backend state cannot be rolled back. |
| Remote signer service | `node/remote-validator-signer-service.js`, lines 1-220 | Authenticates caller fingerprints, bounds pending requests, validates requests, and delegates signing to the journal. | No demonstrated atomic transaction spans witness reservation, durable local intent, private-key invocation, and final signature persistence. |
| Startup reconciliation | PR #183 adds reconciliation/history APIs and design documents. | Establishes intended interfaces and operator-facing design. | Require an enforced startup gate that compares replay-verified chain, node safety journal, signer history, and authenticated witness generation before any signing endpoint or consensus signing path is enabled. |

## Non-negotiable acceptance gates

1. **Bounded durable reads:** approve complete protocol maxima first; then wire `readBoundedFileDescriptor` into both loaders. Test exact limit, limit+1, concurrent growth, malformed encoding, and fail-closed startup. Do not guess a cap from an HTTP body limit.
2. **Witness production trust:** select and independently review a backend that provides linearizable durable transactions, signed/authenticated freshness, monotonic generation, idempotency, multi-host fencing, and rollback-resistant recovery.
3. **Signing transaction ordering:** define and implement one crash-safe state machine for local intent, witness CAS, authenticated receipt persistence, key operation, and signature commit. A lost response must be treated as ambiguous, never as proof that the operation did not occur.
4. **Startup gate:** no signer or consensus vote/proposal path may become available until all four state sources reconcile. Missing journal, stale witness, disagreement, or unprovable history must halt signing.
5. **First enrollment:** missing local state after enrollment must be classified as deletion/rollback, not silently recreated as a new empty journal.
6. **Fault injection:** kill the process at every persistence boundary; simulate witness timeouts/lost responses, duplicate and conflicting requests, disk full/fsync failures, stale snapshot restore, two concurrent hosts, and backend rollback.
7. **Independent review and operations:** document HSM/PKCS#11 custody, trust-root ownership, certificate lifecycle, backup/restore drills, multi-operator recovery, and independent security review.

## Scope boundary

This matrix does not recommend merging PR #183. It does not authorize runtime PQC activation, validator enrollment, key rotation, changes to Genesis or consensus rules, changes to token economics, Testnet/Mainnet launch, or real funds. A passing CI run validates the tested code at a commit; it does not prove the operational trust assumptions above.


## 12. Protocol maxima: source-level evidence (main and PR #183)

A fresh source check against `main` `5d030883c47c328e4a4a976ce28a268ec8da9a7f` and PR #183 head `bdf40fe832bb5e423d7380f5866ac231be2d3316` confirms that a complete journal byte maximum cannot currently be derived from the existing configuration:

- `chain/core.js`, `validateGenesis()` (around line 205) requires `validators` to be a non-empty array, but does not enforce a maximum validator count. The validator array is later used to build the stake map. Therefore the number of validator identities and the possible signatures in a polka are not protocol-bounded by Genesis validation.
- `chain/core.js`, `createGenesisConfig()` (around lines 158-177) includes `blockLimits` only when supplied. `validateGenesis()` validates it only when present. Omission is accepted.
- `chain/blocklimits.js` validates `maxBytes` and `maxTxs` as positive safe integers, but does not impose a protocol-wide ceiling on either value. These settings constrain blocks only when configured; they do not define validator cardinality, signer-record retention, or all nested consensus-proof encodings.
- PR #183's V2 node journal retains the complete locked block and polka. Its signer journal retains durable signing history across heights. Those retained structures therefore cannot be assigned a justified universal byte cap from the optional block limits alone.

**Conclusion:** the bounded-read helper is useful, but selecting a fixed cap now would be an invented consensus/availability policy. A complete maximum requires an explicit validator-cardinality rule and enforceable upper bounds for block, transaction, evidence, polka/certificate, signer-record, and retention encodings. Those are protocol-owner decisions and must be reviewed before implementation. Until then, retain complete history, monitor disk use, and fail closed on storage exhaustion; do not truncate or prune.

This is source evidence, not a proposal to add a validator cap or change Genesis. No consensus or configuration values are changed by this document.


## 13. Exact overlap with merged PQC tooling and CI

A fresh comparison of the two commits on `main` since PR #183's merge base identifies one direct test overlap and one workflow overlap:

- `tests/consensus-safety.test.js`: `main` adds the regression test “a failed durable vote-intent write stops the validator before signing or gossip”. The PR #183 branch lacked that test even though its `Consensus.vote()` implementation already catches durable journal errors, marks `storageFault`, stops the node, and throws `STORAGE_FAULT`. The test was ported to PR #183 in commit `efc486ec3b8b5605f2d18b355213197248831d85`. No consensus runtime code was changed by that port.
- `.github/workflows/test.yml`: `main` adds a `hybrid-crypto` job using Node 24.8 and Java 21 to test actual Ed25519 + ML-DSA-65 signatures and cross-verify through Bouncy Castle. PR #183's workflow does not contain this job.
- The job's required files are absent from the PR #183 head at the checked SHA: `tests/hybrid-signature-verifier.test.js`, `scripts/hybrid-ml-dsa-bc-interop.mjs`, `node/hybrid-signature-verifier.js`, and `tools/hybrid-interop/pom.xml` all return not-found on that branch.

**Reconciliation implication:** copying only the workflow job into PR #183 would create a failing workflow because its required test, implementation, interop script, and Java oracle are missing. The safe reconciliation unit is the complete PR #127/#128 tooling set plus its CI and dependency changes, followed by review of the one overlapping consensus test file. The current PR #183 test port addresses that test-only delta, but not the missing PQC files or commit ancestry. Do not merge or cherry-pick the workflow fragment alone.

This remains isolated verifier/tooling work. It does not mean ML-DSA-65 is enabled in consensus or that validator key authorization/rotation has been implemented.


---

# Current implementation status — 2026-12-18

**This section supersedes any older statement above that says PostgreSQL witness adapters or four-authority code do not exist.** The earlier sections are historical evidence from PR #183 and must not be treated as a current inventory.

## What is now present on `main`

- Signer-side PostgreSQL ledger adapter: `node/witness-postgres-signing-ledger.js`.
- Authority-local PostgreSQL state machine: `node/witness-authority-postgres-local-store.js`.
- PostgreSQL authority identity/issuer and monotonic sequence components: `node/witness-authority-postgres-issuer.js`, `node/witness-authority-postgres-sequence.js`.
- Schema migrations `migrations/postgresql/001` through `006`, including per-operation state, authority-local journal state, immutable authority identity, and a hash-linked audit chain.
- Four-authority quorum orchestration: `node/witness-independent-quorum-coordinator.js`.
- Focused tests include `tests/witness-postgres-integration.test.js`, `tests/witness-four-authority-postgres.integration.test.js`, `tests/witness-independent-quorum-coordinator.test.js`, and the Witness v2 authorization/key-invocation suites.

These are substantive implementations, not merely interface sketches. However, PostgreSQL adapters are not automatically production deployments: each authority still needs its own independently operated primary database, protected signing key, pinned identity, backup/restore controls, network isolation, and operational monitoring.

## Current production integration boundary

- `node/signer-cli.js` still explicitly blocks startup unless the legacy compatibility flag is supplied, and then permits that legacy path only under `NODE_ENV=test`. This is a fail-closed production boundary, not evidence that Witness v2 is active.
- `node/remote-validator-signer-service.js` still delegates signing to the configured journal's `sign()` method. The current CLI wiring does not compose the Witness v2 pipeline into this service.
- PR #346 adds `node/witness-v2-signing-pipeline.js` and focused tests, but it is a library-level composition only. It is not wired to `signer-cli.js`, `RemoteValidatorSignerService`, or `ValidatorSignerJournal.signOne()`.
- The PR #346 pipeline requires callers to supply a durable operation-checkpoint reader and compatible intent/key gates. The PR does not itself provide or prove a shared rollback-resistant checkpoint backend, startup reconciliation across all state sources, or crash-safe recovery for every pre-INTENT and key-provider outcome.
- Four authority clients in code and a 3-of-4 certificate verifier do not prove that four authorities are independently owned, hosted, administered, or resistant to common-mode compromise.

## Integration-test and CI qualification

The PostgreSQL integration test imports `pg` dynamically and skips when `WITNESS_POSTGRES_URL` is absent. The ordinary test workflow installs the lockfile dependencies and does not configure a PostgreSQL service or that environment variable. Therefore a green ordinary Test suite run must not be reported as proof that the PostgreSQL migrations and adapters ran against a live database. Run the dedicated integration suite against a fresh disposable PostgreSQL 15+ primary before claiming database-level verification.

## Remaining P0 gates

1. Define and implement one durable checkpoint contract shared by intent authorization, key invocation, result authorization, and the signer process. It must support compare-and-set transitions, operation-ID idempotency, fencing, and unambiguous recovery after lost acknowledgements.
2. Wire the composed pipeline into the actual remote signer request path while preserving the current fail-closed production boundary. Do not enable signing until startup reconciliation proves local journal, signer ledger, all authority states, and the trust anchor agree.
3. Add process-kill and fault-injection coverage at every durable transition, including commit-ack loss, provider outcome unknown, duplicate requests, restart, restore, concurrent signer instances, and authority partition.
4. Execute migrations and four-authority tests against disposable PostgreSQL primaries in CI; retain the logs and database version as evidence.
5. Demonstrate four separately administered authority deployments, independently controlled keys/trust roots, backup/restore drills, and rollback-resistant freshness.
6. Obtain independent cryptographic and operational security review before any real-funds or Mainnet use.

**No production signing activation, Genesis change, consensus change, PQC activation, or token-economics change is authorized by this status update.**
