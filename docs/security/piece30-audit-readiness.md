# Piece 30 audit readiness package

Base: `c2bf41a4e06c2fc3ae5fec111a07b73f7e651e69` (Piece 29 / #1167).
Date: 2027-01-02.
Status: verification and audit-readiness preparation only. Mainnet is not
authorized. No Genesis, consensus rule, `transactionsRoot`, block format, fee
ratio, mainnet economics, bridge or feature flag was changed. EVM and all
feature flags remain OFF.

## 1. Scope for an external reviewer

### Authoritative modules and entry points

| Area | Files | Entry points |
|---|---|---|
| Node/HTTP/peer server | `node/chain-node.js`, `node/node.js`, `node/tls.js`, `node/handshake.js`, `node/peerbook.js`, `node/security-pipeline.js` | `ChainNode.init()`, `ChainNode.close()`, `createHttpServer()`, routes `/hello`, `/blocks`, `/sync`, `/tx`, `/block`, `/consensus`, `/evidence`, `/rpc`, `/admission/challenge`, `/submit-share`, `/status`, `/mining/*`, `/evm-tx` |
| P2P admission and Hashcash | `node/p2p-request-admission.js`, `node/p2p-admission-hashcash.js`, `node/p2p-admission-solver.js`, `node/p2p-network-paths.js`, `node/durable-admission-replay-ledger.js` | `issueAdmissionChallenge()`, `solveAdmissionChallenge()`, `requireInboundAdmission()`, `DurableAdmissionReplayLedger.consume()` |
| P2P protection | `node/p2p-message-limits.js`, `node/p2p-rate-limits.js`, `node/p2p-replay-ledger.js`, `node/p2p-sybil-guard.js`, `node/p2p-source-diversity.js`, `node/p2p-ddos-guard.js`, `node/peer-reputation.js` | request ingress pipeline, `P2PDDoSGuard`, `PeerReputationLedger.recordOffense()/load()/save()` |
| Durable stores and recovery | `node/atomic-store-file.js`, `node/store-generations.js`, `node/store-recovery.js`, `node/storage-lock.js`, `node/witness-highwater-store.js`, `node/durable-admission-replay-ledger.js`, `node/mining-lease-store.js`, `node/signer-evidence-store.js` (and related signer stores), `node/reward-claim-store.js`, `node/anchor-quorum-store.js`, `node/consensus-safety.js` | store constructors/load/open, `verifyHighWater()`, `StorageLock.acquire()/release()`, `ChainNode` startup recovery |
| Transaction lifecycle and ledger | `node/tx-lifecycle.js`, `node/tx-transition-log.js`, `node/tx-settlement-log.js`, `node/mempool.js`, `js/ledger.js`, `chain/core.js` | `ChainNode.submitTx()`, `commitBlock()`, `replayChain()`, `applyBlock()`, `TxLifecycle`, settlement/hold APIs |
| Fees and economics | `econ/fee-policy.js`, `econ/fee-model.js`, `econ/fees-v11.js`, `econ/mining-emission.js`, `econ/validator-work-points.js`, `econ/economic-rewards.js`, `chain/core.js`, `js/ledger.js` | `quoteFee()`, `FeeModel.hold()/settle()`, `settleEconomics()`, `miningRewardFor()`, `applyUserTx()`, `Ledger` |
| Consensus and validators | `chain/consensus.js`, `chain/weights.js`, `chain/forkchoice.js`, `node/consensus-safety.js`, `node/consensus-finality.js`, `node/competing-blocks.js`, `node/validator-set-policy.js`, `consensus/validator-registry-policy.js`, `consensus/vrf-proposer-policy.js`, `node/fault-message-buffer.js`, `node/partition-detector.js`, `node/consensus-recovery.js`, `node/slashing-ledger.js`, `node/owner-key-consensus.js`, `node/stage5-integration.js` | `Consensus`, `ConsensusSafetyStore.load()/markCommitted()`, `FinalityTracker.recordCommitment()/acceptBlock()`, `OwnerKeyRegistry`, `OwnerReplayGuard`, `Stage5Integration`, B138 VRF proposer/validator-registry policy switches (default false) |
| Hybrid elections and randomness | `chain/hybrid-elections.js`, `node/round-beacon.js`, `node/hsp/quantum-walk-sampling.js`, `node/p2p-timing-jitter.js`, `consensus/committee-sampling-policy.js` | `deriveElectionRandomness()`, `electRound()`, `RoundBeacon.commit()/reveal()/finalize()/verify()`, `sampleCandidates()` |
| EVM (OFF by default) | `evm/engine.js`, `evm/execute.js`, `evm/state.js`, `evm/state-manager.js`, `evm/typed-tx.js`, `chain/receipts.js`, `node/jsonrpc.js` | EVM-enabled chain only; `eth_sendRawTransaction`, `eth_call`, `eth_estimateGas`, `eth_getCode`, `eth_getLogs`, read APIs; `/evm-tx` rejects unless enabled |
| Witness / anti-rollback signer | `node/witness-server.js`, `node/signer-witness-https.js`, `node/witness-authority-highwater-store.js`, `node/witness-authority-*.js`, `node/signer-anti-rollback-witness.js`, `node/signer-startup-evidence-gate.js` | witness HTTPS routes, `advance`, `updateDigest`, `signer startup gate` |

Outside this audit request: Mainnet distribution, bridge, hardware HSM
certification, mobile app store packaging and public-internet deployment.

## 2. Authoritative fee path

This is the Piece 29 verified path and is unchanged by Piece 30.

1. `econ/fee-policy.js` is the single arithmetic source: send-fee bounds,
   utilisation-only dynamic fee, execution-fee ceiling per 100 units, the
   90/5/5 split with the rounding remainder in the validators bucket, and the
   miner-reward clamp.
2. `econ/fee-model.js` (`FeeModel`, `FeeHold`, `quoteFee`) owns hold/settlement
   outcomes and refuses a second debit with `FEE_DOUBLE_DEBIT` or
   `FEE_MODEL_OVERCHARGE`.
3. `node/chain-node.js` (Piece 18) holds, settlement log and reconciliation use
   the same policy. `chain/core.js` (`applyUserTx`, `settleEconomics`) applies
   the debit and distribution inside a committed block. `js/ledger.js` keeps
   integer micro-SNN balances and enforces the supply invariant on every move.
4. B104 `node/dynamic-unified-fees.js` delegates arithmetic to
   `econ/fee-policy.js`; tests compare its output with the policy.
5. B105 `node/fee-wiring.js` and B106 `node/evm-fee-block.js` are standalone
   harnesses, not the production settlement path. `node/economic-rewards.js`
   `RewardDistributor.splitFee()` is a helper and gives the rounding remainder
   to validators like `splitBaseFee()`.

Authoritative evidence: `tests/piece29-fee-double-charge.test.js`,
`tests/piece29-fee-distribution.test.js`,
`tests/piece29-small-transfer-rounding.test.js`,
`tests/piece29-supply-inflation.test.js`,
`tests/piece29-large-tx-fairness.test.js`, and
`tests/piece18-settlement-mempool.test.js`.

## 3. Authoritative randomness path

### Consensus / validator election

- Default production election rule: legacy deterministic `proposerFor` in
  `chain/weights.js`; existing Testnet consensus is unchanged.
- Opt-in Phase 3.1 rule: `chain/hybrid-elections.js` is the single authoritative
  randomness source when `electionRule: "hybrid-pow-pos-v1"` is configured
  before Genesis. Seed domain:
  `SNN-HYBRID-ELECTION-RANDOMNESS-v1|chainId|genesisHash|height|round|parentHeight|parentHash|candidateSetCommitment`.
  It is public hash-based beacon randomness, not a VRF.
- `chain/vrf.js` is an RFC 9381 TAI implementation with reference vectors.
  B138 added `consensus/vrf-proposer-policy.js` behind the default-false
  `consensus.vrfProposer.enabled` switch; when OFF, the existing `proposerFor`
  rule runs unchanged. The VRF path is not activated on any network and has not
  passed independent cryptographic review; `node/verified-committee-randomness.js`
  remains an unwired committee ECVRF helper (`SNN-COMMITTEE-SEED-v1`). The VRF
  safety gate remains closed.

### P2P peer selection and ordering (not consensus)

- B136 `node/round-beacon.js` is a commit-reveal beacon for P2P round sampling.
  Every participant commits before revealing; a reveal must match its commit;
  a missing or tampered beacon fails closed. It does not select validators,
  produce blocks, or change Genesis/economics.
- `node/hsp/quantum-walk-sampling.js` is a classical deterministic walk wiring
  into mining peer selection and sync peer ordering. `node/p2p-timing-jitter.js`
  adds bounded jitter. B136 provides no mixnet, anonymity, Sybil or
  quantum-security claim.
- Piece30 adds adversarial commit/reveal and seed-recomputation tests in
  `tests/piece30-round-beacon-adversarial.test.js`.

## 4. Stable reason codes and meanings

The authoritative lists are the constants in each module. The tables below
cover the refusal codes an external reviewer will encounter on the production
paths.

### Admission, Hashcash and replay ledger

| Code | Meaning |
|---|---|
| `ADMISSION_PROOF_REQUIRED` | Request is missing the admission proof/challenge headers. |
| `ADMISSION_CHALLENGE_INVALID` | Challenge is malformed, expired, future-dated or has a bad MAC/scope. |
| `ADMISSION_SCOPE_INVALID` / `ADMISSION_SCOPE_MISMATCH` | Challenge scope is invalid or does not match method/path/purpose. |
| `ADMISSION_MAC_INVALID` | Challenge authentication tag does not verify under the node secret. |
| `ADMISSION_PAYLOAD_BYTES_INVALID` / `ADMISSION_PAYLOAD_MISMATCH` | Request body bytes are invalid or differ from the challenge digest. |
| `ADMISSION_SOLUTION_INVALID` / `ADMISSION_WORK_INSUFFICIENT` | Hashcash solution is malformed or below the required difficulty. |
| `ADMISSION_REPLAY_DETECTED` | Challenge nonce/proof was already consumed. |
| `ADMISSION_UNAVAILABLE` | Admission verifier/secret/ledger is not ready. |
| `ADMISSION_LEDGER_ROLLBACK` | Persisted proof ledger sequence is behind its high-water sidecar. |
| `ADMISSION_LEDGER_SIDECAR_MISSING` / `ADMISSION_LEDGER_SIDECAR_CORRUPT` / `ADMISSION_LEDGER_SIDECAR_TOO_LARGE` / `ADMISSION_LEDGER_HASH_MISMATCH` | High-water sidecar is missing, corrupt, oversized or disagrees with the state hash. |
| `ADMISSION_LEDGER_STATE_MISSING` | Sidecar exists but the ledger file is missing. |
| `ADMISSION_LEDGER_IDENTITY_MISMATCH` | Ledger belongs to a different node data-directory identity. |
| `ADMISSION_LEDGER_CORRUPT` / `_CORRUPT_JSON` / `_CORRUPT_HASH` / `_CORRUPT_SEQUENCE` / `_PARTIAL_TAIL` | Ledger is malformed, has a bad hash chain, bad sequence or partial tail. |
| `ADMISSION_LEDGER_DUPLICATE_NONCE` | Ledger contains a duplicate nonce with a valid hash chain. |
| `ADMISSION_LEDGER_CAPACITY_EXCEEDED` / `ADMISSION_LEDGER_TOO_LARGE` / `ADMISSION_LEDGER_UNSAFE_FILE` | Ledger exceeded entry/byte budget or failed file-safety checks. |
| `ADMISSION_LEDGER_POISONED` / `_WRITE_FAILED` / `_SIDECAR_WRITE_FAILED` / `_READ_FAILED` / `_CLOSED` | Ledger write/read failed or the writer was poisoned after an uncertain write. |
| `ADMISSION_LEDGER_STORAGE_LOCK_REQUIRED` / `_STORAGE_LOCK_LOST` | Ledger requires the node storage lock and refuses after lock loss. |
| `ADMISSION_LEDGER_CONFIG_INVALID` / `ADMISSION_LEDGER_INPUT_INVALID` | Invalid ledger config or input shape. |

### Reward claims

| Code | Meaning |
|---|---|
| `REWARD_CLAIM_SIGNATURE_REQUIRED` / `REWARD_CLAIM_SIGNATURE_INVALID` | Claim signature/public key missing or hybrid signature invalid. |
| `REWARD_CLAIM_IDENTITY_INVALID` / `_IDENTITY_MISMATCH` / `_MINER_MISMATCH` | Claim identity or miner identity does not match the public key/request. |
| `REWARD_CLAIM_REPLAY` | Signature was already used for another claim. |
| `REWARD_SECURITY_DUPLICATE_CREDIT` | Claim for the same identity/height/block already exists. |
| `REWARD_CLAIM_IDEMPOTENCY_REPLAY` | Idempotency key was already processed with a conflicting request. |
| `REWARD_CLAIM_BLOCK_NOT_FINAL` / `_BLOCK_NOT_IN_CHAIN` | Claimed block is not final or not in the canonical chain. |
| `REWARD_CLAIM_PEER_BLOCKED` / `_RATE_LIMITED` / `_PEER_INVALID` | Claim peer is blocked, rate-limited or invalid. |
| `REWARD_CLAIM_ROLLBACK` | Restored claim file is behind its high-water sidecar (Piece 30). |
| `REWARD_CLAIM_SIDECAR_MISSING` / `_SIDECAR_CORRUPT` / `_STATE_HASH_MISMATCH` | Claim high-water sidecar is missing, invalid or disagrees with the state hash (Piece 30). |
| `REWARD_CLAIM_WRITE_VERIFY_FAILED` / `REWARD_CLAIM_CONFIG_INVALID` / `_HEIGHT_INVALID` / `_HASH_INVALID` / `_PUBKEY_INVALID` | Write verification failed or claim input/config is invalid. |

### Anchor checkpoints

| Code | Meaning |
|---|---|
| `ANCHOR_STORE_ROLLBACK` | Restored anchor ledger sequence is behind its high-water sidecar (Piece 30). |
| `ANCHOR_STORE_SIDECAR_CORRUPT` / `_STATE_HASH_MISMATCH` / `_IDENTITY_MISMATCH` | Anchor high-water sidecar is corrupt, disagrees with state hash or belongs to another chain/genesis identity (Piece 30). A valid legacy ledger without a sidecar is adopted on open and gets a fresh sidecar. |
| `ANCHOR_STORE_CORRUPT` / `_FULL` / `_LOCKED` / `_POISONED` / `_CLOSED` | Anchor ledger malformed, at capacity, locked, poisoned or closed. |
| `ANCHOR_STORE_WRITE_FAILED` / `_IO_ERROR` / `_CONFIG_INVALID` | Anchor store write, I/O or configuration failure. |
| `ANCHOR_QUORUM_SHORTFALL` / `ANCHOR_DUPLICATE_SIGNER` / `ANCHOR_UNKNOWN_SIGNER` / `ANCHOR_SIGNATURE_INVALID` | Checkpoint quorum is short, has duplicate/unknown signer or invalid signature. |
| `ANCHOR_CHECKPOINT_DUPLICATE` / `_STALE` / `_EQUIVOCATION` / `_PREVIOUS_MISMATCH` | Checkpoint is replayed, older than highest, conflicts at same counter or breaks previous hash. |
| `ANCHOR_STATE_ROOT_MISMATCH` / `ANCHOR_CHAIN_MISMATCH` / `ANCHOR_POLICY_VERSION_MISMATCH` | Checkpoint state root, chain/genesis or policy version differs. |
| `ANCHOR_POLICY_INVALID` / `_THRESHOLD_INVALID` / `_INDEPENDENCE_INVALID` | Anchor policy is malformed, weak threshold or non-independent anchors/keys. |
| `ANCHOR_REVOCATION_*` | Revocation fields, signer, key, duplicate or signature failure. |

### Mining lease and submissions

| Code | Meaning |
|---|---|
| `MINING_LEASE_UNKNOWN` / `MINING_LEASE_REQUEST_CONFLICT` / `MINING_LEASE_EXPIRED` / `MINING_LEASE_EXPIRY_INVALID` | Lease request unknown, conflicts with prior parameters, expired or invalid expiry. |
| `MINING_LEASE_RANGE_EXHAUSTED` / `MINING_LEASE_INPUT_INVALID` / `MINING_LEASE_RESPONSE_INVALID` | Nonce range exhausted or lease input/response invalid. |
| `MINING_LEASE_STORE_ROLLBACK` / `_SIDECAR_MISSING` / `_SIDECAR_CORRUPT` / `_STATE_MISSING` / `_HASH_MISMATCH` / `_IDENTITY_MISMATCH` | Lease store high-water rollback/corruption/identity checks fail closed. |
| `MINING_LEASE_LEDGER_CORRUPT` / `_PARTIAL_TAIL` / `_CORRUPT_JSON` / `_CORRUPT_HASH` / `_CORRUPT_SEQUENCE` / `_CORRUPT_DUPLICATE` / `_TOO_LARGE` | Lease ledger malformed, duplicate, oversized or breaks hash chain. |
| `MINING_LEASE_STORE_FULL` / `_LOCKED` / `_POISONED` / `_CLOSED` / `_WRITE_FAILED` / `_IO_ERROR` / `_CONFIG_INVALID` | Lease store capacity, lock, poison or I/O refusal. |
| `MINING_SUBMISSION_DUPLICATE` / `_CONFLICT` / `_NONCE_OUT_OF_RANGE` / `_INPUT_INVALID` | Submission replay/conflict/out-of-range/malformed input. |

### Transactions, fees, settlement and ledger

| Code | Meaning |
|---|---|
| `TX_TRANSITION_ILLEGAL` / `TX_TRANSITION_TERMINAL` / `TX_UNKNOWN` / `TX_UNKNOWN_STATE` / `BAD_TX_ID` | Transaction transition is illegal, terminal, unknown or has malformed ID/state. |
| `TX_LIFECYCLE_FULL` / `TX_LOG_CHAIN_MISMATCH` / `TX_LOG_STATE_MISMATCH` | Lifecycle table full or durable log disagrees with chain/state. |
| `TX_COMMITTED_AFTER_LOCAL_EXPIRY` / `TX_RECOVERY_*` | Chain committed a tx locally expired, or crash recovery found inconsistent/non-committed state. |
| `FEE_DOUBLE_DEBIT` / `FEE_MODEL_OVERCHARGE` | Fee hold would be settled twice or charged above policy. |
| `FEE_MODEL_HOLD_NOT_FOUND` / `FEE_MODEL_HOLD_INVALID` / `FEE_MODEL_AMOUNT_INVALID` / `FEE_MODEL_OUTCOME_INVALID` | Hold missing/invalid, amount invalid or settlement outcome invalid. |
| `ADMISSION_FEE_CANCELLED` / `_EXECUTED` / `_EXPIRED` / `_REFUNDED_NETWORK_FAILURE` | Settlement outcome classification for admission fee. |
| `EXECUTION_COST_REAL` / `_REAL_FAILED` / `_ZERO_NOT_EXECUTED` / `EXECUTION_COST_NONE_NETWORK_FAILURE` | Execution-cost classification (actual on failure, zero when not executed, none on network failure). |
| `MEMPOOL_FULL` / `MEMPOOL_BYTES_FULL` | Live mempool entry/byte cap reached. |
| `TOO_LARGE` / `BAD_ECONOMICS` | Block/transaction exceeds size bound or economics application fails closed. |

### Consensus, finality and owner authorization

| Code | Meaning |
|---|---|
| `CONSENSUS_SAFETY_JOURNAL` / `_CORRUPT` / `_ROLLBACK` / `_MIGRATION_REQUIRED` | Safety journal unreadable/malformed, rolled back, or requires explicit migration. |
| `CONSENSUS_DOUBLE_SIGN_BLOCKED` / `CONSENSUS_LOCK_CONFLICT` / `CONSENSUS_PROPOSAL_CONFLICT` / `CONSENSUS_ROUND_REGRESSION` | Validator would double-sign, conflicts with durable lock/proposal, or regresses round. |
| `FINALITY_CONFLICT` / `FINALITY_REGRESSION` / `FINALITY_REORG_FORBIDDEN` / `REORG_TOO_DEEP` | Conflicting finality, finality regression, forbidden reorg or reorg past configured limit. |
| `FINALITY_NO_QUORUM` / `FINALITY_CERT_INVALID` / `FINALITY_BELOW_FINALIZED` / `FINALITY_REJECT_FINALIZED` | Missing quorum, invalid certificate, below finalized height or attempt to reject finalized block. |
| `CHECKPOINT_CONFLICT` / `CHECKPOINT_STALE_CHAIN` / `CHECKPOINT_STALE` / `FINALITY_CORRUPT` / `FINALITY_UNRECOVERABLE` | Checkpoint conflict/stale chain, stale checkpoint, corrupt or unrecoverable finality state. |
| `FINALITY_*_INVALID` / `FINALITY_EVIDENCE_*` | Finality input, validator set, proposer, round, hash, height, power, evidence or online fields invalid. |
| `OWNER_THRESHOLD_NOT_MET` / `OWNER_DUPLICATE_SIGNER` / `OWNER_SIGNATURE_INVALID` | Owner consensus authorization lacks threshold, repeats signer or has invalid signature. |
| `OWNER_REPLAY_DETECTED` / `OWNER_REPLAY_STATE_CORRUPT` / `OWNER_ROLLBACK_DETECTED` | Owner operation replayed, replay state corrupt or rollback detected. |
| `OWNER_KEY_UNKNOWN` / `_REVOKED` / `_EXPIRED` / `_INVALID` / `_NOT_FOUND` / `OWNER_KEY_DUPLICATE` | Owner signing key unknown, revoked, expired, invalid, missing or duplicated. |
| `OWNER_*_INVALID` / `OWNER_REGISTRY_INVALID` / `OWNER_CONSENSUS_TIME_*` | Owner operation fields, registry, chain/time/operator input invalid or missing. |
| `CONSENSUS_FINALITY_DISABLED` / `OWNER_AUTHORIZATION_MISSING` / `INTEGRATION_CONFIG_INVALID` | Stage 5 finality disabled, owner authorization missing or integration config invalid. |

### P2P protection, security pipeline and reputation

| Code | Meaning |
|---|---|
| `P2P_MESSAGE_TOO_LARGE` / `TOO_LARGE` / `P2P_BAD_CONTENT_LENGTH` | Message exceeds configured size or has invalid content length. |
| `P2P_TIMEOUT_EXCEEDED` / `RATE_LIMITED` / `P2P_PUBKEY_RATE_LIMITED` / `P2P_CONNECTION_RATE_LIMITED` / `P2P_ROUTE_RATE_LIMITED` | Request timeout or per-peer/route/connection rate limit. |
| `P2P_PEER_QUEUE_FULL` / `P2P_QUEUE_FULL` / `P2P_PEER_OUTSTANDING_LIMIT` / `P2P_GLOBAL_OUTSTANDING_LIMIT` | Per-peer/global queue or outstanding-request cap. |
| `P2P_PEER_CONNECTION_LIMIT` / `P2P_GLOBAL_CONNECTION_LIMIT` | Per-peer or global connection cap. |
| `P2P_REPLAY_DETECTED` / `ENVELOPE_SEQ_REPLAY` / `ENVELOPE_REPLAY_WINDOW` / `NONCE_ALREADY_USED` | Message/sequence/nonce replay or outside replay window. |
| `PEER_BANNED` / `PEER_GUARD_BANNED` / `PEER_GUARD_BANNED` | Peer reputation/guard has banned the peer. |
| `PEER_REPUTATION_CONFIG_INVALID` / `_STORE_CORRUPT` / `_STORE_READ_FAILED` / `_STORE_TOO_LARGE` / `_STORE_UNSAFE` / `_STORE_WRITE_FAILED` / `_GENERATION_FAILED` | Reputation store config, corruption, unsafe file, read/write or generation failure. |
| `PEER_ID_INVALID` / `PEER_OFFENSE_UNKNOWN` / `PEER_REPUTATION_TIME_INVALID` | Peer ID invalid, offence code unknown or clock invalid. |
| `SIGNATURE_INVALID` / `HYBRID_SIGNATURE_INVALID` / `POST_QUANTUM_SIGNATURE_REQUIRED` / `BAD_SIGNATURE` | Classic/hybrid signature invalid or PQ signature required. |
| `ENVELOPE_REQUIRED` / `ENVELOPE_GUARD_UNAVAILABLE` / `ENVELOPE_PEER_MISMATCH` | Signed envelope required, guard unavailable or peer mismatch. |
| `RATE_LIMIT_UNAVAILABLE` / `P2P_RATE_LIMIT_UNAVAILABLE` / `SECURITY_REJECTED` | Rate limiter unavailable or unified security pipeline rejected. |

### EVM and JSON-RPC (EVM OFF by default)

| Code | Meaning |
|---|---|
| `EVM_DISABLED` / `BAD_EVM_TX` / `MEMPOOL_FULL` / `MEMPOOL_BYTES_FULL` | EVM path disabled, malformed EVM transaction, or mempool cap. |
| `INVALID_HEX_QUANTITY` / `BAD_CALL_DATA` / `BAD_BLOCK_TAG` / `BAD_CALL_OBJECT` / `BAD_ACCESS_LIST` / `BAD_CALL_GAS` / `FROM_REQUIRED` | RPC call/filter input shape invalid. |
| `INSUFFICIENT_BALANCE` / `EVM_REVERT` / `EVM_OUT_OF_GAS` / `EVM_EXECUTION_FAILED` / `EVM_SIMULATION_FAILED` | Call simulation or execution refusal. |
| `GAS_TOO_LOW` / `INITCODE_TOO_LARGE` / `BAD_ADDRESS` / `BAD_GAS_PRICE` / `UNSIGNED_TX` / `UNPROTECTED_SIGNATURE` | EVM transaction validation refusal. |
| `BAD_FILTER` / `BAD_FILTER_FIELD` / `BAD_FILTER_BLOCK` / `FILTER_RANGE_TOO_LARGE` / `BAD_FILTER_ADDRESS` / `BAD_FILTER_TOPICS` / `BAD_FILTER_TOPIC` / `FILTER_RESULT_TOO_LARGE` | `eth_getLogs` filter refusal. |
| `METHOD_NOT_FOUND` | Unsupported RPC method (for example EIP-191/EIP-712 signing methods). |
| `BAD_STATE_ROOT` / `REORG_TOO_DEEP` | Replayed state root mismatch or reorg beyond limit. |

### Witness, hybrid elections and fault-policy modules

| Code | Meaning |
|---|---|
| `PARTICIPANT_*` / `ELECTION_*` / `COMMITTEE_VRF_*` | Piece 20/21 participant/election/VRF refusal codes (flags OFF / VRF unwired). |
| `COMPETING_BLOCK_*` / `VALIDATOR_SET_*` / `MESSAGE_*` / `PARTITION_*` / `RECOVERY_*` | Piece 22 isolated fault-policy refusal codes (flags OFF). |
| `BEACON_*` | Round beacon refusal (`BEACON_COMMIT_MISSING`, `BEACON_REVEAL_MISMATCH`, `BEACON_REVEAL_MISSING`, `BEACON_NO_COMMITS`, etc.). |
| `VRF_PROPOSER_*` / `VALIDATOR_REGISTRY_*` / `OPERATOR_*` | B138 OFF-switch VRF proposer and validator-registry policy refusal/validation codes. |
| `STARTUP_ROLLBACK_DETECTED` / `WITNESS_HIGHWATER_*` / `EVIDENCE_STORE_*` | Startup rollback guard and witness/evidence store refusal. |
| `P2P_SOURCE_*` / `P2P_SOURCE_INBOUND_LIMIT` | Source diversity/inbound source cap refusal. |
| `PEER_NOT_ALLOWED` / `HYBRID_TRANSPORT_UNAVAILABLE` / `SHARE_*` | Peer allowlist or `/submit-share`/mining share refusal. |

## 5. Owner decisions still open

These are recorded, not silently changed. Existing defaults and feature flags
remain unchanged.

| Decision | Current state |
|---|---|
| Mainnet launch | Not authorized; needs independent audit and explicit owner decision (`docs/MAINNET-DECISION.md`). |
| External independent audit | Not yet performed. |
| Hardened hybrid election activation | `hybrid-pow-pos-v1` is opt-in and default `legacy`; owner must approve rule version, minimum stake, validator count, candidate exclusion/local-ban policy, parent-hash grinding assumptions, independent hash-randomness review and network activation plan. |
| VRF proposer / validator registry activation | B138 prepared `consensus/vrf-proposer-policy.js` and `consensus/validator-registry-policy.js` behind default-false switches; both await owner decision, are not activated on any network, and the VRF path lacks independent cryptographic review. |
| Stricter role separation | Piece 21 independent-duty separation conflicts with Piece 20's elected-producer-in-roster rule; reconciling and activating requires owner decision; participant/anchor policy flags default OFF. |
| Fault-stability policies | Piece 22 canonical tie rule, set-change quorum/epoch model, message-buffer limits, partition thresholds and recovery policy all default OFF and need separate activation approval. |
| EVM public Testnet / Mainnet usage | EVM remains OFF; public Testnet use needs owner approval and independent audit; Mainnet EVM requires an explicit gas policy; bridge needs a separate decision. |
| EVM fees on an economics chain | Unknown/incomplete interaction: on an economics-enabled chain an EVM transfer fails `BAD_ECONOMICS` without SNN fee-address balance; owner must define how EVM gas fees fund the SNN split before enabling both. |
| B105/B106 harnesses | Not authoritative production settlement; whether to retire or wrap them around Piece 18 is an architecture/owner decision. |
| Non-committed fee records | Local cancel/failure/expiry records do not debit the ledger because holds are off-ledger and fees are collected only in a committed block; changing that alters economics/state transitions. |
| Emission height 0 | `settleEconomics` pays rewards from height 1; the height-0 100 SNN slot is never paid (59,999,900 of 60,000,000 budget paid); changing issuance timing needs owner approval. |
| `blockLimits.maxBytes` | Enforced at `applyBlock`, not trimmed by `assemble`; assembling to byte limit is a follow-up decision. |
| Peer reputation rollback | B130 store fails closed on corrupt files and has generations, but no high-water sidecar detects restoring an older `peer-reputation.json` to clear a permanent ban. Adding rollback protection changes persistence/recovery design and needs owner decision. |
| Whole-directory restore | Restoring state and sidecar together is out of scope without an independent external anchor; no mechanism is claimed to detect it. |
| Real HSM / real Android device / incident rehearsal | Still open in `docs/known-gaps.md`; software paths only. |
| Tokenomics numbers | Mainnet distribution and economic parameters remain open per `docs/owner-decisions.md` and `docs/economics/implementation-gaps.md`; no Genesis numbers were written by Piece 30. |

## 6. Defects found and fixed inside the existing design (Piece 30)

1. **Reward claim file rollback** (`node/reward-claim-store.js`). The durable
   claim store recorded claims in an append-only JSONL file without a
   high-water mark. Restoring an older `reward-claims.jsonl` after restart let
   a previously accepted reward signature/claim be accepted again. Fixed by
   adding a durable `meta` sequence line and a sibling
   `reward-claims.jsonl.highwater.json` sidecar with state hash verification,
   fail-closed codes (listed above), and one-record crash-window repair. No
   block format, Genesis, consensus, fee or economics change.
2. **Anchor checkpoint ledger rollback** (`node/anchor-quorum-store.js`). The
   isolated anchor checkpoint store had hash chaining and corruption checks but
   no sidecar high-water mark; restoring an older valid ledger could reopen a
   stale checkpoint counter. Fixed with the shared atomic high-water sidecar
   and stable codes (listed above), preserving existing ledger format and
   lock/CAS behavior. This module remains not wired into consensus.

## 7. Known limitations (honest list)

- **Real internet/TLS:** tests use loopback sockets and local self-signed or
  pinned certificates. Public CA, NAT traversal, real WAN loss and third-party
  relay behavior are not tested.
- **OS file-descriptor ceilings:** tests exercise configured connection caps and
  isolated load; no test raises against a production host's OS `ulimit -n`.
- **Windows/macOS:** the suite runs in a Linux container. Some tests explicitly
  skip `win32`; Windows atomic-write behavior and macOS device behavior are not
  validated here.
- **Long soak:** no hours/days soak for memory, file descriptors, disk growth,
  compaction or leak behavior. Bounded simulations and restart tests are not a
  soak.
- **Phone battery/thermal endurance:** supervisor thresholds are tested with
  simulated claims; real Android/iOS battery, thermal throttling and background
  execution are not validated on devices.
- **EVM history/tracing:** historical state queries and debug tracing are not
  implemented and have no tests.
- **State proofs:** no production node light-client/state-proof verification
  path is implemented or tested. B137 added a wallet adapter multi-node
  head/state-proof check in `node/wallet-network-adapter.js`, but B137 added no
  test file for it. Witness light-client documents are design material, not
  proof of a live path.
- **Independent multi-operator testnet:** tests use multiple processes on one
  host; no independent operators, independent administrative domains or
  independent network paths.
- **Real HSM/PKCS#11 hardware:** software/module paths are tested; no hardware
  token is tested.
- **Independent witness deployment:** one local HTTPS witness service is
  exercised; four independent operators and production key custody are not
  deployed.
- **Peer reputation rollback:** corrupt-file refusal and generation recovery are
  tested; restoring an older valid reputation file to clear a ban is not
  detected by a high-water sidecar.
- **Whole-directory restore:** state plus sidecar restored together requires an
  independent external anchor and is not detected by local checks.
- **EVM-on-economics:** EVM remains OFF; combined EVM gas and SNN fee-split
  behavior is an open owner decision.
- **B105/B106:** standalone harnesses are tested for arithmetic consistency but
  are not production settlement.
- **No audit/Mainnet authorization:** passing tests do not claim security or
  production readiness; independent audit and owner approval remain required.
