# B26 — Distributed P2P Mining, Miner Identity and Reward Safety

## What the distributed path does
- Mining jobs and shares travel over the real P2P transport (`node/hybrid-mining-transport.js`).
- Each node verifies work locally. No node trusts another node's verdict.
- Job ids are derived from chain id, genesis hash, chain head and worker key.
- Nonce ranges are allocated per miner and overlap is refused.
- Miner identity is registered and shares are signature-checked.
- Device eligibility is checked before mining through an adapter interface.
- Rewards are credited at most once per share, including across restart and duplicate forwarding.

## Refusal codes
- `HYBRID_TRANSPORT_BAD_MINER`, `HYBRID_TRANSPORT_TOO_MANY_JOBS`
- `HYBRID_TRANSPORT_DUPLICATE_JOB`
- `HYBRID_TRANSPORT_UNKNOWN_JOB`, `HYBRID_TRANSPORT_WRONG_CHAIN`, `HYBRID_TRANSPORT_WRONG_GENESIS`, `HYBRID_TRANSPORT_STALE_HEAD`
- `HYBRID_TRANSPORT_EXPIRED_LEASE`, `HYBRID_TRANSPORT_NONCE_OUT_OF_RANGE`
- `HYBRID_TRANSPORT_EXCESS_UNITS`
- `HYBRID_TRANSPORT_REPLAYED_SHARE`
- `HYBRID_TRANSPORT_WRONG_KEY`, `HYBRID_TRANSPORT_SIGNATURE_REQUIRED`
- `MINING_DEVICE_BELOW_POLICY_FLOOR`, `MINING_DEVICE_POLICY_INVALID`

## Reward invariants and enforcement
- A share is paid once: enforced by the submission store and `job.used`.
- A reward cannot exceed work: enforced by `claimedUnits <= unitsLimit`.
- Forged miner identity is refused: enforced by registered-key/signature checks.
- Work is verified locally: enforced by `verifyMiningSubmission` and PoW checks.

## Still open
- Real Android device adapters.
- Real device fleet validation.
