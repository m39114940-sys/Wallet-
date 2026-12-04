# External Finality Checkpoints — Design Proposal

Status: **proposal only; not implemented and not enabled by default**

## 1. Problem

The local consensus-safety journal records a validator's vote intent, lock, and last committed block hash. This detects a chain rollback when the journal remains newer than the chain, and it detects a journal/chain mismatch.

It cannot detect an attacker restoring a mutually consistent old snapshot of both the chain data and the journal. A hash-linked chain proves internal consistency, not that the recovered tip is the newest tip ever finalized.

## 2. Goals

- Detect coordinated rollback of the chain and its local safety journal.
- Avoid a mandatory centralized server or a single external provider.
- Keep ordinary full-node verification deterministic and offline-capable.
- Make trust roots explicit, reviewable, and independently backed up.
- Fail closed for validator signing when a configured rollback check cannot be satisfied safely.

## 3. Proposed checkpoint object

A checkpoint is a canonical, signed statement containing at least:

- protocol/domain identifier, e.g. `SNN-CHECKPOINT-v1`;
- chain ID and genesis hash;
- monotonically increasing checkpoint sequence;
- finalized block height and block hash;
- previous checkpoint digest;
- validator-set or checkpoint-policy version;
- signer key identifiers and signatures.

The signed bytes must use the repository's canonical serialization rules and a domain-separated message. The checkpoint digest is computed over the canonical unsigned payload. The signature envelope must not be allowed to change the meaning of the signed payload.

A checkpoint is accepted only if its chain ID, genesis hash, sequence, previous digest, height, and block hash all match the locally verified chain and the configured trust policy.

## 4. Independent witness policy

Checkpoint signing keys must be independent of the validator signing keys they protect. They should be held by separately administered witnesses, not derived from node keys or stored in the chain data directory.

The policy must define:
- the initial trusted witness public keys, distributed through a separately verified release/configuration channel;
- the required signature threshold;
- how witness membership changes;
- how key compromise and emergency rotation are handled;
- how conflicting checkpoints are reported and resolved.

Do not assume that a validator quorum is automatically an independent witness quorum. Reusing the same operators or keys would weaken the independence claim.

No threshold or witness count is selected by this proposal. Those are governance and operational decisions and must be approved before implementation.

## 5. Distribution and mirrors

Publish identical checkpoint bytes through multiple independently operated mirrors or transports. Mirrors are untrusted storage: a node verifies signatures and the checkpoint chain locally and must not trust a mirror merely because it served the file.

A mirror may be unavailable or malicious without being able to forge a valid checkpoint. Conflicting valid checkpoints at the same sequence/height are a critical safety incident and must stop validator signing pending investigation.

## 6. Startup and offline behavior

- A node verifies its full local chain from genesis as it does today.
- It verifies any configured checkpoint against the chain at the checkpoint height.
- If the local chain is behind a trusted checkpoint, the validator must not sign; it must sync and verify the missing history.
- If the local chain disagrees with a trusted checkpoint, the validator must stop.
- A node may start offline using a previously pinned checkpoint, but the operator must understand that this only proves consistency up to that pinned point.
- A validator must not silently treat an unavailable mirror as proof that no newer checkpoint exists. A freshness policy, including maximum permitted checkpoint age/height lag and explicit offline override procedure, must be defined before production use.
- A normal relay/full node may remain available for read-only inspection when checkpoint freshness cannot be established, but must clearly report the limitation.

## 7. Recovery and key rotation

Recovery must never replace a newer local checkpoint with an older one. Checkpoint sequence and previous-digest continuity are monotonic.

Witness-key rotation must be authorized by the currently trusted threshold and explicitly bind the next policy version. Emergency recovery from a compromised threshold requires a separately documented governance process; it must not be implemented as an unauthenticated configuration reset.

## 8. Required tests before implementation is considered complete

1. Restoring an old chain and old local journal together is detected when a newer pinned checkpoint exists.
2. A checkpoint for another chain ID or genesis is rejected.
3. Wrong block hash, height, sequence, previous digest, or policy version is rejected.
4. Missing, duplicate, unknown, malformed, and invalid witness signatures are rejected.
5. A below-threshold signature set is rejected; exactly-threshold and above-threshold cases follow the approved policy.
6. A mirror serving stale or conflicting data cannot make a node accept an older checkpoint.
7. Offline startup with a pinned checkpoint behaves as documented.
8. Validator signing fails closed when the configured freshness policy cannot be met.
9. Witness rotation accepts only a valid transition and rejects rollback to an older policy.
10. Crashes during checkpoint persistence cannot leave a partially accepted checkpoint.

## 9. Non-goals and constraints

- This proposal does not add a hosted service, network dependency, or third-party package.
- It does not change genesis, consensus rules, validator rewards, fees, or token distribution.
- It does not make a checkpoint a substitute for replaying and verifying blocks.
- It does not claim protection against compromise of the configured witness threshold.
- It does not make Testnet or Mainnet launch-ready by itself.

## 10. Implementation gate

Implementation should begin only after the witness independence model, threshold, trust-root distribution, freshness policy, offline override, and key-rotation procedure have been reviewed and approved. Until then, this document is design guidance only.
