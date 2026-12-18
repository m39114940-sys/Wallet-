# PoW header commitment v2 (proposal, inactive)

**Status:** implemented behind an activation gate. Not reached from block validation.
**Module:** `chain/pow-commitment-v2.js`. **Tests:** `tests/pow-commitment-v2.test.js`.
**Reference:** issue #310.

## The gap

The v1 commitment in `chain/pow.js` binds chain id, height, parent hash, Merkle root, timestamp,
target and nonce. It does not bind `evidenceRoot`, `stateRoot` or the EVM transaction list, so work
found for one candidate remains valid when those change. A miner holding a valid nonce could have
that nonce reused against a different evidence set or a different state root, and two nodes could
accept different block contents under the same proof.

## What v2 commits to

Every consensus-relevant field, under `snn-pow-v2` with an explicit version, through canonical
JSON so field boundaries are unambiguous whatever the chain id contains:

- `chainId`, `height`, `prevHash`, `merkleRoot`, `evidenceRoot`, `timestamp`, `target`, `nonce`
- `stateRoot` and `evmTxsRoot` when present, plus a presence map, so an absent optional field
  cannot later be turned into a present one without changing the hash.

The field set is closed. A missing field, an unknown field, an inherited field or an accessor-backed
field is refused rather than ignored, which removes the "extra field is silently dropped" class of
malleability.

## Target

The target is always taken from the caller's chain rules, never from the header. A header stating a
different target is a hard rejection, and the retarget function itself is unchanged: difficulty still
comes from chain history only.

## Activation

`POW_V2_ACTIVATION` is `"inactive"` and `validateWorkV2` refuses to run while it is. Activating it
requires a reviewed protocol upgrade that also states the activation height, the mining-job version
that references the new commitment, and the compatibility window for existing blocks. Until then:

- `chain/core.js` keeps importing `pow.js`, so v1 validation, existing blocks and Genesis are
  untouched.
- No mining job, wallet, RPC or consensus path references this module.
- The existing consensus and activation-guard tests keep passing unchanged.

## Test coverage

- Changing any committed field changes the preimage, the hash and the digest.
- An absent optional field cannot be swapped for a present one, including a zeroed root.
- Missing, unknown, inherited and accessor-backed fields are refused.
- Malformed values (negative height, short hash, zero timestamp, out-of-range target, fractional
  nonce, empty chain id) are refused before hashing.
- The preimage is deterministic and independent of property order.
- The activation gate refuses validation while inactive.

## Still required before activation

1. The reviewed upgrade decision, with activation height and rollback plan.
2. Wiring `buildBlock`, validation, the mining job contract and the external provider to the new
   commitment in the same change, so no path validates one version and produces another.
3. Fork, reorg and replay tests on a multi-node Testnet with both versions present.
4. A measured cost check, since the preimage now carries two more hashes per block.
