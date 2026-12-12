# PR #185 — proof-consumer and release-gate audit (2026-12-12)

**Reviewed PR head:** `15246e76fd892dccd6ddea4f50cf4a5c5ded8656`  
**Branch:** `work/reconcile-pqc-remote-signer-2026-12-10`  
**Decision:** keep Draft; no production signing, Mainnet, Genesis, or consensus activation.

## Scope inspected

- `node/cometbft-light-client.js`
- `node/test/cometbft-light-client.test.js`
- `node/test/cometbft-light-client-generated.test.js`
- `node/signer-startup-reconciliation.js`
- `node/signer-cli.js`
- `witness/commit_proof.go`
- `witness/commit_proof_envelope.go`
- `witness/block_store.go`
- `witness/durable_store.go`
- `witness/abci_experimental.go`
- `witness/abci_disabled.go`
- PR #194 reference-only reconciliation gate changes.

## Verified progress

1. The Node CometBFT light-client wrapper calls the upstream WASM verifier with explicit trusted and untrusted LightBlocks, explicit trust threshold/trusting period/clock drift, and explicit current time. Missing WASM and unexpected verifier response shapes fail closed.
2. Tests include an upstream CometBFT 0.40.1 vector, a Go-generated four-node LightBlock fixture, signature tampering, wrong chain ID, trusting-period expiry, and invalid policy/time inputs.
3. The Go static commit-proof helper validates the header and commit, checks chain ID/height/block hash, requires the validator hash and next-validator hash to match an out-of-band static validator set, and checks CometBFT voting-power quorum.
4. The proof envelope is size-bounded, canonical JSON, versioned, and verified against the caller's supplied validator set.
5. The signer startup orchestrator binds its challenge to source/signer digests, requires a separately pinned validator-set hash, verifies that pin again at the end, and re-reads source state before allowing startup.
6. Local WAL implementations replay checksummed records, fsync complete batches before publishing in-memory state, and fail closed on complete-frame corruption or storage exhaustion.

## Remaining release blockers

### A. The actual signer provider does not yet prove the proof-consumer chain

The startup orchestrator calls the injected `provider.verifyWitnessProof(proof, expected)`. The Node light-client wrapper is a separate primitive. The current `tests/signer-startup-reconciliation.test.js` fixture implements the verifier as a stub that checks only a few binding fields; the accepted fixture includes a placeholder test certificate. Therefore:

- the light-client wrapper's own cryptographic vector tests are useful evidence for that wrapper;
- the startup orchestration tests are useful evidence for the gate's control flow;
- neither proves that the exact provider loaded by the signer uses the real WASM verifier, a persisted trusted LightBlock, an independently provisioned root, a freshness policy, and a verified validator-set transition path.

**Acceptance:** add an integration test through the exact provider module loaded by `signer-cli.js`. It must use actual signed LightBlocks and the actual WASM verifier, bootstrap from an independently provisioned trusted LightBlock, persist and revalidate trust state, and reject wrong chain/genesis, altered header/commit/app hash, insufficient overlap, expired trust, future timestamps, skipped transitions, stale height, and rollback.

### B. Static validator set is deliberately not a committee rotation protocol

`VerifyCommitProof` rejects a changed `NextValidatorsHash`. Keep this restriction. Do not relax it to make rotation pass. A production committee needs a versioned, authenticated transition chain from the previous trusted set, with monotonic epochs and activation heights, verified by the light client.

### C. WAL durability is local only

`DurableStore` and `BlockStore` explicitly provide single-process local WAL semantics. They are not a replicated linearizable backend or an external anti-rollback anchor. A 256 MiB limit fails closed; checkpoint, safe compaction, authenticated snapshots, and restore freshness are not implemented. Do not prune operation history or describe local WAL as protection against restoring an old disk image.

### D. Old-owner key use is outside local journal fencing

A former host that retains an exportable private key may sign offline even if a new owner epoch is committed elsewhere. Production handoff requires non-exportable key custody or a cryptographically enforced remote signing authorization boundary. Test the old host after handoff, during partition, after backup restore, and with a cloned disk.

### E. TLS trust lifecycle remains incomplete

Static SPKI pins and mutual TLS do not by themselves provide signed pin-set epochs, rollback-resistant rotation, revocation, or a compromised-key recovery ceremony. Keep the trust configuration immutable until a separately reviewed rotation protocol exists.

### F. ABCI remains a prototype

The safe disabled application rejects state-changing transactions. The experimental application remains opt-in, with Query and snapshot restore unavailable. Do not connect it to real validator keys or production funds.

### G. Deployment independence is unproven

The four-node integration test uses disposable identities and local processes. It is not evidence of four independent operators, hosts, administrative domains, or recovery domains. Production acceptance requires a multi-host test with separately controlled credentials and deliberate network partitions.

### H. PR scope and CI

PR #185 mixes consensus/core, EVM, treasury, UI, onboarding, remote signer, and Witness changes. Split unrelated feature/economic/UI work from security-critical signer/Witness changes before review or merge.

At the time of this audit, exact-head workflow run `48994332752` had Witness codec, OSV, CodeQL, Semgrep, and Witness light-client jobs successful. The complete Test suite job was still running at step `Run complete test suite`; benchmark was skipped. This is not a completed green full-suite result. Recheck the exact head after the run completes.

## Required order of work

1. Complete exact-head CI and fix any failures.
2. Implement and test the real provider-to-WASM proof path and persistent trust-store continuity.
3. Define and test authenticated validator-set transitions.
4. Implement external durable anti-rollback and multi-host fencing; retain fail-closed local WAL limits.
5. Prove old-owner key rejection at the private-key boundary.
6. Complete TLS pin rotation/revocation and recovery tests.
7. Run multi-host, multi-operator fault and restore drills.
8. Split the PR into focused reviewable slices and obtain independent security review.

## Explicit no-go

Do not merge this branch wholesale, enable the experimental ABCI app, enable production signing, alter Genesis/consensus/Mainnet settings, or handle real funds based on these prototypes or their unit tests.

## Addendum — verifier input hardening and two remaining trust gaps (2026-12-12)

### Implemented interface correction

The signer startup orchestrator now passes the exact out-of-band trust-pin object into the verifier as the third argument:

`verifyWitnessProof(proof, expected, trustedWitnessSet)`

The orchestration fixture checks the trust-pin source, chain ID, and validator-set hash, and a regression test asserts that the exact pin metadata reaches the verifier. The provider contract was updated accordingly.

This corrects an API data-flow omission. It does not prove that the provider uses the real CometBFT WASM verifier or that its returned result is cryptographically trustworthy.

### Additional findings from source inspection

1. **Provider module integrity is not content-pinned.** `assertTrustedModulePath()` rejects symlinks and group/world-writable path components, and checks the opened file identity. Its own source comment explicitly excludes a malicious process running under the signer UID, root, or a compromised deployment pipeline. Because `signer-cli.js` dynamically imports the configured provider and reconciliation modules, production deployment still needs a root-controlled, immutable deployment manifest binding module digests/signatures to an approved release. A path check alone is not module authenticity.
2. **Witness signerGeneration is not independently anchored by the orchestrator.** The startup proof schema accepts any non-negative `signerGeneration` and returns it in the receipt. The local history snapshot exposes a record count and digest but no monotonic generation/freshness proof; `readCompleteSignerHistory()` sets its generation to null. Therefore the field is currently proof data, not an independently compared monotonic high-water mark. A production Witness backend must return an authenticated generation bound to the validator identity, and the signer must compare it with a separately persisted anti-rollback anchor before startup authorization.

### Current validation state

The three code/document commits are:
- `4d36735525f9ce83f60a06303521d3031443dc53` — pass pinned trust metadata into verifier.
- `0a6ae0ae3092e442c96dec2f68459acd390bb824` — regression coverage for trust-pin propagation.
- `6dccbde90ecefbc8555e3357b1ea340b240aafcf` — provider contract update.

No GitHub Actions workflow run or commit status was returned for the current exact head `6dccbde90ecefbc8555e3357b1ea340b240aafcf`. The changes have not been executed in CI in this session. PR #185 remains Draft and unmerged.


## Addendum — external anti-rollback state is now a mandatory startup gate (2026-12-12)

### Implemented orchestration change

The startup reconciliation provider contract now requires
`readSignerAntiRollbackWitness({ chainId, validator, signerDigest })`.
The gate checks that the independent witness state:
- is enrolled and bound to the exact chain and validator;
- has a valid signer-instance identifier;
- has `lastCommittedSequence === generation + 1`;
- matches the startup proof's `signerGeneration`;
- matches the complete local signer-history digest;
- remains unchanged when read again immediately before startup authorization.

The verifier receives both independent trust inputs: the pinned Witness validator set and the anti-rollback witness state. Missing, revoked, stale, mismatched, or concurrently changed state fails closed.

### Changed files

- `node/signer-startup-reconciliation.js`
- `tests/signer-startup-reconciliation.test.js`
- `docs/security/signer-startup-reconciliation-provider-v1.md`
- `docs/security/signer-anti-rollback-witness-contract.md`

Regression tests added for missing/revoked witness state, generation/digest mismatch, and state changes during reconciliation.

### Critical limitation

This is a mandatory fail-closed startup adapter contract and orchestration logic, **not a deployed independent witness service**. The repository still lacks:
- an independent Witness server with linearizable durable compare-and-set;
- integration of every local journal intent/signature write with remote witness advance;
- authenticated signer-instance provisioning and ownership fencing;
- integration/fault tests against an independently operated backend.

Therefore this change does not yet prove rollback prevention across actual signing operations. A provider that fabricates witness state remains inside the trusted deployment boundary. Keep production signing disabled.

### Current validation

The latest source and test files were re-fetched from the PR branch and confirmed to contain the required method, two independent state reads, and all three new regression-test cases. No test execution result is available from this GitHub session for the new head; treat tests as added but unverified until CI completes.


## Addendum — Witness service boundary hardening (2026-12-12)

### Implemented
- Persisted Witness backend records now reject unknown top-level fields, not only malformed known fields.
- Witness read/enroll/advance request objects now enforce exact key sets; unknown extension fields fail closed.
- The HTTPS client now preserves typed service errors only when the HTTP status matches the documented code mapping (404 unenrolled, 403 unauthorized, 409 ownership/CAS/revocation conflicts, 400 invalid request). Mismatched status/code pairs are rejected.
- Corrected the initial enrollment API example: generation 0 has audit sequence 1; invariant is `lastCommittedSequence === generation + 1`.

### Regression coverage
Added tests for unknown persisted fields, unknown request fields on all three operations, and HTTP status/code pairing including owner mismatch.

### Remaining boundary
These changes harden the provider-neutral service and client. The service still requires an injected backend that proves durable linearizable transactions; the repository does not provide an independently administered production backend or an operational deployment. The current in-memory backend is test-only. No signer journal write/advance lifecycle integration has been established, and no CI execution result is available for these latest commits.


## Addendum — signer CLI integration fixture compatibility (2026-12-12)

A follow-up source audit found that the end-to-end signer CLI test provider still implemented the pre-hardening startup contract. It omitted both `readTrustedWitnessValidatorSet()` and `readSignerAntiRollbackWitness()`, so the newly mandatory startup gate would reject the fixture before the signer could become ready.

Updated `tests/signer-cli-integration.test.js` to provide explicit test-only pinned validator-set metadata, an enrolled anti-rollback state bound to the current journal digest, and a verifier fixture that checks both anchors. The fixture remains explicitly non-production and does not prove real quorum cryptography or a remote durable backend.

This is a test compatibility correction; no production witness provider or journal-write integration was added.
