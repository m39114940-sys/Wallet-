# Witness startup reconciliation commitment v1

**Status:** implemented as an additive experimental Witness command and record schema v3 on the work branch. This is not a production signer authorization deployment.
**Compatibility:** record schemas v1 and v2 remain readable with their original canonical bytes. The v3 command is tag 7; existing command tags and persisted bytes are not reinterpreted.
**Release boundary:** no Genesis, Testnet, Mainnet, production validator activation, or real-funds behavior is changed.

## 1. Commitment contents

The Node startup gate first validates complete chain replay, node-safety state, and the entire local signer journal. It then computes the reconciliation digest itself using the exact canonical v1 byte layout documented in `signer-startup-reconciliation-provider-v1.md`.

The commitment includes:
- chain ID, validator public key, configured signer instance ID, and canonical Genesis hash;
- chain snapshot generation/digest/records digest and tip height/hash;
- node-safety generation/digest/records digest, current height, and committed height/hash;
- local signer journal digest, records digest, record count, and signer generation;
- fresh non-zero per-startup challenge.

The v1 signer generation is the append-only journal record count because the existing local journal schema has no separate monotonic generation counter. The full signer digest commits in-place changes such as intent-to-signed transitions when record count does not change.

The digest uses SHA-256 with domain `SNN-WITNESS-STARTUP-RECONCILIATION-v1`, big-endian u16/u64 integers, u32-length-prefixed ASCII identifiers, fixed-width 32-byte hashes, and an explicit optional committed-hash marker. Go and Node share the same golden vector and mutation coverage.

## 2. Command and state schema

New command tag 7, `CommandReconcile`, carries:
1. the existing common command prefix;
2. expected owner epoch and journal generation;
3. expected journal digest;
4. fresh non-zero startup challenge;
5. 32-byte reconciliation digest;
6. authorization proof.

Applying it updates the active record to schema v3 and commits both challenge and reconciliation digest in the record Merkle leaf and complete Witness AppHash. The command remains subject to the existing owner, epoch, journal generation/digest, audit-sequence, operation-ID, and deterministic authorization checks.

Schema v3 canonical record bytes are exactly the v2 bytes followed by the 32-byte reconciliation digest. v1/v2 bytes are unchanged. Legacy records remain queryable and verifiable for audit, but the startup gate rejects them for new authorization. This is read-compatibility in the new implementation, not mixed-version consensus compatibility: old binaries do not understand tag 7 or schema v3 AppHash bytes. A separate Witness deployment must upgrade every validator before any v3 command is admitted; no existing Testnet or Mainnet activation is authorized.

Any later state transition invalidates the v3 reconciliation commitment. The schema remains v3, but the digest is zeroed; transitions that change signer state also clear the challenge. A fresh reconciliation command is required before the record can authorize startup again. A new CHALLENGE on a v3 record keeps schema v3 and clears its old reconciliation digest rather than downgrading the record to v2.

## 3. Startup verification

The startup gate:
1. validates replay-verified chain state and durable node-safety state;
2. validates complete local signer history and verifies stored signatures;
3. computes the canonical reconciliation digest locally;
4. submits command tag 7 through the provider and waits for a committed state transition, then requires an exact provider echo of all snapshot values and that digest;
5. verifies the v3 record inclusion proof itself, including active signer owner, journal generation/digest, challenge, and reconciliation digest;
6. verifies the Merkle path and complete AppHash, then binds the proof to the CometBFT header at state height + 1;
7. calls the provider's CometBFT light-client verifier, which must use an independently configured out-of-band trusted LightBlock and trust policy;
8. re-reads chain/node snapshots and signer history before returning the startup receipt.

The trust anchor must not be obtained from the same untrusted peer that supplied the untrusted LightBlock. No ad-hoc 3-of-4 certificate is introduced on top of CometBFT commit verification.

## 4. Tests

The branch adds:
- Go and Node golden vectors for the canonical reconciliation digest;
- field mutation tests across every committed input;
- Go and Node v3 record proof vectors;
- Go state-machine tests proving v3 commitment inclusion and invalidation after journal advancement;
- startup-gate tests for mismatched digest, signer generation, challenge, and source mutation;
- CLI integration fixture updated to emit a test-only v3 record proof and light-block envelope.

These are protocol/logic tests. They do not prove a production Witness network, trusted validator-set bootstrap/rotation, durable distributed consensus, anti-rollback storage, or secure hardware key isolation.

## 5. Remaining production blockers

- No production adapter currently extracts authenticated chain and node-safety snapshots.
- No independently configured trusted LightBlock/light-client update policy is shipped with the signer CLI.
- The experimental ABCI application and block store remain local prototypes, not a production replicated Witness network.
- The signer journal has no independent generation counter; v1 explicitly uses record count plus digest.
- Crash/power-loss, multi-host partition/Byzantine, validator-set rotation, and trust-period boundary tests remain required.
- Independent cryptographic and operational security review remains mandatory.

A green CI run is necessary but not production authorization.
