# Witness startup reconciliation commitment: design gap and migration plan

Status: design only. This document does not change the Witness command protocol, state schema, signer startup behavior, Genesis, Testnet, or Mainnet.

## 1. Current verified boundary

The current record-proof implementation proves that one current Witness record is included in a committed Witness application state:

- the record is active and names the expected chain, validator key, signer instance, ownership epoch, journal generation and digest;
- a fresh startup challenge is present in the record;
- the Merkle path reconstructs the records root;
- the records, operations, and conflicts roots reconstruct the Witness AppHash;
- a CometBFT light-client verification can bind that AppHash to a header using an out-of-band trusted LightBlock.

This is materially stronger than trusting an HTTPS response or a locally computed hash.

## 2. The remaining integration gap

The existing `reconcileSignerStartup()` gate also collects and compares:

- replay-verified chain generation, digest, records digest, tip height/hash and Genesis hash;
- durable node-safety generation, digest, records digest, height and committed marker;
- the complete local signer journal digest, records digest and record count.

Its provider contract requires a fresh Witness proof to bind all of those values. The new per-validator record schema v2 stores the signer journal digest and challenge, but it does **not** store the chain, node-safety, Genesis, and complete signer-history snapshot commitments.

Therefore, the new inclusion proof cannot yet replace the current `provider.verifyWitnessProof()` quorum-proof contract or independently authorize signer startup. It is an additional authenticated state-membership layer, not the complete startup reconciliation proof.

## 3. Proposed commitment

Add a versioned reconciliation commitment to the Witness record. Define a canonical, length-delimited structure containing exactly:

1. protocol version and chain ID;
2. validator public key and signer instance ID;
3. canonical Genesis hash;
4. chain snapshot generation, digest, records digest, tip height and tip hash;
5. node-safety snapshot generation, digest, records digest, height, committed height and committed hash;
6. signer journal generation, digest, records digest and record count;
7. the fresh per-startup challenge.

Hash the canonical bytes with a dedicated domain, for example `SNN-WITNESS-STARTUP-RECONCILIATION-v1`. The signer computes this digest from the already validated `expected` object; it must not accept a digest supplied by the remote Witness as authoritative.

A new explicit command (rather than silently changing the encoding of existing command tags) should commit both the challenge and this reconciliation digest. A new record schema version should include the digest in canonical record bytes and therefore in the records root and AppHash.

## 4. Proof acceptance

The production provider should return:

- the current `WitnessRecordProof`;
- the untrusted CometBFT LightBlock containing the header whose AppHash commits the record state;
- the proof height and chain identity.

The provider keeps the trusted LightBlock, trust threshold, trusting period, clock-drift policy, and trusted validator-set version in independently configured local trust state. These values must not be learned from the same untrusted peer that supplies the proof.

The verifier must then:

1. recompute the expected reconciliation digest from the exact snapshots already validated by `reconcileSignerStartup()`;
2. verify the CometBFT light-block update against the independent trust anchor;
3. verify the Witness record inclusion path and full AppHash;
4. check the record's active owner, epoch, journal state, fresh challenge, and reconciliation digest;
5. check that the header chain ID, height relationship, and AppHash match the proof;
6. re-read chain/node/signer state and reject any change before opening the signer listener.

The CometBFT commit verification supplies the authenticated consensus commitment. A separate ad-hoc `3-of-4` certificate must not be invented on top of it unless a separately specified consensus protocol requires one.

## 5. Compatibility and migration

- Keep schema v1 and v2 records readable for audit and recovery.
- A v1/v2 record without the new reconciliation commitment must never authorize the new production startup gate.
- Introduce a new command tag and record schema version; do not reinterpret persisted command bytes or alter old commitment encodings.
- Define deterministic state-machine behavior for replay, duplicate operation IDs, stale state versions, owner transfer, revoke, and recovery before implementation.
- Update Go and JavaScript canonical encoders together and pin cross-language golden vectors.
- New production startup policy must require the new schema version. Legacy Testnet and existing Mainnet chain state remain untouched.

## 6. Required tests before enabling the gate

- Canonical digest golden vectors shared by Go and Node.
- Mutations of every input field fail verification.
- A stale challenge or any stale chain/node/signer snapshot fails.
- Proofs from an old owner, old epoch, old journal generation, or old schema fail.
- Merkle inclusion succeeds only when the record and all roots match the committed AppHash.
- A valid record proof paired with a wrong chain ID, height, header AppHash, or light-client trust root fails.
- Startup fails closed when the Witness endpoint is unavailable, the proof is incomplete, the trusted validator set is stale, or the source snapshots change during reconciliation.
- Crash/restart, WAL replay, transfer, revoke and recovery tests cover the new schema.
- Four-or-more independent CometBFT nodes exercise validator-set changes and light-client trust-period boundaries.

## 7. Release gate

This remains non-production until an independently operated Witness network, durable and linearizable state replication, trusted validator-set bootstrap/rotation, signer key isolation, complete startup adapter, crash/power-loss testing, and independent security review are complete. A passing CI run alone is not a release authorization.
