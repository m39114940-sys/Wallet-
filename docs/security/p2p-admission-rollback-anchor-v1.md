# Independent anti-rollback anchor contract for P2P admission

## Status and non-goals

Design contract only. No external witness, TPM, secure element, cloud account, or remote monotonic service is currently connected by this repository. The local replay journal remains vulnerable to restoration of an older valid data-directory snapshot. This document does not claim that rollback protection has been implemented.

The anchor protects the high-water mark of the replay journal. It does not protect the host from a live compromise, prevent an attacker from deleting both local state and every independent witness, or replace peer authentication, signatures, consensus, backups, or operator controls.

## State that must be anchored

For each node identity and network chain, maintain this tuple:

- schemaVersion: fixed integer for this anchor protocol.
- chainId: exact network identifier.
- nodeId: stable verifier identity; never use a mutable hostname as identity.
- sequence: highest durably committed replay-ledger sequence.
- headHash: record hash at exactly that sequence; use the all-zero hash only at sequence zero.
- generation: monotonically increasing anchor generation, incremented on every successful advance.
- updatedAt: informational only; never use wall-clock time to decide whether state is newer.

The anchor key is (chainId, nodeId). The sequence and hash are a pair: a sequence without its corresponding hash is insufficient.

## Required provider contract

An implementation must provide authenticated, integrity-protected operations equivalent to:

1. read(key) -> { sequence, headHash, generation }
2. advance(key, expectedGeneration, expectedSequence, expectedHeadHash, nextSequence, nextHeadHash) -> committed state

advance must be an atomic compare-and-swap. It succeeds only if the stored generation, sequence, and hash equal the expected values, and the new state is a strict one-step successor (nextSequence = expectedSequence + 1). It must persist before acknowledging success. Duplicate concurrent advances must not both succeed. The provider must authenticate the caller and prevent one node identity from advancing another node's key.

A provider that merely writes another file under the node data directory, uses a replaceable backup on the same disk, trusts wall-clock timestamps, or accepts arbitrary higher sequence numbers is not an independent monotonic anchor.

## Startup reconciliation (fail closed)

After acquiring the node storage lock and validating the complete local journal:

- Read the independent anchor.
- If no anchor exists, allow initialization only through an explicit one-time enrollment ceremony that binds the anchor to the verified local (sequence, headHash). Never silently enroll a non-empty journal during ordinary startup.
- If local sequence/hash exactly match the anchor, continue.
- If local state is behind the anchor, reject startup. Do not truncate, regenerate, or automatically replay from a backup. Recovery requires a separately authenticated restore procedure that obtains the missing journal records or deliberately re-enrolls a new node identity.
- If local state is ahead of the anchor, reject startup by default. This can indicate an interrupted anchor update, a stale/rolled-back anchor, or unauthorized local writes. Recovery must prove the local append was authorized and reconcile using an operator-approved recovery action; do not automatically advance the anchor merely because the local file is newer.
- If sequence matches but hash differs, reject as a fork or tampering event.
- If the anchor is unavailable, malformed, unauthenticated, or reports an unsupported version, reject admission-protected startup. Do not fall back to local-only mode.

## Commit ordering for every consumed challenge

The replay ledger and independent anchor must advance without creating a window in which a proof can be accepted twice after a crash:

1. Verify challenge scope, MAC, expiry, payload digest, and proof-of-work.
2. Construct the next journal record from the current anchored head.
3. Append the record and fsync the journal.
4. Atomically advance the independent anchor from the old (generation, sequence, headHash) to the new (generation + 1, sequence + 1, recordHash).
5. Only after the anchor confirms durable advancement, mark the nonce consumed in memory and authorize the protected operation.

Crash handling:
- Crash before journal fsync: old journal and anchor remain authoritative; retry is possible.
- Crash after journal fsync but before anchor advance: local journal is one record ahead. Startup must enter recovery-required state, not accept new proofs or silently discard the record.
- Crash after anchor advance but before HTTP success: journal and anchor agree; retry is rejected as replay, which is the safe at-most-once outcome.
- Anchor timeout with unknown commit result: fail closed and require read/reconciliation; never assume failure and append another record.

This intentionally favors at-most-once admission over availability. A production implementation may optimize batching only with a separately reviewed protocol that preserves the same crash invariants.

## Independence and deployment profiles

Acceptable providers require a threat-model review and documented operational ownership. Candidate profiles:

- Hardware-backed monotonic storage (TPM/secure element) only if its counter survives the relevant disk-image restore and the API exposes authenticated, atomic monotonic updates. A generic TPM key seal alone is not a monotonic counter.
- Remote witness service on separately administered infrastructure with authenticated node identity, durable replicated state, compare-and-swap, backups, and an independently monitored recovery path.
- A quorum of independently operated witnesses, with a defined threshold, Byzantine fault assumptions, anti-equivocation evidence, membership changes, and a deterministic quorum certificate. A single shared operator account or one common cloud control plane does not create independence.

For a witness quorum, the protocol must specify the minimum honest threshold, maximum tolerated unavailable/faulty witnesses, signature algorithm and domain separation, membership changes, key rotation, equivocation handling, and how a node verifies a quorum certificate offline. Do not pick a quorum size or claim Byzantine safety without an explicit fault model.

## Required validation

- Atomic compare-and-swap under concurrent updates: exactly one update from a given expected generation succeeds.
- Crash injection at every commit-order boundary above.
- Restore a valid old backup while keeping the external anchor current: startup must fail closed.
- Restore an old anchor with a newer local journal: startup must fail closed.
- Same sequence with a different head hash: startup must fail closed.
- Anchor outage, authentication failure, malformed response, stale generation, and uncertain timeout: no protected request is authorized.
- Node identity isolation: one node cannot read/advance another node's anchor.
- Witness outage/quorum loss and witness equivocation tests for any quorum implementation.
- Recovery runbook exercised by an operator without weakening the default fail-closed behavior.

## Release gate

Do not describe anti-rollback protection as implemented until a real independent provider is connected, its threat model is reviewed, crash/recovery tests pass, and deployment configuration makes the anchor mandatory for admission-protected nodes. Until then, the durable local hash-chain ledger is replay-resistant across ordinary restarts but is not backup-rollback-resistant.
