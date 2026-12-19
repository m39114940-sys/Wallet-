# Owner-selected security scope — 2026-12-19

**Status: approved design direction and work scope only. No consensus, Genesis, or Mainnet economics activation.**

## Decisions recorded

| Area | Owner selection | Safe work authorized now | Explicitly not authorized |
|---|---|---|---|
| Proposer VRF | Option C: derive a seed from prior-block outputs/data and use deterministic ordering. | Threat model, canonical-input proposal, negative-test plan, regression gates. | Wiring VRF into current consensus; changing Testnet proposer behavior; creating or editing Genesis. |
| Trusted checkpoints | Hybrid trust domains: fixed pinned authorities plus independently operated witnesses. Both domains must satisfy their own approved thresholds. | Design, independence criteria, fail-closed acceptance matrix, test plan. | Snapshot import, pruning, checkpoint acceptance or signing activation before identities, thresholds, freshness and rollback rules are approved. |
| Wallet | Testnet only. | Harden and test the existing browser-to-node Testnet wallet API. | Bank/card rails, external payment processors, real funds, Visa/Mastercard compatibility claims, Mainnet wallet configuration. |

## Shared safety invariants

1. Existing Testnet consensus and Genesis remain unchanged.
2. No Mainnet economic parameters, token allocations, fee schedules, or Genesis values are introduced.
3. Unknown, missing, malformed, stale, conflicting, or unverifiable security evidence fails closed.
4. A local timeout or message arrival order must not create different consensus or checkpoint decisions at different nodes.
5. Testnet wallet requests remain limited to native signed SNN transfers and read-only account/status/history operations.
6. A design choice is not an implementation approval, and passing CI is not an independent security audit.

## VRF option C: unresolved design obligations

- Define the exact finalized prior-block window and canonical byte encoding.
- Bound proposer influence, selective block withholding, delayed publication, reorgs, and seed grinding.
- Define deterministic availability and fallback behavior under partitions and message loss.
- Bind chain ID, Genesis hash, protocol version, height/window and validator identity.
- Replace variable-time secret-key arithmetic with an independently reviewed constant-time implementation.
- Keep current proposerFor behavior until a separately versioned network upgrade is approved.

## Hybrid checkpoint trust: unresolved deployment obligations

- Establish two genuinely independent administrative and key-custody domains.
- Define each domain's membership, quorum, rotation, revocation, emergency recovery and freshness policy.
- Reject duplicate operators or shared control counted across both domains.
- Persist the highest accepted checkpoint atomically and protect it against coordinated database/journal rollback.
- Require checkpoint-to-chain consistency and state-root reconstruction before importing any snapshot.
- Keep pruning disabled until crash-safety and adversarial synchronization tests pass.

## Testnet wallet scope

The repository already contains a narrow `/wallet-api/v1` interface. The authorized scope is to verify that it remains same-origin/reverse-proxy exposed, bounded, and limited to status, account, history and signed native transfers. It must not expose withdrawals, bank/card endpoints, arbitrary signing, peer-control operations, or treasury actions.

## Release status

**Development/Testnet only. Not Mainnet-ready.** No real funds. No production payment claims. No activation of VRF, trusted snapshots or pruning from this document.
