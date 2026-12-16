# Hybrid proof of possession — v1 (proposed, for review)

**Status:** proposed specification. Implemented as an isolated module (`node/hybrid-pop.js`, PR #321) with tests for every item in §6. **Not used by consensus, wallet, or signer code. Not activated.**
**Resolves:** the open item "Proof of possession" in `hybrid-validator-key-registry-proposal.md`.
**Depends on:** `hybrid-key-id-framing-v1.md` (key identifiers).

## 1. Purpose

Before a new Ed25519 + ML-DSA-65 pair becomes eligible for a validator, the validator must prove it controls both private keys. A registry entry without this proof must not be accepted. Proof for one key never counts as proof for the other.

## 2. Challenge

The challenge is one canonical byte string, signed by both private keys:

```
challenge = "SNN-HYBRID-POP-v1"        (ASCII, 17 bytes)
          || chainIdLen (2 bytes BE) || chainId (UTF-8)
          || validatorIdLen (2 bytes BE) || validatorId (UTF-8)
          || keyEpoch (8 bytes BE, unsigned)
          || activationHeight (8 bytes BE, unsigned)
          || retirementHeight (8 bytes BE; 0xFF repeated 8 times if none)
          || ed25519KeyId (32 bytes)
          || mldsa65KeyId (32 bytes)
          || registrationNonce (32 bytes)
```

Field rules:
- `chainId` and `validatorId` are the exact values in the registry record. They are length-prefixed, so no field can run into the next.
- `keyEpoch`, `activationHeight`, and `retirementHeight` match the registry entry exactly.
- `ed25519KeyId` and `mldsa65KeyId` are computed as in `hybrid-key-id-framing-v1.md`, never copied from the request alone.
- `registrationNonce` is 32 bytes supplied by the chain at the start of the registration. It prevents a proof captured on one attempt from being replayed in another.

## 3. Signing

- **Ed25519:** signs `challenge` directly, with no prehash.
- **ML-DSA-65:** signs `challenge` with the context string `SNN-HYBRID-POP-v1`.

The context string is different from the consensus context `SNN-CONSENSUS-HYBRID-v1`. A consensus vote signature therefore can never be accepted as a proof of possession, and the reverse also holds. Both signatures are required; they are stored together as one proof.

## 4. Verification

A verifier must:
1. Recompute both key identifiers from the supplied public keys (framing v1). Reject on mismatch.
2. Rebuild the challenge from the registry record and the chain's current `registrationNonce`. Never use a nonce supplied only by the proof submitter.
3. Verify the Ed25519 signature over the challenge.
4. Verify the ML-DSA-65 signature over the challenge with context `SNN-HYBRID-POP-v1`.
5. Accept only if both succeed. A failure of either is a rejection. There is no fallback to a single-signature proof.

## 5. Lifecycle

- The `registrationNonce` is consumed once. A registration that is not finalized before the nonce expires must restart with a new nonce.
- A proof is valid only for the registry record it was built from. Changing any field, including `retirementHeight`, invalidates it.
- Proofs are stored with the registry entry so that historical registrations can be audited. They are never deleted when a key is revoked.

## 6. Required tests before implementation is accepted

- Valid proof accepted.
- Ed25519 signature valid, ML-DSA-65 signature from another key: rejected.
- Proof signed with the consensus context instead of the PoP context: rejected.
- Each challenge field changed by one unit (epoch, height, chain, validator, nonce, key identifier): rejected.
- Replay of a proof with a previous nonce: rejected.
- Truncated or padded signature, or a key of the wrong length: rejected.
- Field boundary ambiguity: two different `(chainId, validatorId)` splits that concatenate to the same bytes must produce different challenges.

## 7. Open items

- Who pays the cost and submits the proof on-chain. This depends on the registry state design, which is not decided.
- The size of a stored proof is about 3.4 KB, mostly the ML-DSA-65 signature. Storage impact must be measured in T3.
