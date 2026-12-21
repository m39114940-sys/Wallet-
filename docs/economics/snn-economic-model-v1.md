# SmartNode SNN economic model v1 — simulation only

Status: consolidated model for documentation and simulation. Not activated in consensus, Genesis, Testnet, Mainnet, wallet or settlement code.

## Carried-forward decisions

| Item | Working rule | Status |
|---|---|---|
| Supply ceiling | 100,000,000 SNN | Full allocation schedule unresolved |
| Founder fixed allocation | 1,000,000 SNN from Genesis, within ceiling; 4-year vesting, max 250,000/year | Simulation only |
| Founder variable reward | 0.0001 SNN per 1,000 eligible finalized transactions | Separate; paid only from available 1% operations pool |
| Block subsidy | 100% to miner | Amount and halving schedule unresolved |
| Validator funding | Fixed predetermined rate per objectively verified work unit | Unit definition and rate unresolved |
| Fee split | 97% validators / 2% burn / 1% operations | Simulation only |
| Security reserve and deficit reimbursement | None | Explicitly removed |
| Issuance to cover shortfall | None; no debt or top-up | Required invariant |

This proposed model supersedes older exploratory 85/10/5 and reserve-based simulations as a design choice only. Existing optional runtime economics code still uses a different 85/10/5 schema and a supplementary issuance pool. Do not treat runtime code as implementing this model.

## Settlement order\n\n**Explicit modeling assumption:** the simulator treats unpaid founder variable rewards as not carried forward and not recorded as debt. Whether the unpaid portion is forfeited or eligibility is deferred requires the owner's explicit confirmation before any implementation.

1. Sum eligible transaction fees in integer smallest units per epoch.
2. Burn floor(total fees × 2%).
3. Allocate floor(total fees × 1%) to operations.
4. Allocate exact remainder to validator pool, preserving fee conservation and assigning integer rounding remainder deterministically to validators.
5. Pay founder variable reward from operations only: 0.0001 SNN per complete 1,000 eligible finalized transactions. If insufficient, pay no more than available funds. The simulation does not create debt or a future liability; whether unpaid eligibility is forfeited or deferred is an unresolved owner decision.
6. Pay fixed validator work rewards only up to available validator pool. No deficit, debt, or new issuance.
7. Keep remaining operations funds under separately approved spending controls.

Aggregate fees before splitting; do not round each tiny transaction separately.

## Miner and validator separation

A valid PoW result proves work for a candidate block; it does not grant validator authority. Miner subsidy is a separate, versioned block entitlement bound to the accepted work and payout identity. Validator rewards use unique work receipts for consensus or assigned audit work. Duplicate signatures or repeated submissions never earn twice.

The block subsidy amount, miner emission budget, halving interval and final issuance height remain open. No amount is invented.

## Fee policy

Use resource-based fees, not a percentage of transferred value:

fee = clamp(minFee, resourceUnits × unitPrice × congestionMultiplier, maxFee)

All inputs, integer rounding and congestion bounds must be deterministic and versioned. Resource units may include bytes, signature checks, execution/gas and state writes. A large and small transfer with equal resource footprint pay equal fees. Display fee before signing; reject if amount plus fee exceeds balance. Rate limits and resource quotas remain necessary because tiny fees alone do not stop spam.

## Critical precision conflict

The current ledger uses micro-SNN (6 decimal places). Therefore 0.000000001 SNN is not representable in current arithmetic. It cannot be enabled by changing a display parameter.

Options:
- Retain six decimals and minimum fee at least 0.000001 SNN; or
- Propose a separately versioned 18-decimal transaction/asset format with canonical serialization, wallet/RPC changes, migration, replay protection and cross-version tests.

This document does not silently change precision.

## Supply accounting

**Proposed supply invariant pending owner confirmation:** use a cumulative lifetime issuance ceiling of 100,000,000 SNN. The 1,000,000 SNN founder allocation is inside that ceiling, not additional. Burn would not reopen issuance capacity. All Genesis allocations, miner subsidies and founder vesting count toward cumulative issuance. No reserve, deficit debt or automatic issuance is permitted.

## Decisions still requiring owner confirmation\n\n- Whether unpaid founder variable reward eligibility is forfeited or deferred (no debt/top-up either way).\n- Whether the 100 million cap is cumulative lifetime issuance or circulating-supply cap after burns.\n- Whether resource-based fees replace the earlier percentage-fee suggestion.\n\n## Launch parameters still missing

- Exact Genesis allocations summing to 100 million.
- Miner initial subsidy, halving interval and final issuance height.
- Validator work-unit taxonomy, evidence format and SNN rate per unit.
- Fee resource formula, minimum, unit price, maximum and congestion bounds.
- Minimum stake, unbonding delay, slashing and appeals.
- Operations-account custody and governance.
- Confirmed rule for unpaid founder variable reward.
- Precision decision: six decimals or versioned 18-decimal migration.

Until these values are resolved, the model is structurally specified but not numerically launch-final. No Genesis or runtime economics change is authorized.
