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

**Required fix before production:** replace the boolean callback with a typed trust-context contract that supplies a locally configured trusted LightBlock, explicit trust threshold/trusting period/clock drift, and current RFC3339 time; invoke `verifyWitnessCommitProof()` inside the gate itself. The trusted LightBlock and policy must be loaded from local authenticated configuration, not from the proof peer. Add negative integration tests using malformed/untrusted LightBlocks and ensure a provider cannot bypass verification by returning `true`. Until this is implemented, the gate is fail-closed only with respect to a correctly implemented trusted adapter; it is not self-enforcing against an incorrectly implemented adapter.

### R2 — No production provider adapter exists

There is no shipped adapter that extracts complete authenticated chain replay and node-safety snapshots, submits authorized tag-7 commands, waits for consensus commit, reads committed proofs, and supplies a locally pinned light-client trust context. Test providers are fixtures only.

**Required fix:** implement and independently review a production adapter against actual durable data sources and a replicated Witness deployment. Do not point the test fixtures at real keys or production networks.

### R3 — Witness application remains an experimental local prototype

The current ABCI/WAL/block-store implementation is not evidence of a production replicated Byzantine-fault-tolerant Witness network. Production needs independently operated validators, authenticated validator-set bootstrap and rotation, durable replicated storage, anti-rollback handling, monitoring, backup/restore, and partition/recovery exercises.

### R4 — Mixed-version consensus is not supported for v3

Old binaries do not understand command tag 7 or schema-v3 canonical record bytes. The compatibility guarantee is read compatibility for v1/v2 in the new implementation, not safe mixed-version consensus. Any future v3 deployment must be an isolated Witness deployment with every validator upgraded under a separately reviewed coordinated activation plan. Do not activate v3 on existing Testnet or Mainnet.

### R5 — Additional adversarial and operational evidence is missing

- Add an integration proof fixture generated from three or more actual committed Witness records, rather than relying only on synthetic multi-leaf Merkle values. The four-node Go integration test exports a CometBFT LightBlock pair when `SNN_WITNESS_LIGHTBLOCK_FIXTURE` is set. The existing `.github/workflows/witness-light-client.yml` correctly sets that variable to `node/test/fixtures/generated-lightblock.json`, runs the Go integration test first, and then runs the Node generated-fixture tests. The generated file is intentionally ephemeral and need not be checked in. However, the workflow's push branch filter pointed at an old branch name, so direct pushes to the active work branch would not trigger it; the filter is being corrected. Verify a new workflow run after this change.
- Exercise crashes between command submission, consensus commit, proof retrieval, and startup receipt creation.
- Exercise trust-period expiry, validator-set rotation, clock drift boundaries, stale/forked light blocks, and anti-rollback state.
- Exercise network partitions, Byzantine/malicious provider responses, duplicate operations, and restart recovery across multiple independent Witness nodes.
- Obtain independent cryptographic and operational security review.

## CI interpretation

The observed latest commit checks are green. The benchmark job is skipped, so there is no benchmark result. CI does not validate production adapter correctness, distributed consensus operation, HSM isolation, trust-anchor provisioning, or the operational controls above.

## Recommended next implementation sequence

1. Remove the boolean light-client trust callback and perform CometBFT verification locally inside the startup gate using explicit locally pinned trust context.
2. Add real light-block adversarial tests and a committed multi-record Witness proof fixture.
3. Build the production adapter only after the actual replicated Witness topology and trust-anchor lifecycle are specified.
4. Run crash/recovery and multi-node partition/Byzantine tests.
5. Request independent security review; keep PR #193 Draft until all release blockers are closed.

**Safety boundary:** this review is documentation only. It changes no Genesis, consensus parameters, Testnet, Mainnet, token economics, or real-funds behavior.


## Follow-up inspection — 2026-12-11

The reusable verifier API is `verifyCometBFTLightBlockUpdate({ untrusted, trusted, options, now })` in `node/cometbft-light-client.js`; it returns a structured `{ ok, error }` verdict and fails closed when the pinned WASM module is unavailable. Existing unit tests cover the upstream vector, modified commit signatures, wrong chain IDs, expired trusting periods, and malformed policy/time inputs. The startup gate still does not invoke this API: it calls `provider.verifyWitnessProof`, so R1 remains open.

The four-node integration test `witness/cometbft_four_node_integration_test.go` writes a LightBlock fixture when `SNN_WITNESS_LIGHTBLOCK_FIXTURE` is set. The workflow `.github/workflows/witness-light-client.yml` sets this variable to `node/test/fixtures/generated-lightblock.json`, runs the Go integration test first, and then runs `node/test/cometbft-light-client-generated.test.js` against that generated file in the same job. The fixture is intentionally ephemeral and does not need to be checked in. The previous review statement that generation/consumption was not wired was incorrect.

The PR head `1e99137b74d6e859a037b43af4410c30fd0f6f11` has successful pull-request runs for Test suite, Witness codec, Witness light client, CodeQL, Semgrep, and OSV. The benchmark remains skipped. PR #193 remains open and Draft; `main` remains at base `f109f038446c23d1dd847f69efe24579f70a7025`.


## CI workflow correction — 2026-12-11

Corrected `.github/workflows/witness-light-client.yml` so its push trigger watches `work/witness-state-proof-2026-12-11` rather than the stale `work/reconcile-pqc-remote-signer-2026-12-10` branch. The pull-request trigger was already path-based. Run `48880219477` subsequently completed Go dependency resolution, generated the real four-node LightBlock pair, and set up the pinned Rust/WASM toolchain; at the latest inspection wasm-pack installation was still in progress, so the Node/WASM verification and final workflow conclusion remain pending.
