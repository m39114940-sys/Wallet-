# Security Scenario Response Matrix

**Status:** Security design and operational requirements; not a claim that every control is implemented.
**Scope:** Hybrid PoW/PoS consensus, validator governance, four-authority Witness signing, mining participation, and incident response.
**Safety boundary:** This document does not change Genesis, consensus rules, economics, production keys, Testnet/Mainnet activation, or real-fund behavior.

## 1. Security invariants

1. A miner may propose work but cannot finalize a block or vote by virtue of hash power.
2. A validator vote is weighted only by the active validator set derived from deterministic chain state.
3. A block is final only after valid precommits from strictly more than two thirds of the active voting weight.
4. A validator must persist its anti-equivocation intent before requesting a signature. If persistence is uncertain, it stops.
5. A validator must never sign two different messages for the same chain, height, round, and vote type.
6. A production signer must fail closed when fresh independent Witness preflight, intent quorum, result quorum, or rollback protection is unavailable.
7. No single founder, fixed authority, miner, validator, or API provider may unilaterally rewrite finalized history.
8. Emergency response must preserve evidence and must not silently alter balances, validator weights, Genesis, or finalized history.

## 2. Scenario response matrix

| Scenario | Detection / evidence | Immediate containment | Recovery / acceptance |
|---|---|---|---|
| One validator goes offline | Missed proposal/votes, timeout, peer observations | Continue rounds; do not lower quorum or fabricate votes | Resume when reachable; no slash solely for silence unless a separately approved policy defines measurable, appealable liveness penalties |
| Malicious proposer sends invalid block | Deterministic block validation or signature failure | Reject proposal before state mutation; record peer evidence; continue timeout/next round | Rejoin after valid proposal; test malformed blocks and resource bounds |
| Validator double-signs | Two valid conflicting signatures for same chain/height/round/type | Preserve both signed messages; quarantine/disable that key from new signing pending deterministic evidence handling | Apply only the protocol's explicitly defined evidence/slashing path; test replay, duplicate evidence, and restart |
| Validator censors transactions | Mempool inclusion disparity and reproducible proposal omissions | Do not let one proposer finalize alone; rotate proposer; keep transaction relay independent | Measure censorship windows; use transparent, objective policy and appeal path; do not slash based on subjective allegations |
| More than one third of voting weight is unavailable or obstructive | No >2/3 precommit quorum | Halt finalization; retain last finalized checkpoint; do not switch to a weaker quorum | Restore enough honest weight; reconcile from the last finalized checkpoint |
| Conflicting blocks / network partition | Conflicting proposals or vote sets across partitions | Locks and >2/3 finality prevent honest conflicting commits under the BFT fault assumption; halt if quorum cannot be proven | Reconnect, exchange signed evidence, verify the finalized prefix; never reorg behind finalized height |
| Validator key stolen | Unexpected signing, host compromise, key-provider alerts, conflicting signatures | Stop signer process; revoke transport credentials; freeze new signing for that validator; preserve forensic copy | Rotate keys through a versioned, authenticated governance procedure; old key remains attributable for historical evidence |
| Fixed Witness authority is offline | Missing fresh signed statement or receipt | Do not count it; if fewer than 3 valid authorities remain, block production signing | Restore that authority or replace it only through separately approved, auditable authority-set governance |
| One Witness authority is malicious / equivocates | Two valid, challenge-bound statements conflict for same identity/version/sequence | Treat any valid conflict as fatal to preflight; stop signer; preserve both statements | Independent investigation and explicit authority-set transition; never choose whichever statement is newer without proof |
| Two of four Witness authorities are unavailable | Cannot reach 3-of-4 | Fail closed; do not call key provider | Restore quorum and reconcile exact sequence/checkpoint |
| Three of four Witness authorities collude | A 3-of-4 quorum may be produced by the colluding group | Cryptography alone cannot distinguish a colluding quorum from an honest quorum; isolate signer and invoke independent governance / external audit | Reduce concentration through genuinely independent operators, keys, infrastructure, legal control, and externally anchored audit logs before production |
| Local signer journal restored from an old backup | Generation/digest differs from independent monotonic checkpoint | Refuse startup and signing; do not auto-repair from local backup | Reconcile against an independently administered monotonic trust anchor; if none exists, keep production signing disabled |
| Provider timeout after possible signature | Operation outcome is unknown | Keep the exact operation ID and digest pending; never create a replacement ID or invoke provider again for a different digest | Query/reconcile the same operation ID and digest; require durable idempotency and fencing |
| Provider retries or stale replica | Duplicate operation, stale fence epoch, mismatched digest | Reject stale epoch and mismatched digest; do not return a new signature | Test crash/restart at every transition and concurrent compare-and-set races |
| Miner hash-power concentration / selfish mining | Pool concentration, stale/orphan rates, delayed block propagation | Validators independently validate work and finalize; do not treat cumulative work as permission to override finalized checkpoints | Decentralize mining access and measure concentration; do not claim PoW prevents cartel behavior |
| Miner submits invalid or withheld work | Invalid target, parent, timestamp, nonce, or malformed payload | Reject invalid work; rate-limit abusive peers; preserve valid competing candidates | Retest difficulty adjustment under hash-rate shocks and network delay |
| Sybil identities / fake validators | Duplicate ownership, stake/weight concentration, identity churn | Weight must derive from deterministic eligibility and stake rules, not raw identity count | Independent identity is not the same as a public-key string; define admission, stake, delegation, and concentration limits before launch |
| VRF manipulation / predictable proposer selection | Biased, replayed, malformed, or non-verifiable selection proof | Do not enable VRF-based production selection until the RFC vector, domain separation, key binding, and consensus integration are verified | Cross-implementation vectors, adversarial tests, and an audited deterministic selection specification |
| Clock drift / future-round spam | Timestamp and round-bound checks | Reject out-of-bound messages; stop local signing if durable safety state cannot be written | Test long outages, clock rollback, NTP loss, millis/seconds boundaries, and restart behavior |
| RPC/API or seed-node outage | Independent peers cannot be discovered or queried | Keep consensus trust independent from any one API/seed provider; do not accept API claims as finality | Multiple independently operated discovery paths and authenticated peer verification |
| Software supply-chain compromise | Reproducible build mismatch, dependency advisory, unexpected binary | Pause releases and signer upgrades; isolate affected artifacts; preserve hashes/logs | Reproducible builds, pinned dependencies, signed releases, independent review, staged rollout and rollback that cannot roll back signer safety state |

## 3. Quorum boundaries and what they mean

- **PoS finality:** strictly more than 2/3 of active voting weight is required for a commit. This is not the same as 3-of-4 Witness authority approval.
- **BFT safety assumption:** the protocol's safety argument depends on less than one third of voting weight being Byzantine and on correct locking, validator-set, and signature verification behavior. If that assumption is violated, do not claim safety.
- **Liveness:** loss or obstruction of at least one third can prevent progress. The safe response is a halt, not a lower quorum.
- **Witness v2:** 3-of-4 is an operational signer preflight/receipt threshold. Three colluding authorities can satisfy it; independence and external accountability are therefore essential. A valid conflicting fourth-authority statement must still be fatal as required by the Witness v2 acceptance criteria.
- **No quorum substitution:** never translate a 3-of-4 Witness result into a PoS vote, or a PoS supermajority into permission to bypass signer preflight.

## 4. Validator identity, removal, and key lifecycle

A Validator ID derived from a public key proves continuity of a cryptographic key, not a real-world person's identity, independence, or honesty. A signature proves control of the corresponding private key at signing time; it does not prove that the key was not stolen or shared.

Production governance must define, before activation:
- versioned validator identity and key-rotation records;
- admission and exit delays, stake/weight rules, delegation limits, and maximum share;
- objective evidence types for slashing (especially double-signing), with deterministic verification;
- a pause/quarantine path for compromised keys that cannot rewrite past finalized blocks;
- independent appeal and recovery authority for disputed removal;
- separation between validator operators, Witness authorities, miners, treasury administrators, and software release maintainers.

**Unresolved governance choice:** emergency suspension should be automatic only for objectively verifiable cryptographic safety evidence (for example, valid double-sign evidence), while permanent removal, replacement of a Witness authority, or changes to the authority set require a separately approved, publicly auditable governance process. This is a proposed safety boundary, not an already approved governance rule.

## 5. Required Witness v2 signer acceptance gate

Production signing remains disabled until all of the following are proven in the actual signer execution path:

1. Fresh challenge-bound 3-of-4 preflight is mandatory before reserve/intent.
2. The four authority identities, key IDs, and authority-set version are pinned and validated.
3. A valid conflicting statement from any authority is fatal.
4. The signer-side high-water checkpoint binds authority ID, key ID, set version, sequence, and checkpoint hash.
5. High-water updates use atomic compare-and-set and reject rollback, equivocation, identity/version changes, and stale restore.
6. The anti-rollback trust anchor is independently administered and monotonic. A normal file or database backup is not sufficient.
7. One stable operation ID and digest flows through reserve, intent quorum, provider invocation, result quorum, and recovery.
8. An unknown timeout is resolved only against that exact operation ID and digest. No replacement operation is created.
9. The key provider is not invoked before the intent quorum.
10. Crash/restart, lost-response, stale-replica, CAS-race, backup-restore, and conflicting-authority fault injection pass.
11. Deployment evidence proves four genuinely independent operators, credentials, databases, receipt keys, TLS identities, backups, and recovery paths.

If any item is absent, production signing must fail closed.

## 6. Mining and mobile participation boundary

- Mining must remain permissionless to submit valid work, but miners do not receive validator voting rights by mining.
- An independent miner-to-P2P submission protocol is required before claiming that phones, PCs, and servers can all mine independently.
- A phone client should default to lightweight verification, relay, or explicitly bounded low-power work. It must not be marketed as competitive with specialized mining hardware.
- Mobile clients must not hold validator keys by default. Validator signing requires a separate hardened key-management and Witness deployment.
- Mining reward, energy limits, anti-abuse, and mobile battery/network policies remain unapproved until economics and protocol parameters are finalized.

## 7. Incident response runbook

1. **Freeze safely:** stop affected signing or release activity; do not lower quorum or rewrite finalized history.
2. **Preserve evidence:** export signed messages, operation IDs/digests, authority statements, sequence numbers, checkpoint hashes, logs, binary hashes, and timestamps.
3. **Classify:** distinguish consensus safety, liveness, signer integrity, provider idempotency, network availability, and supply-chain incidents.
4. **Contain:** quarantine only the affected key/operator/service where possible; avoid broad key rotation without a versioned plan.
5. **Reconcile:** recover from the last independently verified finalized checkpoint and monotonic signer checkpoint.
6. **Verify:** run deterministic regression and adversarial tests, then independent review for consensus or signer changes.
7. **Resume gradually:** test environment first, public testnet next, and mainnet only after explicit governance approval and audit sign-off.
8. **Publish:** disclose impact, affected range, evidence, mitigations, and remaining uncertainty without exposing private keys or exploitable secrets.

## 8. Current implementation boundary and blockers

The repository already contains Tendermint-style propose/prevote/precommit locking, >2/3 commit checks, bounded future-round handling, durable consensus-safety hooks, and hybrid PoW validation/fork-choice components. These controls require ongoing adversarial verification and do not establish production readiness by themselves.

Known blockers recorded in the repository:
- Witness v2 is not yet mandatory through the complete production signer path; see Issue #239.
- Signer-side anti-rollback high-water storage and an independently administered monotonic trust anchor must be proven.
- Provider idempotency/fencing and exact-operation recovery require full fault-injection coverage.
- Four-authority CI topology is not evidence of four independent real operators.
- Independent miner P2P submission and miner/validator role separation are incomplete.
- VRF-based proposer selection remains blocked until its vectors and consensus wiring are verified.
- Mainnet parameters, economics, governance, and production deployment controls remain subject to explicit approval.

## 9. Release gates

- **Development:** unit, integration, property, and fault-injection tests.
- **Public Testnet:** independent operators, public incident reporting, network partitions, key compromise drills, load tests, and recovery drills.
- **Mainnet candidate:** external consensus and cryptographic audit; reproducible builds; independent Witness operators and monotonic trust anchor; completed signer integration; tested upgrades and rollback-safe recovery; approved Genesis/economics/governance.
- **Real value:** no launch until every preceding gate is signed off. Passing CI alone is not a launch criterion.
