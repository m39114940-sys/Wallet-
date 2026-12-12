# PR #185 independent production-gate review

**Status:** review artifact only. No production code, signing behavior, consensus rules, Genesis, economics, EVM activation, PQC activation, or network launch settings are changed.

## Executive decision

PR #185 must remain Draft. Its changes contain useful local signer-journal, remote API, witness-contract, and consensus-recovery work, but the branch does not establish a complete production anti-rollback signing boundary. Passing CI is necessary, not sufficient.

This review was performed against PR #185 head `88f0a22aca97561102a9f757470d34602dd6100c` and the current main head `c6d25f2f6fb43943c388648a3e08f4f374fb3530`. The branch is 184 commits ahead and 2 commits behind main; it is diverged, not a safe fast-forward integration candidate.

## Concrete source findings

### 1. Signer journal loading is unbounded

In `node/validator-signer-journal.js`, `load()` opens and identity-checks the journal descriptor, then reads it using `readFileSync(fd, "utf8")`. The 10,000-record ceiling is applied in `historySnapshot()`, after the journal has already been loaded into memory. It therefore does not bound startup memory or parsing cost.

**Gate:** define a protocol-derived complete-history/retention bound first; then use descriptor-based bounded reads in the actual loader. Do not copy an HTTP page limit into a disk-file limit. Include exact-limit, limit+1, concurrent-growth, malformed-encoding, and fail-closed startup tests.

### 2. Missing signer journal is indistinguishable from first initialization

The signer journal `load()` returns a fresh empty journal when the file is absent. That is acceptable only during a separately authorized first-enrollment ceremony. The journal itself does not prove that the validator has never been enrolled, nor does it consult an independent witness before treating absence as empty state.

**Gate:** production startup must obtain authenticated enrollment state from an independently administered authority. If the authority says enrolled and local history is absent, signing must halt as deletion/rollback. Empty state may be created only with explicit authenticated enrollment authorization, idempotent request identity, and durable external anchoring. No automatic reset or re-enrollment.

### 3. Witness backend is an interface, not a deployed trust anchor

The witness service accepts a provider backend with `read` and `transact`. Its in-memory/reference behavior does not prove durable serializable transactions, linearizability across hosts, rollback-resistant backup/restore, authenticated freshness, or independent administration. Deterministic receipt identifiers are not a substitute for a witness signature and a verifiable trust chain.

**Gate:** select and deploy a separately administered backend; document its consistency model, key custody, trust roots, backup/restore and quorum/failover assumptions. Sign every receipt over canonical versioned fields and verify freshness and policy generation at the signer.

### 4. No atomic transaction spans witness, journal, and private-key use

The current components do not demonstrate one recoverable transaction covering local intent persistence, witness reservation, authenticated receipt persistence, private-key operation, and final signature commit. A timeout can mean the remote operation completed even if the response was lost.

**Gate:** implement explicit durable states for reserved, signing, committed, and unknown outcome. A retry after ambiguity may query/recover only the exact same request ID and canonical message. Fault-inject process death and lost responses at every persistence/network boundary.

### 5. Ownership fencing is not enforced at the key boundary

The validator-scoped ownership model is currently a reference test with an in-memory serialized backend. It does not revoke a previous process that still possesses an exportable private key. A local epoch, lease, or witness API check cannot prevent offline signing by a former key holder.

**Gate:** ownership key must be `(chainId, validatorPublicKey)`; monotonic generation must be enforced by an independently trusted signing boundary. Old-owner requests must be rejected at HSM/PKCS#11 or equivalent non-exportable-key gateway. Partition and stale evidence fail closed.

### 6. Startup reconciliation is still test-only

The merged startup reconciliation reference model is not wired into node startup or the signing path. It correctly documents the intended comparisons, but does not establish that the production process is quarantined until replay-verified chain, node safety journal, complete signer history, and fresh witness evidence agree.

**Gate:** integrate a production gate only after the durable witness, enrollment, fencing, and key-custody contracts exist. Persist and revalidate a signed reconciliation receipt at the actual signing boundary.

### 7. Consensus-safety journal also has unbounded startup reads

The PR #185 changes to `node/consensus-safety.js` retain descriptor and inode checks but still read the complete journal with `readFileSync(fd, "utf8")`. This is not repaired by adding a separate bounded-read helper unless both real loaders call it and the cap is justified by protocol bounds.

**Gate:** same protocol-derived bounds and fault tests as the signer journal. Preserve complete anti-equivocation history; never truncate or prune on storage pressure.

## Safe integration sequence

1. **Freeze and inventory:** keep PR #185 Draft; split it into small independently reviewable slices from current main. Do not merge the 184-commit branch wholesale.
2. **Storage contract:** specify maximum validator cardinality, encoded proof sizes, journal retention/checkpoint format, migration and rollback semantics. Only then implement bounded durable reads in both real loaders.
3. **Enrollment contract:** define first enrollment, missing-file behavior, revocation, key rotation, restore and recovery with dual control and external anchoring.
4. **Witness deployment:** select and independently review a durable linearizable backend with authenticated receipts, idempotency, validator-scoped ownership and multi-host fencing.
5. **Signer transaction:** implement and fault-test the end-to-end state machine including ambiguous outcomes.
6. **Key custody:** enforce fencing where the private key is used; test old-host pause, partition, replay, clone and restore attacks.
7. **Startup gate:** wire reconciliation into node startup and every signing entry point; keep signing quarantined until evidence is complete.
8. **Independent review:** require external security review and operational backup/restore drills before production validator use.

## Merge and launch policy

- No direct writes to `main`; use focused PRs with exact-head CI.
- Do not lift Draft status or merge PR #185 based solely on green CI.
- Do not activate PQC in consensus, alter Genesis/validator roster/quorum/economics/EVM activation, launch Mainnet, or handle real funds as part of this work.
- Reference tests and design documents must never be described as production protection.


## Revision addendum — 2026-12-11 (current PR #185 evidence)

This addendum supersedes only the historical status statements below that conflict with the newer source. The original review remains a record of its earlier baseline and must not be read as a current file-by-file audit.

### Implemented since the historical review

1. **CometBFT integration prototype exists.** `witness/cometbft_four_node_integration_test.go` runs four local CometBFT P2P nodes with separate application WALs and disposable validator identities. It tests state convergence, continued commits with three of four equal-power validators, and halted height advancement with two of four. It remains a same-host, same-test-process exercise, not four independent operators, multi-host deployment, or a complete partition/Byzantine campaign.
2. **Experimental ABCI application exists.** `witness/abci_experimental.go` implements an opt-in application backed by the local block WAL. The production runtime still selects `DisabledABCIApplication`; the experimental application is not production-enabled and must not protect real keys or funds.
3. **Single-height commit proof exists.** `witness/commit_proof.go` verifies a header and commit against an explicitly supplied, out-of-band static validator set, including the CometBFT quorum check. It intentionally rejects validator-set transitions and does not bootstrap the trusted set.
4. **Versioned proof envelope exists.** `witness/commit_proof_envelope.go` bounds the payload, enforces canonical JSON and verifies against the caller-supplied validator set. It does not make the trusted set self-authenticating.
5. **Node LightBlock verifier exists.** `node/cometbft-light-client.js` wraps the pinned upstream CometBFT/tendermint-rs WASM verifier. Its tests cover a published upstream vector, a Go-generated four-node fixture, tampered signatures, wrong chain IDs, trusting-period failure, and invalid policy/time inputs. It requires an explicit trusted LightBlock and caller-supplied policy.
6. **Signer startup reconciliation orchestration exists.** `node/signer-cli.js` requires a reconciliation module and opens the HTTPS listener only after the gate returns a reconciled receipt with `signingAllowed: true`. The gate checks complete signer history, chain/node snapshots, proof bindings, verification result, and source re-reads.

### Still not implemented or not production-proven

- No production reconciliation adapter currently supplies independently replay-verified chain/node snapshots and verifies fresh Witness quorum signatures against a separately pinned, versioned validator-set trust root.
- The Node LightBlock verifier and Go commit-proof envelope are not wired into the signer reconciliation provider.
- The Witness validator set has no production bootstrap, authenticated membership transition chain, or operational key-rotation/revocation process.
- The four-node test is not a multi-host independent-operator deployment and does not establish behavior under Byzantine faults, long partitions, restore/clone attacks, or independent administrative compromise.
- The experimental ABCI app is not the production runtime selection; the Witness local WAL remains a single-process prototype with filesystem race and storage-retention limitations.
- No deployed durable linearizable multi-host Witness backend, external anti-rollback checkpoint, HSM/non-exportable signing boundary, or complete atomic recovery protocol has been demonstrated.
- The signer CLI dynamically imports the operator-supplied reconciliation module after a path-based `lstat`; no content digest/signature pin or immutable deployment trust root is enforced. A local path-replacement risk remains.
- Independent security review and operational restore/failover drills remain release gates.

### Current evidence boundary

The six pull-request workflows were observed successful on source head `d35616f70f2e79d12e16910d959f0afa7f0aef0e`, including the Witness Go tests/vet/race checks and Light Client WASM/vector workflow. The current PR head is documentation-only commit `fb79751befbd685fd9e1a9df03df52c9a596508e`; no new PR workflow runs were returned for that documentation-only commit. Do not describe those parent-head results as a fresh CI run on the documentation commit.

**Decision remains unchanged:** PR #185 stays Draft and unmerged. Green CI and the new local prototypes do not satisfy production signer or Mainnet release gates.
