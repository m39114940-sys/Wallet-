# Proposal-intent durable file prototype: concurrency and recovery review

**Status:** source-level review of PR #152, based on head `02395fc365180ee988440ff03e6cadef05ec6b4a`. This document is a risk assessment, not a production approval.

## Decision

**NO-GO for concurrent use, validator signing, or deployment.** The adapter is a useful single-process persistence experiment only. Its current implementation does not serialize multiple adapter instances or processes that target the same journal path.

## Evidence from the implementation

The adapter's `initialize()` reads and restores a complete snapshot into a process-local `InMemoryProposalIntentModel`. Each mutation changes that local model, serializes the entire snapshot, writes a temporary file, and renames it over the canonical journal path. There is no lock, compare-and-swap generation, append-only transaction log, or cross-process coordination around the read-modify-write sequence.

The reference model's reservation conflict rule is correct only relative to the model instance's current in-memory state. It cannot detect a reservation committed by another instance after this instance loaded its snapshot.

## Concrete lost-update / double-reservation race

1. Instance A and instance B both initialize from the same empty journal snapshot.
2. A reserves proposal X for validator V at height H / round R.
3. B independently reserves a different proposal Y for the same V / H / R. B's local model has not observed X, so its local conflict check sees an empty slot.
4. A persists its snapshot and receives a successful reservation result.
5. B persists its snapshot by renaming over the canonical file and also receives a successful reservation result.
6. The final journal contains only B's snapshot. A's accepted reservation has been lost; both callers may have proceeded believing they own the same signing slot.

The same overwrite pattern can lose unrelated records when two instances reserve different slots. Atomic rename prevents a partially written file from being observed; it does **not** make the whole read-modify-write transaction atomic.

## Required controls before any concurrent or production design

These are requirements to resolve, not an implicit selection of an implementation:

- A separately approved serialization/locking contract covering all processes that can reach the journal, including crash recovery, stale lock ownership, and lock-file or OS-specific semantics.
- A transaction protocol that rejects stale snapshots rather than allowing last-writer-wins replacement.
- A durable, monotonic journal generation / sequence transition checked atomically as part of commit.
- Independent freshness evidence for coordinated rollback; a local sequence number or checksum alone is not an external anti-rollback anchor.
- Explicit policy for journal path ownership, parent-directory permissions, symlinked parent components, backup/restore, filesystem support, and Windows durability.
- A migration and recovery plan that prevents an old or partially migrated journal from silently reauthorizing signing.
- Integration review proving that the production consensus path cannot request a signature before the durable reservation and recovery gate have completed.

## Additional source-level observations

- The 1 MiB size check is based on the pre-open `lstat` result. The code verifies the opened file identity, which is valuable, but does not re-check the opened descriptor's size before reading. If another process with write access can modify the same inode in place during initialization, the read-size limit is not a hard bound. The deployment threat model and descriptor-size check must be addressed before treating this as hostile-input hardening.
- The adapter validates snapshot structure through the reference model, but it does not authenticate the snapshot. A party able to replace the journal can construct a structurally valid older snapshot; this is not solved by JSON validation, atomic rename, or local fsync.
- The model persists request digests and lifecycle metadata, not complete canonical proposal bytes, block bytes, polka certificates, or the signature. It cannot independently reconstruct or verify the real signing request after restart.
- Directory fsync is skipped on Windows and filesystem/power-loss guarantees remain platform-dependent. This is documented in PR #152 and remains a deployment blocker.
- No local test execution is claimed in this review. The four GitHub Actions workflows on the reviewed PR #152 head passed; those checks do not prove multi-process safety or power-loss correctness.

## Acceptance criteria for a future concurrency implementation

- A deterministic test starts two independent adapter instances against one journal and proves that two different reservations for the same signing slot cannot both return success.
- A deterministic test proves that concurrent reservations for distinct slots cannot silently lose either committed record.
- Crash injection at every commit boundary proves recovery yields either the prior committed state or the new committed state, never an acknowledged-but-lost reservation.
- Lock-owner crash/restart, stale lock, process termination, and supported-filesystem behavior are tested on every supported deployment platform.
- A stale generation is rejected before any signer interaction.
- Independent anti-rollback freshness and quorum policy are separately specified and approved; this review does not choose witness identities, quorum size, or trust model.

## Safety boundary

This review changes no runtime code, signer behavior, consensus rules, key material, validator registry, Genesis, Testnet/Mainnet configuration, or economic parameters. PR #152 remains a draft prototype and must not be merged or deployed as a production signing control. Its prerequisite PRs remain stacked and unmerged.
