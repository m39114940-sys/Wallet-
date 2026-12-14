# Validator fee sustainability and reserve protocol (reference v1)

## Status and safety boundary

This document and econ/fee-sustainability.js define a deterministic accounting reference only. They are not connected to block execution, the V3 state root, the live fee path, Genesis, Testnet, Mainnet, wallet balances, or production payouts. No policy percentages below are approved defaults. The module cannot mint or transfer SNN.

A production integration must be a separately reviewed consensus change: all nodes must derive the same fee batch, reward authorization, reserve balance, burn, and validator payouts from finalized block data, then commit them atomically in one state transition and the state root.

## Problem statement

A transaction's transfer value is not the validator's service cost. A transfer of 0.0001 SNN does not imply that validators should receive a reward proportional to 0.0001 SNN; nor can one such transaction fund a 10 SNN reward. Validator compensation is a period/block duty budget, while user fees are a low, predictable contribution to network operation.

The protocol separates: (1) transaction fee income, a small deterministic fee per included user transaction, not a percentage of transfer value; (2) an authorized validator reward budget, sourced only from approved issuance/emission or a funded reward account; (3) a sustainability reserve, receiving a configured fee share and a disclosed contribution withheld from gross validator rewards; (4) burn, receiving its configured share after exact integer accounting; and (5) optional reserve subsidy, paid only from reserve balance above a protected floor.

## Accounting rules

All values are integer micro-SNN (1 SNN = 1,000,000 units); no floating point is allowed.

- fees = sum of the actual finalized fee charged by each included transaction (feesTotalUnits)
- validatorFee = floor(fees × validatorFeeBps / 10000)
- reserveFee = floor(fees × reserveFeeBps / 10000)
- burn = floor(fees × burnFeeBps / 10000)
- all fee-division dust is assigned to the validator fee share, so the three shares sum exactly to fees.
- validatorContribution = floor(grossAuthorizedReward × validatorRewardContributionBps / 10000)
- reserveBefore = priorReserve + reserveFee + validatorContribution
- spendable = max(0, reserveBefore - reserveFloor)
- subsidy = min(requestedSubsidy, spendable)
- reserveAfter = reserveBefore - subsidy
- validatorNetReward = grossAuthorizedReward - validatorContribution + subsidy

The module returns auditable conservation booleans and the unfunded subsidy remainder. A subsidy request is not a debt and is not minted: if reserve funds are insufficient, it is not paid. If the reserve begins below its floor, no subsidy can be paid until the floor is restored.

## Illustrative arithmetic (not a selected policy)

Suppose one transfer is 0.0001 SNN and the illustrative fee is also 0.0001 SNN. With an illustrative 70% / 20% / 10% split:
- validators: 0.00007 SNN
- sustainability reserve: 0.00002 SNN
- burn: 0.00001 SNN

If the period's separately authorized gross validator reward is 10 SNN and an illustrative 5% contribution is selected, 0.5 SNN is retained for the reserve and 9.5 SNN is the direct reward before any reserve subsidy. The reserve may pay an additional subsidy only from its balance above the protected floor. The transaction itself does not fund the 10 SNN reward. The 10 SNN must already be covered by an approved emission/reward budget or funded account.

## Fee policy requirements

- Fees must be based on resource use and congestion, not transfer amount. This avoids punishing small-value transfers with percentage fees.
- Use a published minimum fee schedule and deterministic congestion tiers. A transaction must know its maximum fee before signing.
- Enforce a fee cap during block validation; validators cannot arbitrarily raise fees.
- Protocol actions such as validator registration should remain fee-exempt only if a spam-prevention mechanism is independently provided.
- Do not add a hidden validator surcharge or silently alter the user's signed maximum fee.
- If fees are below the smallest accounting unit, round deterministically and disclose who receives the dust.

## Reserve funding and controls

Potential funding sources: a small share of transaction fees; a disclosed contribution from validator gross rewards; voluntary, explicitly authorized donations; and surplus treasury income only where legally and technically permitted.

The reserve must not depend on guaranteed investment returns, external lending, or compounding interest. Any yield-bearing investment introduces custody, counterparty, liquidity, regulatory, and loss risk; it requires a separate opt-in governance policy and must never be assumed in the base budget.

Controls: separate reserve account from validator payout, treasury, and fee collection accounts; minimum reserve floor and maximum exposure per epoch; deterministic payout cap and public period accounting report; no reserve withdrawal without finalized state transition and authorized governance; no retroactive policy changes; policy version and activation height committed; emergency payout pause if accounting invariants or state roots disagree; reserve shortfall never triggers unbounded issuance or implicit debt.

## Validator compensation and fairness

- Pay for finalized, verifiable duties; do not pay merely for enrollment or holding a key.
- Use a gross reward budget approved by active chain policy. The reserve module only accounts for that budget; it does not authorize it.
- Any validator contribution must be transparent, capped, and applied consistently to eligible validators.
- Avoid guaranteeing a fixed 10 SNN per transaction or per validator. That would be economically unsustainable and invites transaction spam.
- Reward allocation must be weighted by finalized duty records and committed with a replay-protected claim nonce in the same consensus transition.
- Slashing, pending evidence, jail, appeal holds, and unbonding rules must be checked before payout.

## Required production gates

1. Define the source and maximum amount of the gross validator reward budget, including post-emission funding.
2. Approve the fee split, validator contribution, reserve floor, subsidy ceiling, and activation height through governance. The example 70/20/10 and 5% are illustrative only.
3. Bind transaction counts and fee amounts to finalized blocks, not caller-supplied counters.
4. Bind reward totals to finalized duty evidence and the committed policy version.
5. Add reserve balance, fee accumulators, burn total, and reward nonce to consensus state/state root.
6. Apply all debits and credits atomically; reject negative balances or accounting mismatches.
7. Test dust, zero transactions, high volume, reserve depletion, policy changes, replay, reorg/finality boundaries, and adversarial proposer/signer cases.
8. Run exact-head CI and an independent economic/security review before any non-draft release.

## Related unresolved security gates

- An operator key proves key possession, not independent control by a real person or organization. Group commitments must remain unknown until a separately governed, consensus-verified attestation exists.
- Current proposer selection in chain/weights.js is deterministic SHA-256 over public height/round and is explicitly predictable; it is not VRF-based committee randomness.
- Current consensus quorum is strictly greater than two-thirds of total voting weight. Do not replace it with a 3/4 or other threshold without a versioned governance decision.
- A four-fixed plus four-community design cannot be claimed resistant to collusion until operator independence, committee assignment, common-mode failure, and Byzantine combinations are verified in adversarial tests.
- Caller-supplied booleans are not cryptographic evidence. Finalized evidence and governance certificates must be verified in the state transition before affecting reputation, eligibility, appeals, or payouts.

## Bounded multi-period scenario simulation

The reference module also exports `simulateFeeSustainability()`. It replays up to 10,000 caller-supplied periods using exact integer units and carries the reserve balance from one period to the next. Each period must contain only:
- `feesTotalUnits`: aggregate fees actually finalized for that period;
- `grossValidatorRewardUnits`: an already-authorized gross reward budget;
- `requestedSubsidyUnits`: a requested amount, which is capped by spendable reserve.

The simulator reports cumulative fee allocation, burn, gross rewards, reserve contributions, paid and unfunded subsidy requests, validator income, reserve-floor breaches, and conservation checks. It rejects sparse arrays, unknown fields, non-canonical amounts, and more than 10,000 periods.

This is scenario arithmetic, not a forecast: it does not generate transaction counts, assume a fixed fee per transaction, estimate operating costs, infer an SNN price, create a reward budget, or guarantee validator profitability. The initial reserve and every period's finalized fees and authorized reward budget must be supplied explicitly. It still cannot mint, transfer, or modify consensus state.
