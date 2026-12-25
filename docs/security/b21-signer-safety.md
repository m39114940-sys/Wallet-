# B21 — Signer safety and state equivalence after outage (P0 follow-up)

## Invariants

- A validator signs at most one payload per `(chainId, signer identity, height, round/kind)`.
- A second, different payload for the same slot is refused with a typed error.
- Signing at a height at or below the durable high-water is refused.
- The high-water advances durably before the signature is released.
- Restoring an older snapshot or storage copy cannot lower the high-water.
- If restored state is older than the external anchor (B15), signing stays disabled until reconciliation.

## Signing paths and journal use

| Path | File | Uses durable journal |
|---|---|---|
| Block proposal | `chain/consensus.js` `Consensus.propose()` | `ConsensusSafetyStore.recordProposal()` + `WitnessHighWaterStore.record()` before `signValidatorMessage()` |
| Prevote | `chain/consensus.js` `Consensus.vote()` | `ConsensusSafetyStore.recordVote()` + `WitnessHighWaterStore.record()` before signing |
| Precommit | `chain/consensus.js` `Consensus.vote()` | same as prevote |
| Witness receipt | `node/witness-v2-signing-gate.js` | `ValidatorSignerJournal.sign()` |
| Remote signer | `node/signer-cli.js` | `ValidatorSignerJournal` (when configured) |

All consensus signing paths call the durable safety store before the signer. No path signs without it.

## High-water rules

- `WitnessHighWaterStore` stores `(height, round, kind)` with a monotonic anchor.
- `ConsensusSafetyStore` keeps the highest durable round across votes and proposals.
- A repeat of the same slot is allowed; a lower slot is refused.
- Crash between intent and signature leaves the intent durable, so a lower slot can never be signed later.

## Anchor coverage

- The B15 external anchor records `(height, hash)`. Restored state below it is refused with a typed error.
- The witness high-water sidecar is the local monotonic anchor for signing slots.

## Recovery behavior

- Crash during block commit: atomic store helpers leave the previous state; the node reloads the last complete block.
- Crash during finality update: the finality file is restored from its backup or the node halts.
- Corruption is detected on load; the node halts and reports through health metrics and an operator-facing error.
- Two nodes from the same genesis converge on state root, tip, and checkpoint after reconnect.
## Test coverage

| Invariant | Test |
|---|---|
| conflicting proposal at same height/round refused before signing | `tests/b21-signer-safety-state-equivalence.test.js` "B21: real Consensus.propose refuses a conflicting proposal before signing" |
| conflicting prevote at same height/round refused before signing | "B21: real Consensus.vote refuses a conflicting prevote before signing" |
| conflicting vote at same height/round refused | "B21: consensus safety refuses conflicting vote at same height and round" |
| round regression refused | "B21: consensus safety refuses round regression" |
| rollback of restored signing state refused | "B21: rollback of signing state is refused after restoring an older data directory" |
| state equivalence after restart and sync | "B21: state equivalence after restart and sync" |
| two real nodes finalize and refuse conflicting signature | "B21: two real nodes finalize and refuse conflicting signature" |
| crash during block commit leaves full or none | "B21: crash during block commit leaves full or none, state root matches block index" |
| crash during finality update leaves previous or new value | "B21: crash during finality update leaves previous or new value, never between" |
| corruption on load halts node with metrics | "B21: corruption on load halts node and appears in metrics with code" |

Real signing paths refuse safety conflicts before the signer runs and surface them as `STORAGE_FAULT` (the original safety code is retained on `node.storageFault.code`); the node fail-stops.
