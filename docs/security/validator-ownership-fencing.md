# Validator ownership fencing

## Model

Each validator has one ownership record:

```json
{
  "validatorPublicKey": "<hex>",
  "ownerEpoch": 1,
  "activeSigningPublicKey": "<hex>",
  "previousSigningPublicKey": "<hex>",
  "changedAt": 100,
  "authoritySignatures": ["<hex signature>", "..."]
}
```

`ownerEpoch` is an integer that starts at 1 and increases by exactly 1 for every ownership transfer. Only `activeSigningPublicKey` may sign for the current epoch.

## Canonical transfer message

Every authority approval signs this exact byte string:

```
SNN-OWNER-TRANSFER-v1|<chainId>|<validatorPublicKey>|<newSigningPublicKey>|<newEpoch>
```

The signature is Ed25519 over the message bytes with no prehash. Verification uses `verifyText`.

## Transfer rule

`transferOwnership({ record, newSigningPublicKey, authorityApprovals, now })` creates a new record only when all of these hold:

- `newSigningPublicKey` is not the current active signing key.
- `newEpoch` is exactly `record.ownerEpoch + 1`.
- At least `threshold` approvals come from the configured independent authority set.
- Every approval verifies against the canonical message.
- No authority appears twice.
- No approval comes from an authority outside the configured set.
- The configured authority set and the threshold are caller inputs. A missing set, a missing threshold, or a threshold above the set size fails closed (`OWNERSHIP_TRANSFER_INVALID_AUTHORITIES` / `OWNERSHIP_TRANSFER_INVALID_THRESHOLD`). Approvals never define the set they are checked against.

A transfer returns a new record. It does not mutate the old record.

## Signing gate

`assertSigningAllowed({ record, signingPublicKey, epoch })` throws:

- `SIGNING_KEY_RETIRED` when `signingPublicKey` is not `record.activeSigningPublicKey`.
- `OWNER_EPOCH_STALE` when `epoch` does not equal `record.ownerEpoch`, including a higher witnessed epoch.

The check must run before every signature.

## Rollback resistance

The witness stores the highest owner epoch it has observed. A stale local record, restored backup, or old signer instance cannot authorize signing when its epoch is below the witness high-water mark. Missing witness state or missing approvals fail closed: no signature is produced.
