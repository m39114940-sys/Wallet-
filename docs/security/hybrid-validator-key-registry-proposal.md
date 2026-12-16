# Hybrid Validator Key Authorization Registry — Proposal

Status: design proposal only; not consensus policy and not activated.

## Objective

Bind the two public keys carried by a hybrid validator signature envelope to one authorized validator identity, one chain, and one finalized key epoch. A valid signature pair alone is insufficient: the keys must also be authorized by the validator-set state that applies to the vote.

## Registry record

A future versioned registry entry should contain:

- `chainId`: exact chain identity; never inferred from network name.
- `validatorId`: stable validator identity from the consensus validator set.
- `keyEpoch`: monotonically increasing unsigned epoch for this validator.
- `ed25519KeyId` and `mldsa65KeyId`: fingerprints of canonical public-key encodings.
- `activationHeight`: first height at which the pair may authorize votes.
- `retirementHeight`: optional exclusive end height.
- `status`: pending, active, retired, or revoked.
- `registryVersion`: schema/version identifier.

The registry must preserve historical entries. Revocation must not erase the old key record or make historical block verification impossible.

## Key identifier construction

Do not treat a checksum stored in the envelope as proof of authorization. The registry must independently calculate the key identifier from the exact canonical public key bytes.

A candidate future identifier format is:

`SHA-256("SNN-HYBRID-KEY-ID-v1" || suite-tag || length || canonical-public-key)`

The exact byte framing and canonical public-key representation require a separate reviewed specification. The current Stage 3 helper uses SHA-256 over raw public-key bytes only; it is a prototype and is not this proposed registry format.

## Proof of possession

Before a new key pair becomes eligible, require proof that the validator controls both proposed private keys. The proof challenge should bind:

- chain ID and validator ID;
- proposed key epoch and activation height;
- both proposed key identifiers;
- a dedicated proof-of-possession domain.

Both Ed25519 and ML-DSA-65 proofs must verify. A proof for one key cannot stand in for the other.

## Rotation

Normal rotation should be a two-sided authorization:

1. The currently active Ed25519 + ML-DSA-65 pair authorizes the exact replacement record.
2. The proposed Ed25519 + ML-DSA-65 pair proves possession of both new private keys.
3. The transition is committed to finalized registry state.
4. The new pair becomes active only at a future activation height after the transition is finalized.
5. The old pair remains valid for historical verification through its defined retirement boundary.

No vote may be accepted using a pending key, a retired key outside its validity interval, or a key pair assembled from different epochs.

## Emergency revocation

If a key is suspected compromised or the old pair is unavailable, rotation must not silently fall back to a single signature. A separately governed, threshold-authorized emergency procedure may revoke a key pair and pause the validator or finality while recovery is reviewed. Threshold, authority, delay, and recovery procedure remain open governance decisions.

## Consensus verification order

For a candidate vote at height H:

1. Parse and validate the canonical envelope.
2. Resolve the validator identity from the consensus validator set.
3. Resolve the registry entry from the finalized registry state applicable to H.
4. Require chain ID, validator ID, key epoch, both key identifiers, and validity interval to match exactly.
5. Verify both signatures over the exact canonical payload bytes.
6. Consult the anti-equivocation signer journal / witness before signing or accepting a local signing request.
7. Reject the vote if any lookup is ambiguous, stale, missing, revoked, unsupported, or fails verification.

Registry state must be derived from finalized consensus state, not a mutable local cache or an unfinalized update included in the same proposal.

## Fail-safe invariants

- No Ed25519-only or ML-DSA-only downgrade.
- No fallback to a previous key epoch after a failed current-key verification.
- No accepting a key because its fingerprint matches an envelope field alone.
- No silent auto-migration of legacy validator records.
- No deletion of historical key epochs or revocation evidence.
- Missing or inconsistent registry state rejects the vote and may halt finality rather than guess.
- Key rotation never resets the validator's anti-equivocation height/round locks.

## Open decisions requiring review

- Exact canonical public-key representation and key-ID framing.
- Whether validator IDs can ever change, and whether key IDs may be shared between validators.
- Rotation delay and activation-height policy.
- Emergency revocation authority and threshold.
- Registry storage/state-root format and migration plan.
- How to bind key epochs to validator-set weight changes.
- Audit log / witness design for key rollback and signer-state rollback.
- Compatibility with existing Testnet validators and recovery from lost keys.

## Scope boundary

This proposal adds no runtime code and changes no consensus rules, Genesis, validator membership, Testnet, Mainnet, or economics. It must receive explicit design approval, independent review, and a separate implementation plan before any activation.

## Implementation snapshot: isolated authorization check (not activated)

`node/hybrid-key-registry.js` implements, as a pure function over a caller-supplied registry snapshot:

- strict validation of each registry entry (exact fields, hex key identifiers, unsigned heights and epochs, half-open retirement interval, supported `registryVersion`); any malformed entry makes the snapshot untrusted;
- selection of exactly one entry for `(chainId, validatorId, keyEpoch)`; duplicates are rejected as ambiguous;
- rejection of an Ed25519 identifier and an ML-DSA-65 identifier that come from different entries or epochs;
- rejection of `pending` and `revoked` keys, and of `active` or `retired` keys outside `[activationHeight, retirementHeight)`.

Tests live in `tests/hybrid-key-registry.test.js`. The module is listed in the production-isolation guard in `tests/pqc-activation-guard.test.js`, so no production entry point may import it.

Still open, and intentionally not implemented here: the key-identifier framing from the derivation section, proof-of-possession verification, finalized-state lookup for the height, validator-set authorization, emergency revocation, and the registry storage/state-root format. None of these may be treated as complete until its open decision above is closed and independently reviewed.
