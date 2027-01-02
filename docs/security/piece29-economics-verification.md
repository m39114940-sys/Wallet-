# Piece 29: fee and economics invariant verification

Verification of roadmap Phase 6 (economics and fees) against the existing code on
`main`. No Genesis, consensus rule, fee ratio, inflation/emission number, block
format, transactions root, bridge, or feature flag was changed. EVM and all
feature flags stay off.

## Authoritative fee path

- `econ/fee-policy.js` is the single arithmetic source: send fee bounds,
  utilisation-only dynamic fee, execution fee ceiling per 100 units, 90/5/5 split
  with the rounding remainder in the validators bucket, and miner reward clamp.
- `econ/fee-model.js` (`FeeModel`, `FeeHold`, `quoteFee`) owns hold/settlement
  outcomes and refuses a second debit with `FEE_DOUBLE_DEBIT` / `FEE_MODEL_OVERCHARGE`.
- `node/chain-node.js` Piece 18 holds, settlement log and reconciliation use the
  policy above. `chain/core.js` (`applyUserTx`, `settleEconomics`) applies the
  debit and distribution inside a committed block. `js/ledger.js` keeps integer
  micro-SNN balances and enforces the supply invariant on every move.
- B104 `node/dynamic-unified-fees.js` delegates its arithmetic to
  `econ/fee-policy.js`; tests compare its output with the policy.
- B105 `node/fee-wiring.js` and B106 `node/evm-fee-block.js` are standalone
  harnesses; they are not used by `ChainNode`. B105 arithmetic agrees with the
  authoritative path (tested), but its escrow is in memory and it is not the
  production settlement path. See owner decisions below.
- `node/economic-rewards.js` `RewardDistributor.splitFee` is a helper, not a
  second chain path. It now gives the rounding remainder to validators like
  `splitBaseFee` (fix below).

## Verified rules and exact checks

### 1. One charge only, across admission, execution, settlement and restart

`tests/piece29-fee-double-charge.test.js`

- A committed SNN transfer is charged one send fee (1,000 micro-SNN) plus its
  amount. The unused execution hold is refunded. Exact ledger deltas are asserted
  for sender, recipient, treasury, fee address, pool and total supply. The fee
  address ends at zero in the same block.
- Replaying the same block fails height/parent validation and cannot debit a
  second time. After node restart, the settlement record, fee operation and exact
  balances are unchanged; a second settlement is refused with `FEE_DOUBLE_DEBIT`
  and a terminal transaction cannot re-enter the mempool.
- A simulated crash after the committed block and fee-hold write but before the
  settlement log write is repaired on restart from chain truth: one Committed
  record, one fee operation, exact ledger deltas, and no change on a second restart.
- Cancelled, expired, execution-failed and network-failed holds settle once:
  - cancelled/expired: admission bookkeeping 1,000, execution 0, refund 1,000;
  - execution failed: admission 1,000 + real execution 3 = 1,003, refund 997;
  - network failure: charged 0, full 2,000 refund;
  - ledger deltas are zero for these non-committed outcomes (see owner decision 1).
- Dynamic fee from a full parent unlocks the maximum 10,000 send fee on the next
  block. The hold and settlement match the ledger debit exactly
  (10,000 charged + 1,000 execution refund, 90/5/5 distribution, 500 burn).
- A pending transaction that waits across a block whose utilisation raises the
  next parent fee is debited the real block fee (10,000); the settlement record
  expands to that exact held/charged amount and the fee operation reports 0 refund.
  The ledger and the record agree.

### 2. Small transactions and deterministic rounding

`tests/piece29-small-transfer-rounding.test.js`

- A `0.000001` SNN (1 micro-SNN) transfer is accepted, committed and settled.
  Exact deltas: recipient +1, sender -(1 + 1,000), treasury +950, burn 50,
  fee address 0, pool 0. The smallest unit is not priced out by rounding.
- `executionFeeFor` is checked for units 0..1,000 and large samples:
  `ceil(units/100)`; every result covers the real units and is minimal (one step
  less cannot cover them). `executionFeeFor(0)` is 0.
- `sendFeeFor` is checked for utilisation 0..10,000 bps: linear floor,
  deterministic, bounded by 1,000..10,000. `dynamicSendFee` accepts only
  utilisation and params, refuses extra fields with `FEE_POLICY_EXTRA_CONDITION`,
  and refuses out-of-range utilisation/resources with stable codes.
- For more than 5,000 fee values, `splitBaseFee` sums exactly to the fee, burn and treasury
  are floor 5% each (never rounded up), validators absorb the remainder, and
  B104 `computeUnifiedFee` and `RewardDistributor.splitFee` produce the same
  split. No mint or extra burn occurs in any split.
- `quoteFee`/hold arithmetic equals the policy at minimum and maximum fee.

### 3. Large transactions cannot monopolise priority or starve small ones

`tests/piece29-large-tx-fairness.test.js`

- A 12-entry mixed mempool contains one 5,000,000 SNN transfer, three 1 micro-SNN
  transfers and eight 1 SNN/1 micro-SNN transfers. Admission is bounded by
  `maxMempoolEntries` (13th entry gets `MEMPOOL_FULL` without mutating state).
- Order is `orderMempoolTxs` by sender, nonce, tx id, independent of arrival and
  amount. Reversing the input array gives the same order. Every block has at most
  `maxTxs = 4` transactions and follows the deterministic order.
- The huge transaction occupies one slot and shares its block with small
  transactions; it does not fill every slot. All 12 entries plus a previously
  refused small entry commit once each. A small transfer pays the same send fee as
  the huge transfer in the same block.
- A phone-size node (`maxMempoolEntries = 4`, `maxMempoolBytes = 4096`,
  `maxTxs = 2`) refuses overflow with `MEMPOOL_FULL`, then frees space after a
  commit, admits a new small transaction, and commits all five with bounded block
  size and exact 5% burn.
- A 1-byte mempool budget refuses a transfer with `MEMPOOL_BYTES_FULL` and keeps
  mempool state coherent.

### 4. Fee distribution is exact and conservative

`tests/piece29-fee-distribution.test.js`

- With two transactions in one block after a three-signer parent certificate,
  2,000 charged splits into validators 1,800 (600 to each of the three work-point
  signers, 0 to the non-signer), treasury 100, burn 100. Sender, recipient, fee
  address and pool deltas match; the sum of all ledger deltas is minus burn.
  Each transaction has one fee operation with exact shares.
- An empty committed block creates no fee and pays no extra reward.
- A cancelled (non-committed) transaction records admission bookkeeping but moves
  no ledger funds, pays no treasury/validator reward, burns nothing and leaves
  supply unchanged.
- `splitByWorkPoints` is exact, ignores zero-point validators, sends the rounding
  remainder to the first sorted signer, deduplicates repeated validator entries
  in a certificate, and `mergeWorkPoints` does not count the same height twice.
- Miner reward is clamped to the pool: with a 1 micro-SNN pool, block 1 pays
  exactly 1 micro-SNN and block 2 pays 0; supply stays exactly 100,000,000 SNN
  (no mint when the pool cannot fund the nominal 100 SNN reward).
- B105 `FeeWiring` agrees with B104/policy arithmetic on success and failure:
  1,001 total fee split matches `splitBaseFee(1001)` (validators 901, treasury
  50, burn 50), balances and fee buckets conserve the initial 12,000 value.

### 5. Inflation, issuance and supply conservation

`tests/piece29-supply-inflation.test.js`

- Approved numbers are unchanged: 100 SNN initial, 300,000-block halving,
  60,000,000 SNN budget, 390,625 micro-SNN tail for 600,000 blocks, 9 periods.
- Boundaries are checked at 0, 1, 299,999, 300,000, 599,999, 600,000, 2,399,999,
  2,400,000, 2,999,999, 3,000,000 and 10,000,000. Budget spent at 3,000,000
  blocks is exactly 60,000,000 SNN; remaining is 0.
- Across 13 committed blocks with one transfer and two node restarts:
  - supply is exactly 100,000,000 SNN minus the 50 micro-SNN fee burn;
  - pool decreases by exactly `miningRewardAt(height)` each block;
  - the validator receives exactly that reward (plus the validator fee share on
    the transfer block);
  - full `replayChain` from genesis reaches the same supply, pool and balances;
  - supply never exceeds the cap and no post-emission mint occurs.
- Height convention: current consensus pays `miningRewardAt(block.height)` for
  heights 1..2,999,999, which totals 59,999,900 SNN and leaves 100 SNN in the
  pool (see owner decision 3).

## Defects found and fixed inside the existing design

No fee ratio, emission number, Genesis field or consensus rule changed.

1. **Settlement recorded the wrong block fee** (`node/chain-node.js`).
   `commitBlock` used `feeOf(block, genesis)` (the current block's own
   utilisation) instead of the parent fee that `applyBlock` actually debits.
   Settlement could report 1,900 micro-SNN while the ledger moved 1,000.
   Fixed to use `feeOf(this.tip, genesis)` before publishing the new tip.
2. **Admission hold and settlement could not cover a dynamic parent fee**
   (`node/chain-node.js`).
   The hold used utilisation 0 and the minimum 1,000 send fee. After a full
   parent, the ledger debited up to 10,000 while the hold was 1,000/2,000 and
   settlement capped the recorded charge at the hold. Fixed:
   - `submitTx` quotes `nextFee()` for `sendFee` and the hold amount;
   - `#committedFeeFor` and `#buildSettlementRecord` use the real committed
     parent fee; if a waiting transaction's fee grew above the admission estimate,
     the recorded held amount expands to the real ledger debit so charged,
     held and refunded stay exact;
   - `commitBlock` settles the real `blockFee` without capping it silently.
3. **Two split paths disagreed on the rounding remainder**
   (`node/economic-rewards.js`).
   `splitBaseFee`/`splitApprovedFee` give the remainder to validators, but
   `RewardDistributor.splitFee` passed `"burn"` as the remainder bucket, so odd
   fees burned more than the policy. Fixed to use `"validators"`; existing
   divisible test values still give the same result.
4. **Documentation typo** (`docs/economics/tokenomics-v1.1.md`).
   The budget exhaustion height read 2,400,600 blocks; the schedule and code
   exhaust at 3,000,000 blocks (8 x 300,000 + 600,000). Corrected editorially.

No new stable reason codes were added; existing codes `FEE_DOUBLE_DEBIT`,
`FEE_MODEL_OVERCHARGE`, `FEE_POLICY_EXTRA_CONDITION`, `MEMPOOL_FULL`,
`MEMPOOL_BYTES_FULL` and the block-limit codes cover the tested failures.

## Owner decisions

These are real design or economics choices. They were not changed without
owner approval.

1. **Non-committed fee records do not debit the ledger.**
   `cancelTx`, `failTxExecution`, `failTxNetwork` and expiry write a settlement
   record with admission/refund accounting, but no ledger move occurs because
   holds are off-ledger and the fee is collected only inside a committed block.
   A committed block is also the only place that can distribute fees or rewards
   without breaking the state root. Changing this to debit users on local
   cancel/expiry/failure would alter economics and state transitions.
2. **EVM fees on an economics chain.**
   `chain/core.js` `settleEconomics` adds `executionFeeFor(EVM gasUsed)` to the
   SNN `feesTotal`, while EVM gas is debited/held in EVM balances. A probe on an
   economics-enabled chain with one EVM transfer failed with `BAD_ECONOMICS`
   (insufficient SNN fee-address balance). EVM stays off. Owner must decide how
   EVM gas fees fund the SNN fee split before enabling both together.
3. **Emission height 0 is skipped by block rewards.**
   `settleEconomics` pays `miningRewardFor(block.height, ...)`. Blocks start at
   height 1, so the height-0 reward slot (100 SNN) is never paid; heights
   1..2,999,999 pay 59,999,900 SNN and 100 SNN stays in the pool. Fixing this
   changes issuance timing/economics and needs owner approval.
4. **B105/B106 are standalone harnesses, not authoritative.**
   `FeeWiring` keeps escrow in memory; a restart before `settle` returns
   `FW_NO_ESCROW`, and `execute` can change balances before `settle`. It is not
   wired into `ChainNode` and must not be described as production settlement.
   Retiring or wrapping it around the Piece 18 path is an owner/architecture
   decision; this work documents the authoritative path instead of building a
   second one.
5. **`blockLimits.maxBytes` is enforced at `applyBlock`, not trimmed by `assemble`.**
   `assemble` honors `maxTxs` and node mempool byte/entry budgets; a configured
   block byte limit can still reject a candidate at apply time (`TOO_LARGE`)
   instead of pre-trimming transactions. This verification tests maxTxs and
   mempool bounds. Changing block assembly for byte trimming is left as a
   follow-up to avoid changing block production behavior without approval.

## Scope and residual risk

- Verified: SNN v1.1 fee holds/settlement, fee arithmetic and rounding, block
  ordering and mempool bounds, distribution/work points, miner reward clamp,
  supply conservation/replay/restart. Deterministic; no wall-clock performance
  claim is made for phone-size progress beyond bounded operation counts.
- Not verified here: EVM-on-economics integration (EVM stays off; see decision
  2), B106 EVM fee block harness in production (not production), real network
  latency/load, and a reorg below the committed tip beyond ChainNode's existing
  fork-choice refusal and duplicate-block refusal tests.
- All production limits/timeouts are unchanged. No feature flag is enabled.
