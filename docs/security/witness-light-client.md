# CometBFT light-client verification in the Node signer

## Implementation

The Node wrapper in `node/cometbft-light-client.js` delegates header-update verification to the upstream `tendermint-light-client-js` WASM implementation at version `0.40.1`, built from upstream commit `6cc391c80ae988615508bd87285571ba130b604c`. This matches the CometBFT v0.40.1 prototype and avoids a project-local reimplementation of CometBFT's header hashing, canonical vote sign bytes, Ed25519 verification, and light-client trust-update algorithm.

Build the pinned WASM module with:

```bash
rustup target add wasm32-unknown-unknown
cargo install wasm-pack --locked --version 0.13.1
npm run build:cometbft-light-client
```

The generated module is placed under `node/vendor/cometbft-light-client/`, which is ignored by Git. CI builds it and uploads the `snn-cometbft-light-client-wasm` artifact.

## API

`verifyCometBFTLightBlockUpdate({ untrusted, trusted, options, now })` accepts two CometBFT LightBlock JSON objects, explicit light-client options, and an explicit RFC3339 time.

- `trusted` must be an independently obtained and pinned trust anchor.
- `untrusted` is the candidate LightBlock to verify against that anchor.
- `options.trust_threshold` is a fraction such as `[1, 3]`.
- `options.trusting_period` is a positive number of seconds.
- `options.clock_drift` is a non-negative number of seconds.
- `now` is supplied by the caller; the wrapper does not choose a policy clock.

The wrapper validates the policy shape before calling WASM and returns `{ ok: true }` only when the upstream verifier accepts the update. Parse errors, malformed inputs, WASM failures, and verifier errors fail closed.

## Security boundary

This is a reusable signer-side verification primitive, not production authorization.

It does not choose or bootstrap the trusted validator set, select production trust thresholds/trusting periods/clock drift, prove SNN witness-record inclusion in the application state, verify a transaction-to-record Merkle path, or authorize ENROLL/TRANSFER/REVOKE/RECOVER operations. The signer startup gate now consumes this helper directly using a protected local trust-anchor file; the provider cannot supply the trusted LightBlock or policy.

Before production use, the owner must approve the trust-anchor distribution/rotation policy, light-client freshness parameters, signer authority threshold and recovery ceremony, durable signer-service backend, and key-custody/fencing model.


## Signer integration status

The startup gate requires `--witness-trust-anchor`, loads the anchor from a bounded, non-symlink file owned by the signer OS user with private permissions, and checks the configured chain identity. It invokes `verifyWitnessCommitProof()` locally after record inclusion and source/journal rechecks. Trust-anchor provisioning, validator-set rotation, durable anti-rollback state, and production Witness adapter remain open.
