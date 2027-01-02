# Piece 30 adversarial coverage matrix

Base: `c2bf41a4e06c2fc3ae5fec111a07b73f7e651e69` (Piece 29 / #1167).
Date: 2027-01-02.
Scope: roadmap Phases 1-6 and the requested priority areas. This matrix was
built by grepping the `tests/` tree; every cited title is an existing test name.

Status legend:

- **proven**: an adversarial/negative test drives the production code path and
  asserts refusal or state preservation, not only a happy path.
- **partial**: a happy-path-only test exists, or only an isolated module is
  tested while the production wiring/activation remains untested or OFF.
- **missing**: no test exists, shown as **NO TEST**.

Strict rule: a test that only proves a successful operation counts as partial.
Skipped platform tests are not counted as proof for that platform.

## Phase coverage summary

| Phase | Area | Verdict |
|---|---|---|
| Phase 1 | Witness/signatures, P2P/Hashcash, rollback/storage | **partial** overall: core refusal paths proven; real independent witness operators and real public-internet TLS are missing |
| Phase 2 | Mining lease, transaction lifecycle/ledger | **proven** for lease ranges, replay, tx transitions, settlement, restart and ledger conservation |
| Phase 3 | Consensus and validators | **partial** overall: durable safety, finality, partitions and opt-in elections proven; VRF-backed elections and independent multi-operator testnet are missing |
| Phase 4 | EVM | **proven** for engine/RPC/durability/determinism; EVM history/tracing and state proofs are missing and EVM stays OFF |
| Phase 5 | Performance | **partial**: caps, queue bounds, restart-under-load and ENOSPC proven; long soak, OS FD ceilings and real-device limits are missing |
| Phase 6 | Economics | **proven** for fee arithmetic, one-charge settlement, distribution, supply and halving; EVM-on-economics integration is open owner decision |

## 1. Witness and signatures (Phase 1)

| Item | Exact test file and test name | Verdict |
|---|---|---|
| Witness anti-rollback high-water counter | `tests/witness-authority-highwater-store.test.js`: "store rejects rollback, same-sequence equivocation, and identical replay without changing the anchor" | proven |
| Witness authority binding and forensics | `tests/witness-authority-highwater-store.test.js`: "store rejects key, version, authority, sequence, and hash binding errors" | proven |
| Witness startup evidence gate refuses rollback | `tests/signer-startup-evidence-gate.test.js`: "a store that already holds a newer generation refuses the rollback"; "a higher generation with a lower witness height is refused as a witness rollback" | proven |
| Remote witness client mTLS/CAS | `tests/signer-anti-rollback-witness.test.js`: "advance enforces a one-step generation CAS and validates its receipt"; "enrollment rejects a receipt for a different digest or identity"; "witness CAS conflict and revoked state remain explicit fail-closed errors" | proven |
| Witness HTTPS server enrollment and restart | `tests/witness-server.test.js`: "the witness server enrolls, enforces compare-and-set, and keeps state across a restart"; "a client certificate outside the configured trust anchors cannot reach the service" | proven |
| Owner-key threshold, replay, revocation | `tests/security/owner-key-consensus.test.js`: "owner consensus: single signature is rejected"; "owner consensus: replay is rejected"; "owner consensus: old and revoked keys are rejected"; `tests/security/owner-key-production-path.test.js`: "owner production path: replay rejected and no state change" | proven |
| Duplicate signer/key bypass | `tests/security/owner-duplicate-key-bypass.test.js`: "owner consensus: one key cannot fill a 2-of-3 threshold via signerId labels"; "owner consensus: replay guard is keyed by signing key, not signerId label" | proven |
| Hybrid/PQ signature downgrade | `tests/b132-security-pipeline.test.js`: "B132: PQ-required path rejects classic-only signature"; "hybrid signature passes PQ-required path"; `tests/hybrid-mining-pipeline.test.js`: "B56 share e2e: Ed25519-only share rejected with no credit" | proven |
| Four independent witness operators / real HSM device | **NO TEST** (tests use in-process or one local HTTPS service; no independent operators or hardware token) | missing |

Area verdict: **partial** — signatures, owner authorization and witness rollback
are proven with adversarial tests; independent multi-operator witness deployment
and hardware-backed signing are not tested.

## 2. P2P and Hashcash (Phase 1)

| Item | Exact test file and test name | Verdict |
|---|---|---|
| Scoped challenge, MAC and proof verification | `tests/p2p-admission-hashcash.test.js`: "issues authenticated, scoped challenge and verifies valid proof of work"; "rejects challenge tampering, forged MAC and altered scope"; "rejects expired, future, overlong and malformed challenges" | proven |
| Missing proof rejected before parsing/queue/storage | `tests/p2p-hashcash-coverage.test.js`: "every covered inbound path rejects a missing proof before parsing, queueing or storage" | proven |
| Single-use proof, cross-path reuse and restart replay | `tests/p2p-hashcash-coverage.test.js`: "a path-bound proof is single-use, resists cross-path reuse, and stays consumed after restart" | proven |
| Proof flood cannot consume work | `tests/p2p-hashcash-coverage.test.js`: "a flood of unproven requests cannot consume parsing, queue work or storage" | proven |
| Durable admission ledger replay | `tests/durable-admission-replay-ledger.test.js`: "durably consumes each challenge nonce once, including after restart"; "fails closed on duplicate persisted nonce with a valid hash chain"; "fails closed at configured capacity instead of deleting replay history" | proven |
| Proof ledger rollback on real startup | `tests/piece30-admission-proof-rollback.test.js`: "P30 admission: a rolled-back durable proof ledger refuses ChainNode startup with ADMISSION_LEDGER_ROLLBACK and leaves the restored files untouched"; `tests/rollback-storage-integrity.test.js`: "admission replay ledger: rollback, identity, edited sequence, corrupt JSON and oversized fail closed" | proven |
| Size, rate and Sybil limits | `tests/p2p-message-limits.test.js`: "large message rejected before allocation"; `tests/p2p-rate-limits.test.js`: "rate limiter allows then blocks"; `tests/p2p-sybil-guard.test.js`: "per-ip limit enforced"; "admission budget charge" | proven |
| Source diversity and inbound caps | `tests/p2p-source-diversity.test.js`: "active peer cap refuses a flooded source and releases capacity on drop"; "one source flood cannot fill the outbound dial set in maintainPeers"; `tests/p2p-hashcash-coverage.test.js`: "inbound authenticated peers are capped per source and another source is still admitted" | proven |
| Banned peer refusal and reputation | `tests/b130-peer-reputation.test.js`: "b130: HTTP ingress refuses a banned peer and exposes no peer address"; `tests/b132-security-pipeline.test.js`: "B132: banned peer is rejected at reputation stage" | proven |
| Unified security pipeline ordering | `tests/b132-security-pipeline.test.js`: "B132: ordered pipeline passes size -> rate -> reputation -> handler"; "B132: oversized request is rejected at size stage"; "B132: envelope stage verifies signed envelope" | proven |
| Round beacon commit-reveal tamper and seed | `tests/piece30-round-beacon-adversarial.test.js`: "P30 round beacon: a tampered reveal, missing commit or unrevealed commit is refused without producing a seed"; "P30 round beacon: seed recomputation matches across nodes and rejects a tampered seed, reveal or round binding" | proven |
| Round beacon wired into P2P selection end to end | `tests/b52-p2p-mining-e2e.test.js`: "B52 E2E: 3 peers converge on same accepted share" (covers selected-peer share only; no dedicated selection-tamper integration test) | partial |
| Real internet / public CA / NAT / lossy WAN TLS | **NO TEST** (tests use loopback and local self-signed/pinned certificates) | missing |

Area verdict: **partial** — Hashcash admission, replay across paths/restart,
durable rollback, rate/Sybil limits and banned-peer refusal are proven; real
internet TLS and dedicated round-beacon selection integration are not.

## 3. Rollback and storage integrity (Phase 1)

| Item | Exact test file and test name | Verdict |
|---|---|---|
| Witness high-water rollback and write failure | `tests/rollback-storage-integrity.test.js`: "witness high-water: old file, edited sequence, foreign chain, corrupt JSON and oversized file fail closed"; "witness high-water: atomic write failure keeps the last good state and cleans temp files" | proven |
| Admission replay ledger rollback and identity | `tests/rollback-storage-integrity.test.js`: "admission replay ledger: rollback, identity, edited sequence, corrupt JSON and oversized fail closed"; `tests/piece30-admission-proof-rollback.test.js`: "P30 admission: a rolled-back durable proof ledger refuses ChainNode startup with ADMISSION_LEDGER_ROLLBACK and leaves the restored files untouched" | proven |
| Mining lease store rollback | `tests/rollback-storage-integrity.test.js`: "mining lease store: rollback, edited sequence, foreign identity, duplicate, corrupt JSON and oversized fail closed"; "mining lease store: failed write leaves previous good leases and removes temp files" | proven |
| Signer evidence store rollback/hash mismatch | `tests/rollback-storage-integrity.test.js`: "signer evidence store: rollback, foreign key id, corrupt bytes, hash mismatch, duplicate and oversized fail closed"; "signer evidence store: failed write keeps previous record and cleans temp files" | proven |
| Anchor checkpoint ledger rollback | `tests/piece30-anchor-checkpoint-rollback.test.js`: "P30 anchor store: restoring an older checkpoint ledger behind its newer sidecar is refused with ANCHOR_STORE_ROLLBACK and appends nothing"; "P30 anchor store: corrupt and mismatched sidecars fail closed with stable codes, and a legacy ledger adopts a sidecar"; `tests/anchor-quorum-store.test.js`: "tampered or partial store files fail closed on reopen" | proven |
| Reward claim durable replay and rollback | `tests/piece30-reward-claim-rollback.test.js`: "P30 reward claim: restoring an older claim file behind its newer high-water sidecar is refused with REWARD_CLAIM_ROLLBACK and changes no files"; "P30 reward claim: missing sidecar, corrupt sidecar, missing state and edited state fail closed with stable codes"; `tests/security/b50-reward-claim-adversarial.test.js`: "B50 security: restart preserves replay protection"; "B50 security: concurrent duplicate claims (same key) rejected" | proven |
| EVM durable mempool rollback | `tests/piece24-evm-durability.test.js`: "corrupt, truncated and rolled-back durable mempool files refuse startup with stable codes" | proven |
| Consensus safety journal rollback/identity | `tests/consensus-safety.test.js`: "startup rejects a replayed chain that conflicts with a durable lock"; "a committed height marker detects rollback to an older chain"; "journal identity mismatch and symlink files are rejected" | proven |
| Store recovery generations and quarantine | `tests/b131-store-recovery.test.js`: "corrupt store file is quarantined and recovered from the newest valid generation"; "truncated generation is detected by the sha256 header and recovery uses the next valid generation"; "required store with no valid generation fails closed and stays quarantined" | proven |
| Disk full / uncertain write recovery | `tests/piece27-disk-full-recovery.test.js`: "P27: node fails closed on mempool ENOSPC and restarts cleanly after space returns"; "P27: witness high-water ENOSPC fails closed and recovers on reopen after space returns"; "P27: admission replay ledger ENOSPC poisons the instance and recovers on reopen" | proven |
| Peer reputation file rollback of a ban | `tests/b130-peer-reputation.test.js`: "b130: persistence round trip and corrupt store fail closed" (no rollback high-water test) | partial |
| Whole-directory restore of state plus sidecar | **NO TEST** (documented out of scope without an independent external anchor; no test claims to catch it) | missing |

Area verdict: **proven** for all wired security counters except peer reputation
file rollback (partial); whole-directory restore remains an explicit missing
boundary.

## 4. Mining lease (Phase 2)

| Item | Exact test file and test name | Verdict |
|---|---|---|
| Disjoint ranges under concurrency and restart | `tests/mining-lease-e2e.test.js`: "many concurrent HTTPS lease requests get disjoint ranges and a restart never reissues them"; `tests/mining-lease-store.test.js`: "allocates disjoint nonce ranges and serializes concurrent lease requests" | proven |
| Lease range never reused across epochs | `tests/mining-lease-e2e.test.js`: "lease ranges never overlap across a proposer epoch change for the same job" | proven |
| Duplicate solution / share credited once after restart | `tests/mining-lease-e2e.test.js`: "duplicate leased solution is accepted once from two connections and after restart, with one reward"; `tests/hybrid-mining-pipeline.test.js`: "B47 share: restart keeps credit once and rejects same share" | proven |
| Expiry, foreign scope and out-of-range nonces | `tests/mining-lease-store.test.js`: "new submissions reject expired leases, foreign scope and out-of-range nonces"; `tests/mining-lease-e2e.test.js`: "reward is credited only for a valid proof against an issued unexpired lease and matching miner identity" | proven |
| Lease store rollback/corruption | `tests/rollback-storage-integrity.test.js`: "mining lease store: rollback, edited sequence, foreign identity, duplicate, corrupt JSON and oversized fail closed"; `tests/mining-lease-store.test.js`: "fails closed on partial tail, altered record, unsafe path and capacity exhaustion" | proven |
| Lease writer lock and stale lock recovery | `tests/mining-lease-wiring.test.js`: "abrupt proposer stop leaves a stale lock; operator recovery reuses and renews the durable lease"; "a second proposer with the same lease store path fails closed and holds no lease" | proven |
| Failed allocation/submission commit leaves no partial state | `tests/mining-lease-wiring.test.js`: "failed lease allocation commit leaves no lease record and the next range starts at zero"; "failed submission commit leaves the lease active with no accepted terminal response" | proven |

Area verdict: **proven** — real HTTPS, peer paths, restart, epoch change and
crash windows are covered with adversarial assertions.

## 5. Transaction lifecycle and ledger (Phase 2)

| Item | Exact test file and test name | Verdict |
|---|---|---|
| Legal/illegal lifecycle transitions | `tests/tx-lifecycle.test.js`: "every non-table transition is refused with a stable reason code"; "terminal states can never leave, even by replay or late transition"; "late Queued/Selected transitions cannot regress or double-apply a committed tx" | proven |
| Conflicting transaction admission | `tests/tx-lifecycle-b16.test.js`: "conflicting transactions are rejected at admission through the lifecycle"; `tests/b17-consensus-safety.test.js` / `tests/consensus-safety.test.js`: "B17: conflicting txs rejected at admission and at block commit" | proven |
| Duplicate/replay transfer and nonce | `tests/attacks.test.js`: "replay: the same signed transfer cannot be applied twice on one chain"; "cross-chain transfer replay: a signature for chain A is rejected on chain B"; `tests/hybrid-mining-pipeline.test.js`: "B118 p2p share: reused nonce rejected" | proven |
| Settlement hold/refund/failure | `tests/piece18-settlement-mempool.test.js`: "P18: network failure refunds the full hold; no hold stays locked"; "P18: execution failure charges real execution cost only and refunds excess"; "P18: double debit is refused with FEE_DOUBLE_DEBIT after restart" | proven |
| Crash and restart recovery | `tests/piece18-settlement-mempool.test.js`: "P18: crash between charge and settlement log write recovers consistently on restart"; "P18: Selected tx survives restart, re-enters mempool, applies once and keeps its fee record"; `tests/network.test.js`: "sync crash recovery uses real ChainNode startup replay (JSON storage)" | proven |
| Mempool caps and disk full | `tests/piece18-settlement-mempool.test.js`: "P18: mempool count/byte caps and disk-full leave previous good state intact"; "P18: mempool persistence failure stops the node (fails closed) with its stable code"; `tests/piece19-durable-store-lifecycle.test.js`: "P19: exhausted budgets refuse with stable codes; config is validated" | proven |
| Durable ledger batch and reload | `tests/b114-ledger-durability.test.js`: "B114: batchTransfer failure leaves no partial state in memory or file"; "B114: ledger reload from disk preserves balances exactly"; `tests/piece29-supply-inflation.test.js`: "P29 supply is conserved across many blocks, restart and full replay with exact issuance and burn" | proven |
| EVM-on-economics settlement debit | **NO TEST** (owner decision; EVM stays OFF) | missing |

Area verdict: **proven** for SNN tx lifecycle, settlement, ledger and replay;
EVM economics integration remains an open owner decision and untested.

## 6. Consensus and validators (Phase 3)

| Item | Exact test file and test name | Verdict |
|---|---|---|
| Durable vote/lock/proposal safety and restart | `tests/consensus-safety.test.js`: "validator vote intent survives restart and permits only an identical re-sign"; "startup rejects a replayed chain that conflicts with a durable lock"; "a restored lock with a forged polka is rejected before the validator signs or gossips a proposal" | proven |
| No two conflicting blocks finalized | `tests/consensus-finality.test.js`: "finality monotonic: cannot record below finalized"; "forkChoice rejects crossing finality"; `tests/security/b103-consensus-adversarial.test.js`: "B103: conflicting commitments at same height rejected"; "B103: finality persists across restart" | proven |
| Competing blocks / finalized prefix | `tests/piece22-competing-blocks.test.js`: "P22 competing blocks: a finalized block is never replaced and conflicting finality is refused with its code"; "P22 competing blocks: a candidate below or conflicting with a finalized checkpoint is refused" | proven |
| Partition, duplicate and lost messages | `tests/piece22-messages-partition.test.js`: "P22 messages: duplicate and out-of-order messages apply once and drain after the missing height arrives"; "P22 messages: finalization is idempotent and double finalization is refused"; "P22 partition: missing messages over a window give deterministic partitioned state and refuse substitution" | proven |
| Fault recovery and convergence | `tests/piece22-recovery-matrix.test.js`: "P22 fault matrix: four nodes with down, slow, restarted, partitioned and two-down faults converge to one tip"; `tests/long-outage-load.test.js`: "a validator frozen through a burst of transfers under 10% loss catches up to the exact same chain" | proven |
| Validator set change safety | `tests/piece22-validator-set.test.js`: "P22 validator set: votes and blocks signed outside the epoch set are refused with stable codes"; "P22 validator set: a change cannot lower quorum, and a second change while one is pending is refused"; "P22 validator set: finality set mismatch and conflicting change commitment are refused" | proven |
| Slashing once and durable recovery | `tests/slashing-ledger.test.js`: "applySlash applies penalty once"; "checkDoubleSlash"; "durable persistence + recovery" | proven |
| Hybrid election randomness and exclusion | `tests/piece20-hybrid-elections.test.js`: "P20: different chain state or round never reuses randomness"; "P20: tampered candidate list is refused with its stable code"; "P20: validator outside the elected set is refused"; "P20: node restart mid-round restores the same election deterministically" | proven (opt-in module; default legacy) |
| Roles, anchors and duty conflicts | `tests/piece21-roles-anchors.test.js`: "P21: banned, evidence-flagged and equivocation peers are excluded and re-admission is explicit"; "P21: assignment randomness is never reused across rounds and old assignments cannot replay"; "P21: producer/validator/anchor conflict of interest is refused" | proven (isolated module; flags OFF) |
| VRF proposer policy behind OFF switch (B138) | `tests/vrf-proposer-policy.test.js`: "VRF proposer policy is off by default and reports disabled"; "switch off gives a proposer sequence byte-identical to the current rule"; "switch on is deterministic across nodes, verifies proof, rejects tampered proof"; "missing VRF proof fails closed" | proven (isolated policy, switch OFF) |
| Validator registry / operator Sybil policy behind OFF switch (B138) | `tests/validator-registry-policy.test.js`: "validator registry is off by default and current set is accepted"; "enabled registry rejects an operator above the limit"; "ambiguity fails closed" | proven (isolated policy, switch OFF) |
| VRF or validator registry activated on a real genesis/network | **NO TEST** (both switches default OFF; not activated on any network) | missing |
| Independent multi-operator testnet | **NO TEST** (multi-process tests run on one host; no independent operators) | missing |

Area verdict: **partial** — durable safety, finality, partitions, opt-in
elections and the OFF-switch VRF/validator-registry policies are proven; those
policies activated on a real network and an independent multi-operator testnet
are missing.

## 7. EVM (Phase 4)

| Item | Exact test file and test name | Verdict |
|---|---|---|
| EVM stays disabled by default | `tests/evm-tx.test.js`: "EVM transaction support is disabled by default"; `tests/evm-node-producer.test.js`: "Mainnet EVM remains disabled until a Mainnet gas policy is explicitly configured"; `tests/piece24-evm-read-api.test.js`: "all new read methods fail closed outside EVM-enabled chains" | proven |
| Replay protection / nonce / chain binding | `tests/evm-replay-protection.test.js`: "an unprotected v=27/28 transfer is refused at block execution and changes no state"; "a chain-bound EIP-155 transfer still executes"; `tests/b36-evm-contracts.test.js`: "strict sequential nonce: stale and future nonces have printed error codes" | proven |
| Engine determinism and contract atomicity | `tests/b36-evm-contracts.test.js`: "deploy, call, store, emit logs, and result fields are deterministic"; "REVERT rolls back contract state and logs but still consumes gas and advances nonce"; "out-of-gas is clean: no state change, nonce advances, gas consumed" | proven |
| RPC contracts, receipts, logs, read API | `tests/piece23-evm-rpc-recovery.test.js`: "RPC deploy and call: code, storage, logs, receipt, logsBloom, receiptsRoot, eth_getLogs, eth_call and estimate"; "revert and out-of-gas travel through RPC with clean state, fees and nonce rules"; `tests/piece24-evm-read-api.test.js`: "bad read-API parameters fail closed with stable reason codes" | proven |
| Hard crash, stale pending and reorg durability | `tests/piece24-evm-durability.test.js`: "legacy, EIP-1559 and EIP-2930 contract transactions survive a hard crash and execute once"; "restart after a reorg that drops the contract block does not re-execute the old transaction"; `tests/piece23-evm-rpc-recovery.test.js`: "restart replays contract state and receipts, and a reorg removes them without double execution" | proven |
| Multi-node determinism and divergence | `tests/piece25-evm-multi-node-determinism.test.js`: "two independent nodes build identical EVM blocks across three runs from the same starting state"; "out-of-order and duplicate block delivery ends on the same state root, and divergence fails closed with BAD_STATE_ROOT" | proven |
| Wallet compatibility and RPC error shape | `tests/piece25-wallet-compatibility.test.js`: "wallet conformance: failure-side payloads reject with documented codes and never enter the mempool"; `tests/piece26-evm-rpc-error-shape.test.js`: "Piece 26: RPC decode errors carry stable data.reason and never enter the mempool" | proven |
| Disk full during EVM admission | `tests/piece24-evm-durability.test.js`: "disk full or write failure during EVM admission fails closed and does not accept the transaction" | proven |
| EVM history / tracing (`debug_trace*`, historical state) | **NO TEST** (not implemented) | missing |
| State proofs / light-client proof verification | **NO TEST** (no production node state-proof path; B137 added a wallet adapter state-proof check but added no test file) | missing |

Area verdict: **proven** for EVM engine, RPC, durability and determinism while
OFF by default; EVM history/tracing and state proofs are missing.

## 8. Performance and scaling (Phase 5)

| Item | Exact test file and test name | Verdict |
|---|---|---|
| Connection caps and queue bounds | `tests/piece28-peer-scale.test.js`: "P28: default connection caps reject per-peer and global overflow, stay bounded, and recover after mass disconnect"; "P28: per-peer queue cap and global queue cap fail closed with stable codes and no queue growth" | proven |
| EVM admission queue bound | `tests/piece27-evm-load-determinism.test.js`: "P27: concurrent async EVM admissions are bounded by the stable queue cap"; "P27: EVM block selection is identical for reversed cross-sender arrival order" | proven |
| Restart under load | `tests/piece28-restart-under-load.test.js`: "P28: forced restart mid block production with concurrent tx acceptance keeps blocks, balances, mempool, lifecycle and settlements consistent" | proven |
| Disk-full recovery across stores | `tests/piece27-disk-full-recovery.test.js`: "P27: node fails closed on mempool ENOSPC and restarts cleanly after space returns"; "P27: transition log ENOSPC refuses the append and recovers after space returns"; "P27: settlement log ENOSPC refuses the append and recovers after space returns" | proven |
| Mempool bounds and large-tx fairness | `tests/piece29-large-tx-fairness.test.js`: "P29 full mixed-size mempool: deterministic bounded order, huge tx shares block, all small txs progress"; "P29 byte-budget refusal keeps mempool state coherent and block count bounded" | proven |
| Bounded sync / timeouts | `tests/b120-startup-sync-bound.test.js`: "B120 startup sync is bounded when a peer is unreachable"; `tests/b121-bounded-sync.test.js`: "B121 bounded sync: slow or unresponsive peer does not exceed maxDurationMs" | proven |
| Long soak (hours/days, memory/FD growth) | **NO TEST** | missing |
| OS file-descriptor ceiling in production host | **NO TEST** (tests use a 512-connection default and an isolated benchmark; no OS `ulimit` ceiling test) | missing |
| Windows/macOS performance/device behavior | **NO TEST** (Linux container only; some tests skip `win32`) | missing |
| Real phone battery/thermal endurance | **NO TEST** (only simulated/supervisor threshold tests) | missing |

Area verdict: **partial** — caps, queueing, restart-under-load and ENOSPC are
proven; long soak, OS FD ceilings, Windows/macOS and real-device endurance are
not.

## 9. Economics and fees (Phase 6)

| Item | Exact test file and test name | Verdict |
|---|---|---|
| Authoritative fee arithmetic and rounding | `tests/piece29-small-transfer-rounding.test.js`: "P29 quote and hold arithmetic equal the authoritative policy at the smallest and largest fee"; "P29 fee split conserves every unit and never rounds a burn or treasury share upward" | proven |
| One charge across admission/commit/restart | `tests/piece29-fee-double-charge.test.js`: "P29 committed transfer charges once across admission, commit and restart with exact ledger deltas"; "P29 crash after committed charge but before settlement log write repairs once"; "P29 non-committed outcomes settle once with exact hold accounting and do not move committed ledger funds" | proven |
| Fee distribution work points and no double payment | `tests/piece29-fee-distribution.test.js`: "P29 committed fees split 90/5/5 across parent certificate work points exactly, with no double payment"; "P29 work-point split is exact, de-duplicated and counted once per height" | proven |
| No reward without committed block | `tests/piece29-fee-distribution.test.js`: "P29 no reward without a committed block: non-committed outcome moves no ledger funds"; "P29 miner reward is clamped to the pool and insufficient pool never mints" | proven |
| Supply conservation and emission boundaries | `tests/piece29-supply-inflation.test.js`: "P29 emission schedule numbers are unchanged and boundaries follow the documented rule"; "P29 supply is conserved across many blocks, restart and full replay with exact issuance and burn" | proven |
| Dynamic fee/full-parent and pending wait | `tests/piece29-fee-double-charge.test.js`: "P29 dynamic send fee from a full parent is covered by the admission hold and matches the ledger"; "P29 pending tx that waits across a higher-fee parent records the actual ledger debit" | proven |
| Smallest unit transfer | `tests/piece29-small-transfer-rounding.test.js`: "P29 smallest unit: 0.000001 SNN transfer is admitted and charged exactly once" | proven |
| B105/B106 harness consistency (not production) | `tests/piece29-fee-distribution.test.js`: "P29 B105 FeeWiring agrees with B104/policy arithmetic and conserves value on success and failure"; `tests/security/b106-evm-fee-block.test.js`: "B106: two executors same state root" | proven as harness only; **partial** for production claim |
| EVM fees on an economics chain | **NO TEST** (EVM stays OFF; owner decision) | missing |

Area verdict: **proven** for the SNN authoritative fee path, supply and
distribution; EVM-on-economics integration and production use of B105/B106 are
open owner decisions.

## NO TEST register (honest limitations)

| Limitation | Matrix status |
|---|---|
| Real internet / public TLS / NAT / lossy WAN | **NO TEST** |
| OS file-descriptor ceiling in the host environment | **NO TEST** |
| Windows/macOS behavior validation | **NO TEST** (Linux container; some tests explicitly skip `win32`) |
| Long soak (hours/days memory/FD/disk growth) | **NO TEST** |
| Real phone battery/thermal endurance | **NO TEST** (simulated limits only) |
| EVM history and tracing | **NO TEST** |
| State proofs / light-client state verification | **NO TEST** (B137 wallet multi-node proof check has no test file) |
| Independent multi-operator testnet | **NO TEST** |
| Four independent witness operators / real HSM token | **NO TEST** |
| Peer reputation file rollback of a permanent ban | **partial / NO TEST** |
| Whole-directory restore (state and sidecar together) | **NO TEST** (requires independent anchor) |
