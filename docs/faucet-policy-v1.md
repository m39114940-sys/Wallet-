# Testnet faucet policy v1 — enforcement split and audit

**Status:** draft for review. Testnet only. Nothing is activated. The engine is `node/faucet-policy.js`, which is isolated and not used by runtime code.
**Extends:** `faucet-referral-spec.md`. Where the two differ, this document governs the network-enforced rules.

## 1. Principle: who decides what

The website is a request intake. It can refuse a request. It cannot create funds, change a balance, or decide consensus.

| Rule | Enforced by | Why |
|---|---|---|
| Request signature and nonce | Ledger (network) | Only the wallet owner can request funds for an address |
| Total stock (1,000,000 SNN) | Network | Issuance cannot exceed the published total |
| Activation window (start and end height) | Network | Ends the faucet on-chain, not in a website setting |
| Daily issuance cap | Network | Every node computes the same cap |
| Unspent daily allowance is burned | Network | Nothing is carried forward |
| Total per address | Network | Limits what one address can receive |
| Cooldown between claims for one address | Network | Limits repeated claims |
| Audit log (hash chain) | Network | Anyone can recompute the record from chain data |
| Abuse filtering by IP or device | Intake only | The network cannot see IP addresses |

The last row is the main correction to the earlier draft. Section 3A.1 of `faucet-referral-spec.md` put a per-IP limit in the network rules. The network cannot apply such a limit, because chain state does not contain IP addresses. That limit therefore moves to the intake, where it can only refuse requests. A refusal from the intake does not change the chain and cannot make a claim succeed.

## 2. What the network checks for each claim

In this order, the first failure rejects the claim and leaves state unchanged:

1. The claim has an exact, valid shape. It contains no IP, device, or session field.
2. The height is inside the activation window.
3. The amount is not more than the remaining stock.
4. Issuance for the day, including this claim, does not exceed the daily cap.
5. The address total, including this claim, does not exceed the per-address cap.
6. The address has waited the cooldown since its last claim.

Only after these checks is the claim applied, and one log entry is appended.

## 3. Audit

- Each issuance and each burn is one entry in an append-only hash chain. Each entry hashes the previous head, the height, the address, the amount, and the kind.
- `verifyFaucetAudit` recomputes the chain and checks that stock + issued + burned equals the published total. Anyone with the chain data can run it.
- Burns are logged in the same chain, so unspent allowance is never invisible.

## 4. Privacy

- The chain stores only the data it needs: addresses, which are already public, heights, amounts, and kinds.
- The intake may keep a salted hash of a network address to apply its own limit. Those hashes are deleted after 7 days, as the draft already states, and are never written to the chain.
- The intake does not publish the hashes. It publishes aggregate counts only: requests received, requests refused, and claims recorded.
- No cookie, user agent, or session data reaches the chain.

## 5. Parameters

The engine requires every parameter. Nothing is defaulted.

| Parameter | Status |
|---|---|
| Total stock: 1,000,000 SNN | Approved in `faucet-referral-spec.md` |
| Grant: 1 SNN per new address, once | Approved |
| Referral reward: 3 SNN | Approved; referral rules are outside this engine |
| Daily cap | Approximately 11,111 SNN in the draft. **Exact value needed.** |
| Per-address total cap | **Needed from owner.** |
| Cooldown between claims, in blocks | **Needed from owner.** |
| Blocks per day | **Needed from owner.** Required to compute the day index. |
| Activation height and end height | **Needed at launch.** Three months is the approved duration. |
| Burn confirmation: Testnet currency only | **Needed in writing.** |

## 6. What this engine does not cover yet

- Verification of the request signature and nonce. That belongs to the ledger.
- Referral eligibility: the referrer link, the first qualifying transfer, the 7-day hold, and the one-time payout. This engine only accepts a claim with `kind: "referral"`.
- Wiring into the ledger, the activation mechanism, and integration tests.
- The intake service itself.

## 7. Tests

`tests/faucet-policy.test.js` covers: parameter validation, a valid claim, the per-address cap, the cooldown, the daily cap and its reset, the activation window, stock exhaustion, day closing and burn, no carry-forward, tamper detection in the log, deterministic replay, malformed claims, and the absence of IP or device data in state.

## 8. Decisions needed before integration

1. Exact daily cap.
2. Per-address total cap.
3. Cooldown in blocks.
4. Blocks per day.
5. Written confirmation that burned currency is Testnet currency only.
6. Activation height.
7. Confirmation of the split in section 1, in particular that the per-IP limit belongs to the intake.
