# Testnet faucet parameters and conflict resolution — proposal

**Status:** proposal for owner approval. Testnet only. Testnet currency has no value.
**Not applied:** nothing here changes `js/ledger.js`, Genesis, or any runtime code. Each item needs owner approval, then a separate change.
**Source of approved values:** `faucet-referral-spec.md` section 1 (owner decisions table). Values not in that table are marked as proposed.

## 1. Parameter set

| Parameter | Value | Basis |
|---|---|---|
| Total stock | 1,000,000 SNN | Approved |
| Window | 90 days = 777,600 blocks | Approved duration (3 months); 90 days = 8,640 × 90 |
| Blocks per day | 8,640 | `econ/model-d.js`: 10 s blocks |
| Daily cap | 11,111 SNN | Approved approximation, rounded down to an exact integer |
| Stock left after 90 days at full daily cap | 10 SNN | 1,000,000 − 90 × 11,111. Burned at window end (see §4) |
| New-address grant | 1 SNN, once per address | Approved |
| Per-address cap for grants | 1 SNN | Follows from "once per address" |
| Referral reward | 3 SNN to the referrer | Approved |
| Referral hold | 7 days = 60,480 blocks | Approved |
| Minimum qualifying transfer | 1 SNN | Approved |
| Cooldown between payouts to one address | 8,640 blocks (1 day) | **Proposed** |

## 2. Conflict resolutions

**Conflict 1: grant 100 SNN in code, 1 SNN in the spec.**
Resolved in favor of the approved spec: 1 SNN. The current `TESTNET_FAUCET_UNITS = 100 SNN` in `js/ledger.js` is outdated. Changing it breaks the test `faucet credit is allowed once per address and only for the fixed testnet amount`, which must be updated in the same change.

**Conflict 2: per-address cap versus uncapped referrals.**
Resolved without overriding the owner's decision of no cap on referrals. The per-address cap applies to the grant only, which is 1 SNN, once. Referral rewards are not limited by a per-address total. They are limited by the daily cap and by the cooldown in §3.

**Conflict 3: activation layer #41 is closed and unmerged.**
Resolved by using a new Testnet genesis instead. The current Genesis validator rejects unknown fields, so a faucet block cannot be added to today's genesis without a rules change. The faucet is part of the same new Testnet genesis planned for `hybrid-sig-v1`, so it is active from block 0 of that chain. Its start height is 0 and its end height is 777,600. The window is measured in blocks of that chain, not by a date.

## 3. Cooldown rule

A payout to an address is rejected if it comes less than 8,640 blocks after the previous payout to that address. A referral payout that falls inside the cooldown is **deferred** to the first eligible block. It is not lost. The current engine rejects instead of deferring, so a deferral rule is needed before integration. This is listed in §5.

Effect on referrers: at most one payout per day per address. Referrals still have no count limit, and each one is paid in turn.

## 4. Burn

Unspent daily allowance and the final 10 SNN are burned. Only Testnet faucet currency is burned. Owner confirmation of this sentence is still required, because the spec asks for it explicitly and it has not been given.

## 5. Still open

1. Owner approval of §1 and §2.
2. Owner confirmation of the burn sentence in §4.
3. Deferral rule for referral payouts that fall inside the cooldown (engine change, not yet written).
4. Ledger change from 100 SNN to 1 SNN, and the matching test update, in a separate PR.
5. Integration of the faucet with the new Testnet genesis, after the hybrid signature activation design is approved.
