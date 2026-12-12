# Witness v3 security review — 2026-12-11

**Review type:** targeted source review of the Witness v3 startup-reconciliation path on `work/witness-state-proof-2026-12-11`.
**Disposition:** experimental implementation passes the currently observed CI checks, but is **not production-ready**. This review does not authorize merge, Testnet/Mainnet activation, Genesis changes, or real signing keys.

## Verified strengths

1. The v3 reconciliation digest uses a domain-separated SHA-256 commitment and binds chain identity, validator key, signer instance, Genesis hash, chain replay snapshot, node-safety snapshot, committed marker, signer journal state, and a fresh challenge. Go and Node share a golden vector and field mutation coverage.
2. Command tag 7 rejects zero challenge and zero reconciliation digest. The state machine checks active ownership, expected epoch, journal generation/digest, state version, operation ID, and deterministic authorization before applying the transition.
3. Subsequent state transitions clear the v3 reconciliation digest. Transitions that change signer state also clear the challenge. A new reconciliation is required before a later startup can pass.
4. The startup gate validates record inclusion, Merkle path, complete AppHash, and the AppHash/header height relationship locally. It then re-reads chain/node source tokens and the complete signer journal before allowing startup.
5. The provider contract now requires `commitReconciliation(expected)` before proof retrieval; a failed commit fails closed. An acknowledgement is explicitly not treated as proof.
6. The latest inspected CI runs for commit `1e99137b74d6e859a037b43af4410c30fd0f6f11` completed successfully for Test suite, Witness codec, Witness light client, CodeQL, Semgrep, and OSV. The benchmark job was skipped by workflow configuration.

## Release-blocking findings

### R1 — Light-client verification is delegated to a boolean-capable adapter callback

In `node/signer-startup-reconciliation.js`, the gate locally verifies the record proof and header binding, but final CometBFT verification is delegated to `provider.verifyWitnessProof(proof, expected)`. Any provider implementation that returns `true` without calling the actual light-client verifier can satisfy this gate. The provider documentation says this callback must verify against an independently pinned trust anchor, but the gate does not enforce that behavior.

**Available building block:** `node/signer-witness-record-proof.js` already exports `verifyWitnessCommitProof({ recordProof, trustedLightBlock, untrustedLightBlock, options, now, expected })`. It performs the CometBFT light-client update check first, then record inclusion verification, then H/H+1 AppHash binding. `node/cometbft-light-client.js` supplies the pinned WASM verifier. The startup gate currently duplicates the record/header checks and still delegates the actual CometBFT verification to the provider callback.

**Required fix before production:** replace `provider.verifyWitnessProof` with a typed trust-context contract passed separately to the gate. The CLI must load the trusted LightBlock and policy (`trust_threshold`, `trusting_period`, `clock_drift`) from a bounded, non-symlink, owner-controlled local file; the proof provider must never supply or override those values. The gate must call `verifyWitnessCommitProof()` directly, using a current timezone-explicit RFC3339 timestamp generated locally. Reject a trust anchor whose chain ID does not match the configured chain. Add negative integration tests proving a provider that returns `true` cannot bypass a tampered LightBlock, wrong chain, expired trust, or missing WASM verifier. Until this is implemented, R1 remains critical and the signer must not be treated as production-safe.

### R2 — No production provider adapter exists

There is no shipped adapter that extracts complete authenticated chain replay and node-safety snapshots, submits authorized tag-7 commands, waits for consensus commit, reads committed proofs, and supplies a locally pinned light-client trust context. Test providers are fixtures only.

**Required fix:** implement and independently review a production adapter against actual durable data sources and a replicated Witness deployment. Do not point the test fixtures at real keys or production networks.

### R3 — Witness application remains an experimental local prototype

The current ABCI/WAL/block-store implementation is not evidence of a production replicated Byzantine-fault-tolerant Witness network. Production needs independently operated validators, authenticated validator-set bootstrap and rotation, durable replicated storage, anti-rollback handling, monitoring, backup/restore, and partition/recovery exercises.

### R4 — Mixed-version consensus is not supported for v3

Old binaries do not understand command tag 7 or schema-v3 canonical record bytes. The compatibility guarantee is read compatibility for v1/v2 in the new implementation, not safe mixed-version consensus. Any future v3 deployment must be an isolated Witness deployment with every validator upgraded under a separately reviewed coordinated activation plan. Do not activate v3 on existing Testnet or Mainnet.

### R5 — Additional adversarial and operational evidence is missing

- Add an end-to-end integration proof fixture that combines a real committed Witness record inclusion proof with the matching CometBFT LightBlock AppHash. The current four-node Go integration test generates a real LightBlock pair and tests quorum behavior, but its Node test currently validates only the CometBFT update; it does not drive `reconcileSignerStartup()` or prove that the record-proof AppHash is the one authenticated by that LightBlock. The current synthetic Node startup proof uses an incomplete header-only LightBlock and a mock provider boolean. The workflow correctly generates and consumes the LightBlock fixture in one job, and the push branch filter now targets the active work branch.
- Exercise crashes between command submission, consensus commit, proof retrieval, and startup receipt creation.
- Exercise trust-period expiry, validator-set rotation, clock drift boundaries, stale/forked light blocks, and anti-rollback state.
- Exercise network partitions, Byzantine/malicious provider responses, duplicate operations, and restart recovery across multiple independent Witness nodes.
- Obtain independent cryptographic and operational security review.

## CI interpretation

The Witness light-client workflow run `48880219477` completed successfully, including four-node LightBlock generation, pinned WASM build, upstream vector verification, Go-generated LightBlock verification, and artifact upload. The PR checks on documentation head `c21a4172059a4ebebe7fecb58b1d3cf514cceb57` also completed successfully for Test suite, Witness codec, Witness light client, CodeQL, Semgrep, and OSV. The benchmark remains skipped. These results validate the light-client build and its isolated test vectors; they do not validate the startup gate's trust-anchor provisioning, provider-independent verification, full Witness record-to-header integration, production adapter correctness, distributed production operation, HSM isolation, or the remaining operational controls.

## Recommended next implementation sequence

1. Remove the boolean light-client trust callback and perform CometBFT verification locally inside the startup gate using explicit locally pinned trust context.
2. Add real light-block adversarial tests and a committed multi-record Witness proof fixture.
3. Build the production adapter only after the actual replicated Witness topology and trust-anchor lifecycle are specified.
4. Run crash/recovery and multi-node partition/Byzantine tests.
5. Request independent security review; keep PR #193 Draft until all release blockers are closed.

**Safety boundary:** this review is documentation only. It changes no Genesis, consensus parameters, Testnet, Mainnet, token economics, or real-funds behavior.


## Follow-up inspection — 2026-12-11

The reusable APIs are `verifyCometBFTLightBlockUpdate({ untrusted, trusted, options, now })` in `node/cometbft-light-client.js` and the combined `verifyWitnessCommitProof(...)` in `node/signer-witness-record-proof.js`. The latter is the correct primitive for R1 because it verifies the CometBFT update and the record proof against the same header. Existing light-client tests cover the upstream vector, modified commit signatures, wrong chain IDs, expired trusting periods, and malformed policy/time inputs. The startup gate still does not invoke the combined API: it calls `provider.verifyWitnessProof`, so R1 remains open.

The four-node integration test `witness/cometbft_four_node_integration_test.go` writes a LightBlock fixture when `SNN_WITNESS_LIGHTBLOCK_FIXTURE` is set. The workflow `.github/workflows/witness-light-client.yml` sets this variable to `node/test/fixtures/generated-lightblock.json`, runs the Go integration test first, and then runs `node/test/cometbft-light-client-generated.test.js` against that generated file in the same job. The fixture is intentionally ephemeral and does not need to be checked in. The previous review statement that generation/consumption was not wired was incorrect.

The PR head `1e99137b74d6e859a037b43af4410c30fd0f6f11` has successful pull-request runs for Test suite, Witness codec, Witness light client, CodeQL, Semgrep, and OSV. The benchmark remains skipped. PR #193 remains open and Draft; `main` remains at base `f109f038446c23d1dd847f69efe24579f70a7025`.


## CI workflow correction — 2026-12-11

Corrected `.github/workflows/witness-light-client.yml` so its push trigger watches `work/witness-state-proof-2026-12-11` rather than the stale `work/reconcile-pqc-remote-signer-2026-12-10` branch. The pull-request trigger was already path-based. Run `48880219477` completed successfully. Go dependency resolution, real four-node LightBlock generation, pinned Rust/WASM setup, wasm-pack installation, WASM build, upstream and Go-generated fixture verification, and artifact upload all passed. The PR checks for head `c21a4172059a4ebebe7fecb58b1d3cf514cceb57` also passed Test suite, Witness codec, Witness light client, CodeQL, Semgrep, and OSV; benchmark remains skipped. This closes the workflow-trigger and light-client-pipeline verification task, not R1.


## Follow-up CI and gate-path audit — 2026-12-11

The PR-head checks triggered by commit `49f2db22c31e021d5f17f6cebe75abf8060b28d1` have now completed:
- Test suite: success.
- Hybrid crypto: success.
- Witness codec: success.
- Witness light client: success.
- CodeQL: success.
- Semgrep: success.
- OSV: success.
- Benchmark: skipped by workflow configuration.

The Witness light-client run `48883150153` completed all steps successfully, including the real four-node LightBlock fixture generation, pinned WASM build, upstream/generated vector verification, and artifact upload. This still tests the light-client fixture path, not the startup reconciliation gate.

Direct source tracing confirms the remaining R1 boundary:
- `node/signer-startup-reconciliation.js` calls `verifyWitnessRecordProof()` and `assertWitnessProofMatchesHeader()` locally, but then calls `provider.verifyWitnessProof(proof, expected)` and accepts only its boolean `true`.
- `node/signer-witness-record-proof.js` exports `verifyWitnessCommitProof()`, which performs the light-client update verification and then the record-proof and header/AppHash checks as one operation.
- The current Node startup fixture in `tests/signer-startup-reconciliation.test.js` constructs a synthetic record proof and a header-only light-block object, while its provider returns a boolean. It is not a cryptographic end-to-end fixture.
- The four-node Go integration test produces real CometBFT LightBlocks, but it does not currently create the committed Witness record proof and route that combined proof through `reconcileSignerStartup()`.

No implementation change was made to R1 in this follow-up because removing the callback without first supplying a real committed-record/LightBlock fixture and local trust-context lifecycle would leave tests relying on synthetic trust or make the gate's security contract incomplete. R1 remains critical and open.

The branch remains 493 commits ahead of and zero behind `main`; the base remains `f109f038446c23d1dd847f69efe24579f70a7025`. PR #193 remains open and Draft. No main, Genesis, Testnet/Mainnet, or real-funds changes were made.


## Integration-fixture design findings — 2026-12-11

A concrete route exists to produce the missing committed Witness record proof, but it has not yet been wired end-to-end:

1. The four-node integration test currently submits only CommandEnroll transactions through witnessEnrollCommand(). The state machine supports the required v3 sequence: enroll (tag 1), challenge (tag 6), then reconcile (tag 7). CommandReconcile commits both a non-zero startup challenge and a non-zero reconciliation digest into the schema-v3 record.
2. BlockStore.RecordProof(publicKey) exposes a proof from the latest committed application state. The proof includes the exact state height, record, Merkle path, roots, and AppHash.
3. CometBFT's commit at height H authenticates the prior application state, while the header at H+1 carries the AppHash for the state committed at H. The existing four-node test already queries both commit heights for this reason.
4. Therefore the Go fixture generator can execute the tag-1/tag-6/tag-7 sequence, wait for replicated commit, obtain RecordProof() at state height H, and serialize it alongside the trusted H and untrusted H+1 LightBlocks. This would provide the actual cryptographic material needed by the Node integration test.

Important remaining design constraint: the production startup gate generates its own random challenge and derives the reconciliation digest from live chain/node/signer snapshots. A static Go fixture cannot simply hard-code a record and claim it represents that runtime gate. The integration harness must coordinate challenge and expected snapshot values across the Go Witness transaction and Node gate without introducing a production override that lets an untrusted provider choose the challenge. A safe design is a dedicated test harness that drives a deterministic, isolated startup-gate scenario with a test-owned challenge source, while production retains randomBytes(32) internally and never accepts challenge/trust material from the provider. The harness must still execute the same production verification path and real WASM verifier.

No source implementation was changed in this pass. R1 remains critical until the real proof is generated, verified by verifyWitnessCommitProof() inside the gate, and negative bypass tests pass. The latest PR-head CI currently has CodeQL success; Witness codec and Witness light-client workflows were still running at the time of this note.


## Follow-up implementation — 2026-12-12

A new isolated follow-up branch was fast-forwarded into the existing Draft PR #193. The signer trust boundary now has these code changes:

1. Added `node/signer-witness-trust-anchor.js`. The CLI requires `--witness-trust-anchor`; loading rejects symlinks, files larger than 8 MiB, duplicate JSON keys, wrong chain IDs, non-owner files, group/other permission bits, and group/world-writable immediate parent directories.
2. Removed `provider.verifyWitnessProof()` from the startup provider contract and runtime gate. The adapter no longer has a boolean callback capable of authorizing the light-client step.
3. The gate now invokes `verifyWitnessCommitProof()` itself, using the locally loaded trusted LightBlock and policy plus a local timezone-explicit RFC3339 timestamp. The call occurs after source and signer-journal rechecks and before the startup receipt is returned.
4. Added trust-anchor permission/schema tests and changed the signer CLI integration fixture to prove that an adapter's synthetic boolean cannot open the signer when its LightBlock is incomplete.

**Disposition:** R1's provider-controlled boolean bypass is removed in code, but R1 is not declared fully closed yet. CI for the new head must pass, and a positive integration test must demonstrate a real Witness record proof bound to the same valid CometBFT LightBlock in the startup gate. The current CLI integration test is deliberately negative/fail-closed; it is not a production success-path test.

**Remaining blockers:** trust-anchor bootstrap/rotation ceremony; durable anti-rollback high-water state; production adapter for replay-verified chain/node snapshots and committed Witness commands; replicated independent Witness operators; crash/restart, partition, and Byzantine-provider tests; HSM/key isolation; and independent security review. No Mainnet, Testnet, Genesis, consensus, or real-funds configuration was changed.

## Trust-anchor validation hardening — 2026-12-12

The local trust-anchor loader now rejects incomplete pinned LightBlocks before startup proceeds. It requires the trusted header and commit to agree on height, a non-empty commit-signature list, non-empty current and next validator sets, and an explicit provider identity. It also validates the exact trust-policy key set and requires a well-formed positive trust threshold, positive trusting period, and non-negative clock drift. Unknown policy fields are rejected.

Regression tests cover incomplete LightBlocks, malformed thresholds, unknown policy fields, wrong chain identity, unsafe file/directory permissions, and symlinked trust-anchor files.

This is input hardening only. It does not establish that the trust anchor was bootstrapped authentically, that validator-set transitions are operationally managed, or that the four-node Witness network produces a committed schema-v3 record proof which is then accepted end-to-end by the signer startup gate. Those remain release blockers. CI for the updated head must pass before this change is considered verified.


## Trust-anchor ancestor-path hardening — 2026-12-12

The trust-anchor loader now resolves the configured path and checks each lexical ancestor with `lstat` before opening the file. Any ancestor that is a symlink or is not a directory is rejected with `SIGNER_TRUST_ANCHOR_DIRECTORY_UNSAFE`. A regression test exercises a valid trust-anchor file reached through a symlinked parent directory. This supplements the existing immediate-parent ownership/permission checks and final-file `O_NOFOLLOW`/inode checks.

**Residual filesystem risk:** this preflight walk is not an atomic, descriptor-relative traversal. A privileged or concurrent local actor able to mutate directories between the ancestor checks and `openSync` may still create a TOCTOU race on platforms where ancestor replacement is possible. Production deployment must keep the entire signer path in an operator-controlled, non-writable directory hierarchy and use OS isolation/permissions; a future native `openat`/`openat2`-style implementation with no-follow resolution should be evaluated before treating hostile-local-filesystem races as closed. Do not claim this change eliminates TOCTOU.

**Verification status:** commits `e97246aa8dad2727e8a638645465fb9f72199441` and `69e1a059a22c06e6c030f82b962b843eee1846f7` are present on the working branch. At inspection time, the latest PR workflow runs were queued and combined status was empty; therefore these changes are not yet CI-verified. R1 remains open pending the positive real committed Witness record + CometBFT LightBlock startup integration, negative adversarial cases, and complete CI. PR #193 stays Draft; no merge or deployment is authorized by this review.


## Startup integration source audit — 2026-12-12

A fresh source trace confirms the current `witness/cometbft_four_node_integration_test.go` is a real four-node CometBFT network test, but its submitted application transactions are still `witnessEnrollCommand(...)` only. It verifies quorum behavior and produces a CometBFT LightBlock pair/commit envelope, but it does not yet submit the schema-v3 challenge and reconcile commands, obtain `BlockStore.RecordProof(...)` for that committed v3 record, serialize that proof with the matching H/H+1 LightBlocks, or pass the combined material through `reconcileSignerStartup()`.

The production gate's ordering was also traced: it validates the record inclusion and header AppHash relationship, rechecks chain/node/signer snapshots, then calls `verifyWitnessCommitProof()` locally with the trust context. The missing positive fixture must exercise this same production function and local trust path; a provider-returned boolean, synthetic record, or header-only object is insufficient. Keep production randomness intact: any deterministic challenge coordination must be confined to a test harness and must not add a production option for providers to choose the startup challenge.

**Current CI:** for review head `91dab61e7166b2fa05a6a7c091dae88a96f76edf`, Test suite, Witness light client, Witness codec, CodeQL, and OSV were queued at inspection; Semgrep was in progress; benchmark was skipped by workflow policy. No successful conclusion is claimed. R1 remains a release blocker; PR #193 remains Draft.


## Real committed v3 proof fixture added — 2026-12-12

The four-node CometBFT integration path has now been extended beyond enrollment. With three of four validators still participating, the test submits a tag-6 startup challenge and a tag-7 reconciliation using a distinct fresh challenge and non-zero reconciliation digest. It then obtains `BlockStore.RecordProof()` from the committed state and asserts schema version 3, the expected challenge/digest, committed height, and exact AppHash agreement.

The generated LightBlock fixture now includes that Go-serialized committed record proof plus independently supplied expected identity/journal/challenge/digest fields. The Node generated-fixture test invokes `verifyWitnessCommitProof()` with the trusted H and untrusted H+1 LightBlocks, the proof, explicit trust policy, and fixture time. Additional negative tests reject a changed reconciliation digest, changed record AppHash, tampered CometBFT commit signature, and wrong chain ID. This closes the prior gap where the generated Go fixture contained only LightBlocks and no committed schema-v3 record proof.

Two pre-existing Go proof tests were also corrected to use a different challenge for the reconcile transition: the state machine intentionally rejects reuse of the already committed challenge (`ErrChallengeUnchanged`). This prevents those tests from constructing an invalid transition.

**Scope limitation:** this is now a real four-node (same-process/local-host) CometBFT-to-record-proof cryptographic integration test, but it still does not execute the entire JavaScript `reconcileSignerStartup()` success path against a live Witness provider. The test fixture's expected snapshot values are test-owned, not a production adapter. R1 therefore remains open until the same production startup gate is exercised end-to-end with locally provisioned trust and the real WASM verifier, followed by all adversarial cases and passing CI. No claim is made that the current PR head has passed CI; the latest observed runs were queued. PR #193 remains Draft and no deployment is authorized.


## Separate durable anti-rollback integration remains absent — 2026-12-12

A direct audit of `node/signer-cli.js` confirms that the production reference CLI loads the Witness v3 trust anchor and invokes `reconcileSignerStartup()`, but it does not import or instantiate `createRemoteSignerWitnessClient()` from `node/signer-anti-rollback-witness.js`. Its CLI arguments also contain no independent anti-rollback witness endpoint, dedicated client identity, or server SPKI pin. The separate client is currently a provider-neutral HTTPS client with contract tests only; the independently administered witness server and signer journal write-order integration are not implemented.

This is not interchangeable with the CometBFT startup reconciliation proof. The startup proof authenticates a snapshot at startup, but without a separately durable monotonic witness outside the journal backup/rollback domain, restoring an older local signer journal can still require an external anti-rollback comparison before the process is allowed to sign. The existing contract explicitly requires the external CAS/read-back sequence and fail-closed handling for ambiguous writes.

**Release blocker:** do not describe remote signer anti-rollback as implemented or production-ready. Before enabling real signing, select and deploy an independently administered linearizable witness backend, provision separate mTLS credentials and a pinned server identity, integrate the read/enroll/advance state machine into journal persistence and startup, and test crash/restore/ambiguous-CAS/concurrent-update cases. No backend or trust root is selected in this change; do not invent one or silently make the current CLI production-signing path depend on an unprovisioned service.
