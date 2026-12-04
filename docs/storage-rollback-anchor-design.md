# Storage rollback anchor: design and safety requirements

Status: design only; no runtime behavior changed.

## 1. Problem confirmed in the current implementation

`RecordLog` verifies sequence numbers and a hash chain from the first record to the last record that is present. This detects edits, interior deletion, and reordering. It cannot detect removal of one or more complete records from the end: the remaining prefix is still a valid hash chain.

`ChainNode.init()` currently opens `blocks-log`, reads all records, and replays them. `recoverBlockLog()` verifies candidate and backup directories by validating their log and replaying the chain. Neither operation has an independently persisted expected tip height/hash.

Therefore, a complete old prefix can be internally valid and still represent rollback.

## 2. Goals and non-goals

Goals:
- Detect a log whose tip is older than the last durably acknowledged tip.
- Fail closed when the anchor is missing, malformed, inconsistent, or cannot be safely reconciled.
- Preserve the current verified log or backup across every reorganization crash point.
- Make each durability boundary explicit and testable.
- Keep this change storage-local; do not alter consensus, Genesis, transaction formats, or block validity rules.

Non-goals:
- A local anchor does not protect against an attacker restoring the entire data directory (log and anchor) from the same old snapshot.
- This design does not replace independent backups, external monotonic storage, or a trusted remote checkpoint.
- It does not make an invalid or unavailable consensus protocol safe.

## 3. Proposed anchor record

Use a dedicated, versioned file adjacent to the log directory, for example `blocks-log.anchor.json`. Its canonical payload should include:
- schema version;
- chain ID;
- committed block height;
- committed block hash;
- log record count (must equal height + 1 when the log includes genesis);
- an integrity checksum over the canonical payload.

The checksum detects accidental corruption, not a malicious rewrite by an attacker who can rewrite both files. The anchor must be written through an exclusive unpredictable sibling temp file, fully written, fsynced, closed, atomically renamed, then the parent data directory fsynced. Reject symlinks and non-regular anchor files using the same no-follow and file-identity discipline already used for sensitive storage files.

The anchor is not a consensus certificate. The block itself must still pass the existing full replay and certificate validation.

## 4. Append ordering

For each newly committed block:
1. Append the block record and fsync the log segment (existing RecordLog durability boundary).
2. Atomically write and durably install the matching anchor.
3. Only after both steps succeed may the node publish the candidate chain in memory or continue consensus.

If step 2 fails after step 1, set the node's storage fault and stop. On restart, a log tip exactly one or more valid records ahead of the anchor may represent a crash between the two durability steps. Reconcile only after replaying the entire candidate chain and proving that the anchor's exact height/hash is an ancestor prefix of the candidate. Then advance the anchor durably before startup proceeds. Never accept a candidate behind the anchor.

This recovery rule must be bounded and explicit. If the candidate does not contain the anchored block at the anchored height, fail closed.

## 5. Reorganization ordering

A reorganization rewrites the log through the existing `.tmp` / `.old` directory protocol. The anchor must participate in the recovery decision:

1. Build and fsync the complete replacement log in `.tmp`.
2. Replay and validate the replacement before touching the active directory.
3. Move the old active directory to `.old` and fsync the parent directory.
4. Install the replacement as the active directory and fsync the parent directory.
5. Atomically install the anchor for the replacement tip and fsync the parent directory.
6. Reopen and verify the active log against the newly installed anchor.
7. Only then remove `.old` and fsync the parent directory.

Recovery must choose the only candidate whose complete replayed tip matches the durable anchor. During the crash window after installing the replacement but before installing its anchor, the old directory remains available and should match the old anchor. After the new anchor is durable, the replacement should match it. If no candidate matches, or more than one candidate is ambiguous under the protocol, preserve all files and fail closed.

The implementation must explicitly handle a crash after every rename, every directory fsync, anchor temp-file fsync, anchor rename, and backup cleanup.

## 6. First-time migration is a security boundary

An existing installation has no historical independent tip marker. Creating an anchor from whatever log happens to be present on first startup cannot prove that the log was not already truncated.

Do not silently claim rollback protection for legacy data. The implementation must choose and document an explicit migration policy before coding:
- safest default: require an operator-confirmed migration/bootstrap step after checking a trusted expected height/hash or trusted backup/checkpoint;
- alternatively, allow an explicitly acknowledged local bootstrap that records the current tip but clearly states it cannot detect rollback that occurred before bootstrap.

A missing anchor after migration must not silently trigger automatic reinitialization or automatic adoption of an arbitrary current tip. A malformed anchor must stop startup and preserve files.

## 7. Backup restore and threat model

Restoring an old backup containing both the log and its matching anchor is indistinguishable from a legitimate old state to a purely local implementation. To detect whole-directory rollback, add a separately administered monotonic trust source, such as:
- an operator-held checkpoint stored outside the node data directory;
- a remote trusted checkpoint service with authenticated updates;
- hardware-backed monotonic storage where available.

Do not represent a local checksum, a second file in the same directory, or a copied backup as protection against whole-directory rollback.

## 8. Required regression tests

RecordLog-level tests:
- remove the final complete record and confirm the anchor check rejects the shortened log;
- remove several complete tail records;
- replace the log with a valid earlier prefix;
- corrupt, truncate, replace, or symlink the anchor;
- verify wrong chain ID, height, count, and tip hash are rejected.

Node-level tests:
- crash after log fsync but before anchor installation;
- crash after anchor temp fsync but before rename;
- crash after anchor rename but before parent-directory fsync;
- crash after moving active log to `.old`;
- crash after installing replacement but before updating anchor;
- crash after updating anchor but before deleting `.old`;
- verify recovery selects the candidate matching the durable anchor;
- verify no candidate match causes fail-stop and preserves all candidate files;
- verify legacy migration requires the documented explicit policy;
- verify a whole-directory old snapshot is not claimed to be detectable without an external trust source.

Every test must assert both the resulting state and preservation/non-deletion of recovery files where applicable.

## 9. Acceptance gates before implementation is considered complete

- Migration policy approved and documented.
- Anchor format and canonicalization fixed.
- Atomic write helper reviewed for platform behavior.
- All crash-point tests pass.
- Existing storage/reorg/network tests pass.
- No changes to Genesis, consensus, or transaction compatibility.
- CI passes on the PR head.
- Independent review of the storage protocol completed before production use.
