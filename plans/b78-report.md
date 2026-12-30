# B78 — Node state snapshot (fast sync foundation)

## 1. Reproduction
- Baseline: main `d05b4d09` (B76 merged). Branch `b78-state-snapshot` cut from main.
- Observed: node startup rebuilds state by replaying all blocks; no verified snapshot import/export path existed despite the design document.

## 2. Root cause
- `docs/snapshot-trust-and-recovery-design.md` described a trusted snapshot envelope, but no implementation existed.
- There was no manifest, segmented export, hash verification, or atomic import path.

## 3. Limited fix
- Added `node/state-snapshot.js` with `exportStateSnapshot` and `importStateSnapshot` (plus aliases and a `StateSnapshot` class).
- Added manifest schema validation, contiguous segment ranges, per-segment SHA-256/size checks, Genesis identity checks, height/transaction count/timestamp checks, and recomputed state-root verification.
- Import writes `chain.json` atomically only after verification and keeps a pre-existing file as `.pre-snapshot`.
- Added `snapshot export` and `snapshot import` subcommands to `node/cli.js`.
- Updated `ChainNode` init to import an explicitly provided or locally present snapshot before loading the chain and to verify the replayed state root.
- Updated `docs/snapshot-trust-and-recovery-design.md` with the implemented behavior.

## 4. Related tests
- Added `tests/security/b78-state-snapshot.test.js` (5 tests).

## 5. Regression-prevention test
- Export then import on a new node preserves state root.
- Tampered manifest is rejected.
- Missing segment is rejected.
- Failed import leaves the previous chain usable.
- Snapshot from a different Genesis is rejected.

## 6. Security review
- Genesis hash and chain ID are bound.
- Segment hashes and sizes are checked.
- State root is recomputed after replay.
- Import is atomic and leaves the old file on failure.
- No consensus rules or Genesis were changed.

## 7. No feature breakage
- Existing chain files remain readable.
- Blocks without certificates are replayed without certificate verification, while blocks with certificates are still verified.

## 8. Documentation
- `docs/snapshot-trust-and-recovery-design.md`, this report, CHANGELOG.

## 9. Remaining work
- Peer-provided snapshot acceptance remains disabled pending the broader trust gates in the design document.