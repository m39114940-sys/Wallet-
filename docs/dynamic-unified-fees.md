# Dynamic Unified Fees (B104)

## Unified fee model
- Single module `node/dynamic-unified-fees.js` over `econ/fee-policy.js`.
- Send fee and execution fee computed independently and summed once.
- Dynamic send fee follows approved conditions: bounds, utilisation-only, no-retroactive.

## Refund
- Excess over actual execution cost is refunded to the user.
- On failed execution, only actual consumed cost is charged; remainder refunded.

## Burn
- 5% burn applied once via `splitBaseFee`; validators 90%, treasury 5%, burn 5%.

## Fairness
- Transactions ordered by arrival first; fee is tie-break only, so high-fee transactions cannot starve older ones.