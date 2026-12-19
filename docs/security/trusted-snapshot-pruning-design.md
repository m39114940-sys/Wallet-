# Trusted snapshots and pruning — design proposal (review item 17)

**Status: design proposal only. Not implemented, not enabled, not consensus-approved.** Current sync still replays from Genesis using bounded pages. Nothing in this document changes node behaviour.

Related: [../snapshot-trust-and-recovery-design.md](../snapshot-trust-and-recovery-design.md) (earlier recovery design), [validator-journal-checkpoint-retention-design.md](validator-journal-checkpoint-retention-design.md) (signer-side retention, separate concern).

## 1. Problem

- A new node must currently download and replay every block from Genesis. Cost grows with chain length, and `MAX_SYNC_BLOCKS` / `MAX_SYNC_BYTES` in `node/node.js` only bound each round, not total catch-up time.
- Nodes cannot discard old block bodies or state, so storage grows without bound.
- Any shortcut that lets a node start from a snapshot is a trust decision: a forged snapshot can make a node accept a fake history. Snapshots therefore need authentication before they are used, and rollback protection so an old but valid snapshot cannot be replayed to erase recent state.

## 2. Requirements

1. A snapshot is accepted only if it is bound to a checkpoint the node already trusts. Trust anchors are Genesis plus an explicit, versioned checkpoint set. A snapshot's own claims are never sufficient.
2. The snapshot's state root must match the committed header chain. Verification must not trust the snapshot's data before the hash check.
3. Rollback protection: a node records the highest accepted checkpoint height and refuses any snapshot below it, including after restart.
4. Pruning never removes data needed to verify the trusted checkpoint or to serve blocks the node has promised to serve, and it never runs before the checkpoint is durably recorded.
5. Failure is fail-closed: a bad, missing or stale snapshot falls back to replay from Genesis, never to partial acceptance.
6. Adversarial sync tests are required before activation (see §6).

## 3. Owner-selected hybrid checkpoint direction (2026-12-19)

The owner selected a **hybrid trust model** for future checkpoint authentication. This is a policy direction only; it does not activate snapshot import, checkpoint signing, pruning, or consensus behavior.

The intended model has two separately administered trust domains:
- **Fixed trust domain:** a versioned, explicitly pinned set of checkpoint authorities distributed through a separately verified release/configuration channel.
- **Independent operator domain:** a separately enrolled set of independently operated witnesses, with identities and key custody distinct from the fixed trust domain.

A checkpoint is eligible only when it satisfies the approved threshold in **both** domains. The same operator, legal entity, infrastructure administrator, or signing key must not be counted in both domains. If independence cannot be demonstrated, the checkpoint must fail closed.

The owner has not selected signer identities, quorum numbers, membership-change rules, freshness limits, or emergency recovery thresholds. Those remain blockers; do not invent numeric values or treat this paragraph as a deployable policy.

## 4. Proposed shape (for review, not final)

| Element | Proposal |
|---|---|
| Checkpoint | `{height, blockHash, stateRoot, cumulativeWork, epoch}` signed by the trusted checkpoint set. |
| Trust set | Versioned list in the release, with an explicit upgrade path. Changing it is a governance step. |
| Snapshot manifest | Chunk list with per-chunk hashes, the checkpoint reference, and total size. Chunks are fetched in bounded pages. |
| Verification | Verify the signature over the checkpoint, then the chunk hashes, then rebuild the state root and compare it to the checkpoint. Only then import. |
| Storage | Local `checkpoint.json` written with fsync before any pruning. Highest-accepted height is monotonic. |
| Pruning | Keep headers from Genesis, keep bodies and state from the most recent N checkpoints, delete older bodies only after the newer checkpoint is durable. N is a policy parameter, not set here. |

## 5. Open decisions (owner / protocol review)

- Exact membership and threshold for each of the two hybrid trust domains, evidence of operator independence, key custody, rotation, revocation, and compromise recovery. Ties to items 19–20, which remain not implemented.
- Whether checkpoints are consensus-relevant. If they are, they need an activation height and a migration plan.
- Retention depth N, and whether archive nodes keep full history.
- Whether a fresh node may use a snapshot older than the latest checkpoint, and how it reconciles with peers who report higher heights.
- Interaction with the existing fork-choice rule in `chain/forkchoice.js`: a snapshot must never be treated as a competing fork.

## 6. What is explicitly not included

- No snapshot format, export command, or import path is implemented.
- No pruning code runs in any node.
- No claim of rollback protection exists today. The signer-side anti-rollback work is separate and still not implemented on the signing path (see [2026-12-10-remote-signer-20-point-audit.md](2026-12-10-remote-signer-20-point-audit.md)).

## 7. Gates before any activation

1. Protocol decision records for §4, reviewed and approved by the owner.
2. Implementation behind a feature flag that defaults to off; both hybrid trust domains must independently meet their approved thresholds.
3. Adversarial sync tests: forged snapshot, valid-but-old snapshot, truncated chunks, mismatched state root, checkpoint-set rollback, crash during import and during pruning.
4. Sustained multi-node test on realistic chain length (see item 18).
5. Independent security review (item 20).
