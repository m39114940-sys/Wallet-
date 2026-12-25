# SmartNode security and mining readiness audit — 2026-12-21

Scope: source/document review of main and selected open draft PRs. Not a penetration test, formal verification or full local checkout.

## Verdict
Mainnet: NO-GO. Permissionless independent mining: NO-GO. Testnet: development/testing only.

## Verified status and blockers

| Area | Evidence-based status | Required closure |
|---|---|---|
| Consensus | Tendermint-style propose/prevote/precommit, locks and >2/3 weighted commit | Preserve BFT safety; random audit cannot replace consensus |
| VRF | Exists, but mainnet report says not wired to proposer selection; JS BigInt secret arithmetic is variable-time | Audited constant-time implementation or approved signer boundary |
| Dynamic committees | PR #389 reference primitive and PR #391 VRF wrapper are drafts | Membership authorization, proof verification, beacon, anti-replay and consensus integration |
| Shared randomness | Threshold beacon/DKG lifecycle not verified | Specify threshold, DKG, rotation, recovery and bias resistance |
| Anti-Sybil | PR #392 Hashcash and PR #393 durable replay are drafts and not wired to peer admission | Wire to actual handshake/discovery/RPC; add distributed atomic replay barrier |
| Mining jobs | Local PoW and external job contract exist; registry is process-local unless optional store used | Durable atomic replay across restarts/nodes and P2P job transport |
| Device policy | PR #388 is a standalone local policy; not wired to worker supervisor or platform telemetry | Runtime supervisor, real Android/desktop/server telemetry and physical-device tests |
| State root | V2 covers ledger/stake/jail/EVM account root; EVM root is not MPT and omits code/storage | Do not claim Ethereum-compatible full contract state |
| PQC | ML-DSA/hybrid verification has CI evidence on a draft path, but end-to-end migration across transactions, consensus, signer, TLS and recovery is not proven | Versioned hybrid rollout and downgrade prevention across all paths |
| Bootstrap | TLS 1.3 pinned validator links exist; open peer discovery/seed bootstrap and permissionless relay remain missing | Public bootstrap and multi-network testing |
| Wallet | Browser wallet remains local prototype, not integrated with public node RPC | Authenticated wallet-node RPC and trust model |
| Key custody | Encrypted files and remote signer work exist; HSM-backed production custody not verified | HSM/secure-element or hardened remote signer operations |

## Mining readiness

- Local PoW search is cooperative and cancellable on node shutdown.
- External miner job contract binds chain, height, parent, Merkle root, timestamp, target, expiry and nonce.
- The mining broker is not proven wired into a public authenticated P2P listener.
- The process-local registry does not provide cross-node atomic deduplication; optional local persistence does not solve distributed atomicity.
- Device policy is not integrated; current draft says 2 GB phones are observer/relay only, not miners.
- Payout identity/reward settlement is not a complete versioned production block reward contract.
- No public multi-machine, sustained-load or real-device benchmark has been evidenced.

Therefore a miner can be a separate worker, but permissionless mining is not ready to expose. Mining must never grant validator, Witness or wallet-signing authority.

## Priority closure plan

1. Get fresh exact-head CI green; PR #398 previously had one test failure because docs/README.md did not index the two new docs. The index was updated in a follow-up commit, but fresh CI is not yet observed.
2. Close VRF constant-time and threshold beacon gaps.
3. Integrate anti-Sybil/replay controls into actual P2P admission, with distributed anti-rollback.
4. Integrate mining broker, durable submission deduplication, worker supervisor and device telemetry.
5. Finalize versioned miner payout and deterministic settlement after economic values are approved.
6. Exercise partition, censorship, grinding, Sybil, stale work, restart rollback and correlated-validator attacks on multiple machines.
7. Obtain independent cryptographic, protocol and operational review.

This audit does not claim every vulnerability is known, the system is launch-ready, or PQC is end-to-end. Separate draft PRs are not production integrations.
