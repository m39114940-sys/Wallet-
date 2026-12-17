# Mining replay journal: safe checkpoint and compaction design

**Status:** design proposal; not implemented and not enabled.
**Scope:** node-local external-mining replay journal only. This does not create a distributed replay barrier.

## 1. Current behavior and reason compaction is blocked

`DurableMiningSubmissionStore` currently stores one append-only record per accepted job in `mining-submissions/`. `RecordLog` assigns a global sequence number and links every entry to the previous entry hash. On open it verifies the complete sequence and hash chain. The store fails closed at its configured capacity.

Deleting old segment files would break the sequence/hash-chain verification. Rebuilding a shorter log from remaining entries would also erase evidence that an earlier job was consumed. A plain expiry timestamp is not sufficient: after restart, a wall clock moved backwards could make an expired job appear valid again.

Therefore no automatic deletion, truncation, or segment rotation is safe until a durable checkpoint protocol is implemented and tested.

## 2. Security invariants

1. A job accepted before a crash must remain marked consumed after recovery.
2. A job may be removed from the active replay index only when its expiry is at or below a durable time high-water mark.
3. The effective time must never decrease across process restarts. If the operating-system clock is behind the persisted high-water mark beyond the configured tolerance, mining acceptance must fail closed.
4. Compaction must preserve a cryptographic commitment to the previous journal history and its terminal sequence number.
5. Recovery must select either the complete old generation or the complete new generation. It must never combine partial generations.
6. Corrupt, ambiguous, missing, or mismatched checkpoint metadata must stop mining acceptance; it must not trigger a best-effort empty journal.
7. The checkpoint is local to one node and protected by the existing exclusive `StorageLock`. It is not a network-wide or consensus-wide guarantee.

## 3. Proposed record model

Add versioned journal record types; do not reinterpret existing version-1 records:

- `consume-v1`: { sequence, jobId, submissionId, expiresAt }
- `clock-v1`: { observedWallTime, effectiveTime }
- `checkpoint-v1`: { generation, throughSequence, previousTerminalHash, highWaterTime, activeEntriesDigest, checkpointDigest }

The exact canonical serialization and domain-separated digest format must be fixed before implementation. All numeric fields must be safe integers; hashes must be lowercase 32-byte hex strings. Unknown versions and fields are rejected.

The high-water mark is monotonic:
`effectiveTime = max(previousHighWaterTime, observedWallTime)`.
If `observedWallTime + allowedRollbackTolerance < previousHighWaterTime`, set a persistent clock-fault state and refuse new mining submissions. Do not silently clamp a large rollback and continue accepting work.

Persist the time watermark at startup and before any operation whose expiry decision depends on time. The implementation must batch only if it can prove a crash cannot roll back the effective time used for an acceptance decision.

## 4. Safe checkpoint procedure

Use two journal generations and an atomic manifest pointer. Do not overwrite the only valid generation in place.

1. Acquire and continuously verify the existing exclusive node storage lock.
2. Verify the entire current journal and derive its terminal sequence/hash and high-water time.
3. Build a deterministic snapshot containing only entries whose `expiresAt > highWaterTime`, sorted by job ID. Include the prior terminal sequence/hash and the digest of the canonical active-entry set.
4. Write the new generation into a fresh temporary directory on the same filesystem. Fsync every file and the temporary directory.
5. Re-open and fully verify the new generation independently. Verify that every unexpired consumed job is present and that its digest matches the snapshot.
6. Write a versioned manifest to a temporary file. It must identify the new generation, snapshot digest, prior terminal sequence/hash, and high-water time. Fsync the file.
7. Atomically rename the manifest into place, then fsync its parent directory. This rename is the only commit point.
8. Re-open through the normal recovery path and verify that the selected generation is the new one.
9. Only after successful recovery may the old generation be deleted. Deletion is best-effort cleanup; a leftover old generation is harmless and must not be selected over a valid committed manifest.

If the process crashes before step 7, recovery must use the old manifest/generation. If it crashes after step 7, recovery must use the new generation. If the manifest or referenced generation is corrupt, stop closed and require operator recovery; never silently initialize an empty store.

## 5. Recovery rules

- No manifest and only legacy version-1 segments: open using the existing version-1 verifier; do not auto-compact during migration.
- Valid manifest plus matching generation: verify generation digest, terminal anchor, sequence continuity, active entries, and high-water time; then open.
- Temporary generation without a committed manifest: ignore it as uncommitted debris after validating that the old generation remains intact.
- Manifest points to missing or invalid generation: fail closed.
- Multiple candidate manifests or unsupported schema versions: fail closed.
- Clock rollback beyond tolerance: persist a clock-fault marker if possible and refuse external mining acceptance until explicit operator recovery. Never delete the marker automatically.

## 6. Required tests before implementation can be accepted

Use deterministic temporary directories and injected filesystem fault points; avoid relying only on happy-path unit tests.

- Restart preserves all consumed, unexpired job IDs.
- Expired entries are compacted only against the persisted high-water mark.
- Reboot with the system clock moved backwards cannot resurrect an expired job.
- Crash/failure injected after every write, fsync, rename, and directory fsync selects exactly the old or new complete generation.
- Truncated snapshot, altered digest, missing generation, stale manifest, sequence rollback, and terminal-hash mismatch all fail closed.
- Repeated compaction is idempotent and does not increase the active replay set.
- Legacy version-1 journal opens unchanged and migration does not discard records.
- A lock replacement during checkpoint aborts before manifest commit.
- Disk-full and permission errors do not acknowledge a submission or publish a partial checkpoint.
- A large active set remains within bounded memory and startup time limits.

## 7. Rollout plan

Phase A — implement a read-only verifier for the proposed manifest/snapshot format and fault-injection tests.

Phase B — add dual-generation checkpoint writing behind an explicit disabled-by-default feature flag. Keep the legacy journal authoritative until the new generation has been reopened and verified.

Phase C — run shadow verification on Testnet data. Compare replay decisions from legacy and checkpointed views; do not delete legacy data.

Phase D — enable compaction only after crash-consistency tests, rollback tests, disk-full tests, and independent security review pass. Keep a documented rollback procedure.

## 8. Explicit non-goals

- No automatic deletion based only on wall-clock expiry.
- No trust in miner-provided timestamps.
- No distributed deduplication claim.
- No changes to block format, PoW target, consensus, Genesis, token supply, rewards, fees, validator policy, or Mainnet activation.
- No claim that a local hash chain alone prevents an attacker with full write access to the data directory from rewriting the entire history. Protecting against that threat requires an external trust anchor or hardware-backed key, which is a separate design decision.
