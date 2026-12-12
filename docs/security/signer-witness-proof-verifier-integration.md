# Signer Witness proof-verifier integration contract

**Status:** implementation plan and acceptance contract; no production proof verifier/provider is wired into the signer.
**Reviewed revision:** `c8e975d425d0cbfe6d5c326853c6961dde259dd7`.

## 1. Current source boundary

The signer startup orchestrator in `node/signer-startup-reconciliation.js` requires the provider to expose `readWitnessProof` and `verifyWitnessProof`. It calls the latter and accepts the proof only when it returns `true`. This is an intentional adapter boundary, but the orchestrator cannot establish what that callback actually verified.

The CLI loads a caller-supplied reconciliation module by filesystem path. It checks that the path is a regular non-symlink file before importing it, but the current interface does not content-pin the module or establish an independently authenticated deployment trust root.

The repository contains two separate verification building blocks:

- `node/cometbft-light-client.js` wraps the upstream Tendermint light-client WASM verifier and verifies one untrusted LightBlock against a caller-supplied trusted LightBlock, with explicit trust threshold, trusting period, clock drift, and current time.
- `witness/commit_proof.go` verifies a single CometBFT commit against a caller-supplied static validator set. It explicitly rejects a changed next-validator-set hash.
- `witness/commit_proof_envelope.go` transports a bounded canonical JSON envelope for that static-set proof.

Neither component is currently wired into a production signer reconciliation provider. The Go helper's static set is not a validator-set transition protocol. The JavaScript light-client wrapper is a single update primitive, not by itself a persisted trust store, bootstrap ceremony, transition scheduler, or quorum policy.

## 2. Required trust model

The production verifier must own its trust state and policy. It must not accept the following as a trust root:

- a validator set supplied only by the same untrusted proof being checked;
- an HTTP response, TLS pin, or witness receipt ID;
- a provider callback that simply returns `true`;
- a signer journal or node cache that can be restored together with the data it is supposed to protect;
- an arbitrary module path supplied at signer launch.

The initial Witness trust root must be provisioned out of band, reviewed by at least two authorized operators, and bound to the expected Witness chain ID, network/genesis identity, validator-set hash, and trust-policy version.

The trust store must be persisted with authenticated integrity and monotonic freshness protection. Restoring an old trust store must be detected by an independent anti-rollback anchor.

## 3. Proof verification pipeline

A production provider must perform these steps in order:

1. Load the authenticated trust-store version and verify its external monotonic anchor.
2. Read complete chain and node safety snapshots from authenticated, replay-verified sources.
3. Construct a fresh unpredictable startup challenge and canonical expected binding.
4. Fetch the Witness proof and its LightBlock update material.
5. Strictly decode bounded canonical proof data; reject unknown fields, duplicate keys, non-canonical encodings, oversized collections, and unsupported versions.
6. Verify the LightBlock update from the currently trusted height using the upstream light-client verifier and an explicit policy for trust threshold, trusting period, clock drift, and current time.
7. For every validator-set change, verify continuity from the previous trusted LightBlock. Do not skip an unverified epoch or infer a new validator set from an untrusted response.
8. Verify the commit at the target height against the validator set authenticated for that height, including chain ID, height, block ID, app hash, validator-set hash, signature validity, and voting power.
9. Enforce freshness and monotonic height. Reject expired, future-dated, stale, or regressing evidence.
10. Verify the proof binds the exact startup challenge, chain/genesis identity, validator key, signer instance, source generations and digests, signer-history digest, committed chain tip, Witness height, app hash, validator-set version/hash, and proof format version.
11. Atomically persist the verified trust-store advancement and its audit evidence against the external anti-rollback anchor.
12. Re-read chain/node source versions and signer history after verification. Any change aborts startup.
13. Return a structured verified-proof result to the reconciliation orchestrator. The orchestrator must consume an opaque result produced by the verifier module, not a bare Boolean from an arbitrary provider.

Any failure, missing WASM artifact, missing trust anchor, unknown proof version, unavailable quorum, or ambiguous persistence result must prevent the signer listener from opening.

## 4. Validator-set transition rules

The trust store must define a canonical, versioned transition record with:

- Witness chain ID and network/genesis identity;
- previous and next validator-set hashes;
- monotonic validator-set epoch;
- activation height;
- canonical validator identities and voting power;
- authorization/proof binding to the previous trusted set;
- transition evidence and the LightBlock height at which it was verified.

Reject duplicate validator identities, invalid public keys, zero/overflowing voting power, non-monotonic epochs, retroactive activation, skipped epochs, mismatched previous-set hash, and transitions not authenticated by the previously trusted set and the configured light-client policy.

The current Go static-set helper must remain explicitly limited to static membership until this transition protocol exists. Do not weaken its static-set checks to make rotations pass.

## 5. Required negative and adversarial tests

### Trust bootstrap and storage
- Wrong chain/genesis, wrong pinned root, wrong initial validator-set hash.
- Trust-store file replaced, truncated, symlinked, copied from an older backup, or restored with a matching stale local audit file.
- External anchor unavailable, stale, or reporting a lower epoch/height.
- Provider module changed after approval or loaded from an untrusted writable directory.

### Light-client verification
- Invalid header/commit, wrong block ID, wrong app hash, wrong chain ID, wrong validator-set hash.
- Trusting period expired; timestamp in the future beyond allowed drift; invalid clock input.
- Insufficient trusted overlap; invalid signatures; malformed validator set.
- Valid isolated LightBlock with no authenticated path from the pinned root.
- Valid update that skips a required intermediate validator-set transition.

### Membership transition
- One missing, reordered, duplicated, altered, or skipped transition.
- Duplicate validator identities and duplicate voting power.
- Threshold-minus-one, exact threshold, and duplicate-signature cases.
- Old-set signature presented for a height after new-set activation.
- New-set proof presented before its authenticated activation height.

### Startup binding and races
- Wrong startup challenge, signer instance, validator, Genesis, chain tip, journal digest, source generation, Witness app hash, or proof version.
- Mutate each chain/node source after the first read and before final re-read.
- Return a valid but stale proof; return a valid proof for another validator.
- Crash after proof verification but before trust-store/anchor commit, and after commit but before acknowledgement.
- Lose the HTTP response after commit and verify safe exact retry.
- Ensure no signer HTTPS listener is bound on every failure path.

Tests must include independently generated CometBFT fixtures, deterministic clock control, fuzzing of canonical decoders, and multi-process integration. Test doubles may validate orchestration but cannot count as cryptographic or distributed acceptance evidence.

## 6. Release gates

The signer proof-verification gate is complete only when all of the following exist:

- production verifier source integrated into the signer startup path;
- pinned and independently provisioned initial trust root;
- authenticated, rollback-resistant trust-store persistence;
- verified validator-set transition chain;
- cryptographic commit/quorum verification at the proof height;
- challenge and all source-state bindings checked;
- integration tests using actual proof fixtures and actual verifier code;
- evidence the listener remains closed for all negative cases;
- independent cryptographic and deployment review.

**No-go:** until these conditions pass, the current provider interface and test-only Boolean verifier remain an integration scaffold. They must not authorize real validator signing keys or Mainnet operation.
