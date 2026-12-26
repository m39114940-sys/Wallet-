# B34: Fair mining, anti-Sybil, power accounting, multi-process proof (Phase C/D)

## 1. Fair mining (no cherry-picking)

- Work is assigned by the coordinator, not chosen by miners. Allocation uses a deterministic seeded shuffle/rotation of the job queue (`FairJobAllocator`), so no peer can steer allocation. Equal expected payout per unit of accepted work.
- Each accepted job carries `shareWeight` (default 1).
- Credit only correct, accepted work. Double credit is prevented across request → accept → verify → pay → record by durable submission store + reward ledger + in-memory guards. A share already paid is never paid again after restart, re-request, or duplicate message.
- Stale and forged shares are rejected with typed reasons:
  - expired job: `HYBRID_TRANSPORT_EXPIRED_LEASE` / `MINING_JOB_EXPIRED`
  - nonce outside issued lease: `HYBRID_TRANSPORT_NONCE_OUT_OF_RANGE` / `MINING_SUBMISSION_NONCE_OUT_OF_RANGE`
  - bad proof: `HYBRID_TRANSPORT_WRONG_KEY`
  - after settled: `HYBRID_TRANSPORT_REPLAYED_SHARE`

## 2. Anti-Sybil (no central authority)

- Miner identity is bound to the public key the P2P wire already authenticates (`registerMiner` / `MiningIdentityRegistry`). One key cannot appear as several independent miners. Strict identity binding is enabled by default; an explicit `strictIdentityBinding: false` (or `registerMiner(..., { strict: false })`) opt-out exists for isolated tests.
- Rate limits per identity and per peer: shares per second, jobs in flight, connection churn (`MiningPeerQuota`, `ConnectionChurnLimiter`, identity token bucket).
- Economic/technical limits: per-identity ceiling on work in flight, a cost to churn identities (registered lease before work when `requireLeaseForWork` is set), and reputation signals that are recorded but never used as a substitute for proof of work.
- Reputation never replaces PoW. No central server grants privileges. `ReputationLedger.canBypassPoW()` always returns false.
- Mining privileges remain zero validation or block-proposal rights. Consensus, Genesis, economy values, reward amounts and fee rules are unchanged.

## 3. Power and energy accounting

- CPU time is measured via `process.cpuUsage()` when available; otherwise the source is `unavailable`.
- Energy is estimated from a documented, configurable power model (watts per core state, per platform) and is marked `measured` or `estimated`.
- This is instrumentation plus a report only. It does not change rewards and is not used to gate payouts. Missing sources return `unavailable` and never invent numbers.

## 4. Independent multi-process proof

- `tests/b34-multi-process.test.js` starts at least 10 real OS child processes that mine and exchange signed shares over the real P2P mining transport with hybrid encryption enabled. It also starts one forged-key process and one expired-lease process.
- Proves: 10 distinct miners each get one accepted and paid share; restarting the coordinator recovers durable state and rejects a replay with no double credit; forged-key and stale-lease shares are rejected with typed codes; no cherry-picking.
- Deterministic: seeded, injected clock, condition waits with bounded timeouts, no fixed sleeps. Fails loudly if processes cannot be spawned.

## 5. What this batch does not authorize

- No Mainnet enablement.
- No change to Genesis, economics, consensus, activation gates.
- Rewards and fees unchanged.
- Energy accounting does not gate payouts.
- Reputation does not replace PoW.
EOF
echo done