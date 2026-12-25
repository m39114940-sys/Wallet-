# SNN fee-revenue sensitivity simulation v1

Date: 2026-12-21. This is a deterministic arithmetic sensitivity model, not a forecast.

Assumptions: 365 days; fee split 97/2/1; founder variable reward 0.0001 SNN per 1,000 eligible finalized transactions, paid only from operations revenue; no reserve, deficit reimbursement, debt or top-up issuance. Current ledger precision is six decimals.

| Transactions/day | Fee/tx SNN | Annual fees | Validators 97% | Burn 2% | Operations 1% |
|---:|---:|---:|---:|---:|---:|
| 100 | 0.000001 | 0.0365 | 0.035405 | 0.000730 | 0.000365 |
| 100 | 0.0001 | 3.65 | 3.5405 | 0.073 | 0.0365 |
| 100 | 0.001 | 36.5 | 35.405 | 0.73 | 0.365 |
| 10,000 | 0.000001 | 3.65 | 3.5405 | 0.073 | 0.0365 |
| 10,000 | 0.0001 | 365 | 354.05 | 7.3 | 3.65 |
| 10,000 | 0.001 | 3,650 | 3,540.5 | 73 | 36.5 |
| 1,000,000 | 0.000001 | 365 | 354.05 | 7.3 | 3.65 |
| 1,000,000 | 0.0001 | 36,500 | 35,405 | 730 | 365 |
| 1,000,000 | 0.001 | 365,000 | 354,050 | 7,300 | 3,650 |

## Critical low-volume case

At 100 transactions/day and 0.0001 SNN average fee, annual fees total 3.65 SNN; the entire validator pool is only 3.5405 SNN/year before sharing among all validators. The fee-only model is therefore not proven sustainable.

At 100 transactions/day and 0.000001 SNN fee, the annual operations pool is 0.000365 SNN. The founder variable reward nominally due for 36 complete batches is 0.0036 SNN; only 0.000365 can be paid and the rest is forfeited under the no-debt rule.

## Validator break-even ceiling

At 100 transactions/day and 0.0001 SNN per transaction, validator pool is 3.5405 SNN/year. Maximum fully funded rate:
- 100 work units/day: 0.000097 SNN/unit;
- 1,000 work units/day: 0.000009 SNN/unit (integer smallest-unit rounding may make displayed value slightly conservative);
- 10,000 work units/day: 0.000000 SNN/unit at six-decimal precision.

These are budget ceilings, not recommended reward rates. Real task volume, validator count, costs and minimum representable unit must be measured.

## Verdict

Fee arithmetic can conserve supply exactly, but economic sustainability is not established. Mandatory validation and consensus cannot be skipped because fees are low; the network must halt safely if quorum is unavailable. Miner subsidy cannot be forecast until its schedule is chosen.
