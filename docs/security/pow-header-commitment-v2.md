# PoW header commitment v2 (isolated)

Status: implemented as an isolated module (`chain/pow-header-v2.js`) with tests. **Not wired into block building, validation, or mining. Not active on any network.** Activation needs a protocol upgrade decision.

## Problem

Version 1 (`chain/pow.js`, domain `snn-pow-v1`) commits to chain id, height, parent hash, Merkle root, timestamp, target and nonce. Block fields `evidenceRoot`, `evmTxs` and `stateRoot` are outside the preimage, so proof-of-work can stay valid after those fields change.

## Design (v2)

- Domain `snn-pow-v2`, so a v1 proof is never a v2 proof.
- Exactly ten fields: `chainId`, `height`, `parentHash`, `txRoot`, `evidenceRoot`, `evmTxsRoot`, `stateRoot`, `timestamp`, `target`, `nonce`.
- Roots are passed in already computed: `txRoot` (existing Merkle root), `evidenceRoot`, `evmTxsRoot`, `stateRoot`. The module does not build them.
- `stateRoot` must be present: a lowercase 64-hex string, or `null` for chains that carry no state root.
- Missing and unknown fields are rejected. Malformed values are rejected with `POW_V2_BAD_FIELD`.
- Canonical JSON encoding; target written as lowercase hex.
- Hash: double SHA-256, read as a big-endian integer, as in v1.
- `validateWorkV2` takes the expected target from the caller. That value must come from chain history (`expectedTarget` in `chain/core.js`). A header that names a different target is rejected.
- `jobCommitmentV2` is a SHA-256 job id over the same fields except `nonce`, domain `snn-pow-v2-job`. A future external miner protocol should accept only this id plus a nonce, then rebuild and re-check the header locally. The node does not issue these jobs yet.

## Tests

`tests/pow-header-v2.test.js`:
- each of the ten fields changes the preimage and the hash;
- work mined for a block is rejected after its evidence, EVM or state root changes;
- v1 and v2 preimages differ;
- missing, unknown and malformed fields are rejected;
- wrong chain and wrong target return the same codes as v1;
- the job id is stable across nonce search and changes when evidence, EVM or state roots change.

## Not done here (remaining P0 work)

- Wiring target derivation: the helper already exists on v1 (`expectedTarget`); v2 is not called from block validation.
- Issuing and accepting mining jobs on the node. The job id exists; the transport does not.
- Reorg and restart tests on the full chain.
- Compatibility of existing blocks and Genesis under an upgrade rule.
- Upgrade activation decision.
