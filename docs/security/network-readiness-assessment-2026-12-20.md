# SmartNode Network Readiness Assessment

**Assessment date:** 2026-12-20  
**Repository baseline:** `main` at `e342c2a1286a7b3428851314a4c28463c9940bf5`  
**Assessment type:** repository and CI evidence review; not an independent security audit, deployment test, or real-device certification.  
**Decision:** **Not ready for public Mainnet, real funds, or production validator signing.** Suitable only for controlled development/Testnet work under the existing safety restrictions.

## 1. Executive assessment

The repository has substantial working foundations: deterministic SNN ledger/chain code, authenticated peer transport, bounded request handling, a browser Testnet wallet, an EVM execution slice, isolated PQC test work, and durable Witness building blocks. The main branch's latest observed Test suite run passed. The security architecture is materially stronger than a toy prototype.

However, the project is not launch-ready. The most important blockers are not cosmetic:
- The full four-authority Witness v2 protocol is not mandatory inside the actual production validator signing path. The signer CLI currently fails closed unless a legacy test-only compatibility flag is explicitly supplied; it also refuses that path outside `NODE_ENV=test`. This is a useful safety gate, not production signing readiness.
- External/mobile mining is not yet a complete decentralized P2P work distribution and durable submission workflow. PR #378 adds a signed bounded message envelope, but it does not implement job broadcast, receiver/dispatch, candidate eligibility, or final block integration. PR #371 is a browser client using one HTTPS proposer and in-memory leases.
- Current PoW commitment does not bind every consensus-relevant header field. Issue #310 documents the missing evidence-root, EVM transaction commitment and state-root fields. A versioned change is required; existing chain history must remain unchanged.
- Current stateRootV1 does not commit all consensus state. Issue #63 records that stakes and jailed state are not in its composite root; the EVM root is not an Ethereum MPT commitment and does not represent full contract code/storage.
- PQC is not a network-wide active protection. ML-DSA-65 has isolated prototype/vector and independent implementation checks; ML-KEM hybrid transport and end-to-end PQC identity/consensus/wallet integration remain incomplete.
- The wallet is a Testnet browser prototype using encrypted key storage in localStorage. This is not hardware-backed custody and remains exposed to same-origin XSS/compromised extensions while unlocked. External wallet adapters are not implemented.
- The observed CI test workflow runs on Ubuntu/Node 22 only. It does not establish Windows/macOS, ARM64, Android, iOS, or Android 9 compatibility.
- A secure TUF-style updater and release rollback protection are not implemented.
- An open repository-governance issue reports that `main` is unprotected and required review/status checks are not enforced; verify and enable rulesets before accepting security-sensitive changes.

## 2. Readiness scorecard

Scores below are engineering maturity estimates, not statistical probabilities or audit certificates. They measure implementation evidence against the stated release goal.

| Area | Estimated maturity | Evidence and remaining gate |
|---|---:|---|
| SNN ledger and deterministic chain core | 70% | Main test suite passes; still needs external audit, broader platform determinism and long-running multi-node fault tests. |
| Peer transport and node admission | 55% | TLS 1.3, pinning, mutual authentication, bounded peer book and request controls exist; trust enrollment/revocation and decentralized discovery are incomplete. |
| Consensus and validator signing | 35% | Consensus and signer isolation foundations exist; mandatory four-authority Witness v2 integration and anti-rollback anchor are blockers. |
| P2P mining and mobile/desktop participation | 35% | Local mining/job verification and authenticated envelope foundation exist; distributed job/solution lifecycle and durable multi-proposer acceptance are incomplete. |
| Post-quantum readiness | 20% | ML-DSA prototype/vector verification exists; no verified network-wide ML-KEM hybrid transport or complete hybrid identity rollout. |
| Wallet custody | 35% | Encrypted PBKDF2/AES-GCM keystore and Ed25519 signing exist; browser storage/XSS, recovery, lock lifecycle and hardware custody need work. |
| External wallet interoperability | 10% | Design only; no completed EIP-1193 or WalletConnect adapter. |
| EVM compatibility | 40% | EthereumJS execution and Testnet account/transfer slice exist; not a complete Ethereum-equivalent chain, MPT/state/contract and production compatibility. |
| Cross-platform and low-resource support | 25% | Node >=20 and Linux CI baseline; no OS/architecture matrix or physical Android/iOS/Windows/macOS evidence. |
| Secure updates and operations | 15% | Release/security design exists; no conformant TUF updater, verified rollback protection, or full deployment/recovery drill. |

**Indicative overall maturity**
- Controlled Testnet engineering prototype: **about 55–60%**.
- Production-ready validator/network operations: **about 25–30%**.
- Public Mainnet with real funds: **about 10–15%**.

These totals are deliberately conservative because critical security gates are conjunctive: a missing signer safety invariant cannot be offset by a high score in UI or ledger features.

## 3. Verified positive evidence

### Main branch and CI
- The assessed main head is `e342c2a1286a7b3428851314a4c28463c9940bf5`.
- The latest observed main-branch Test suite workflow run for that commit completed successfully.
- The workflow includes the full Node test suite, dependency audit, independent Python state-root reference verification, PostgreSQL Witness integration, and hybrid crypto verification jobs.
- The Witness PostgreSQL integration, hybrid Ed25519 + ML-DSA-65 / Bouncy Castle cross-check, complete test suite, dependency audit, and independent Python state-root reference checks all completed successfully on the wallet hardening PR's CI run.
- These are CI results, not independent deployment proof. CI PostgreSQL services do not establish four independent real-world operators.

### Security foundations
- Node transport uses TLS 1.3/mutual authentication and certificate pinning in the production peer path.
- Peer discovery documentation treats discovered addresses as candidates, not trusted peers.
- The node has bounded peer, request, synchronization and response limits.
- The wallet node API accepts already-signed native SNN transfers and does not need the private key.
- The wallet keystore uses PBKDF2-HMAC-SHA-256 and AES-256-GCM; the Ed25519 signing key is imported as non-extractable WebCrypto key material after unlock.
- PR #386 reduces exposure by removing exported PKCS#8 bytes from the UI-facing keystore API and wiping temporary buffers. It remains open/unmerged; CodeQL, Semgrep, OSV, full tests, PostgreSQL integration, and hybrid crypto checks all passed.

## 4. Critical blockers before any Mainnet decision

### B0 — Validator signing / Witness v2
Tracking: [Issue #239](https://github.com/m39114940-sys/Wallet-/issues/239)

Required:
1. Mandatory fresh signed 3-of-4 preflight before every reserve/intent.
2. Signer-side durable per-authority high-water marks with atomic CAS.
3. A real anti-rollback anchor outside the ordinary restorable database/journal domain.
4. One stable operation ID/digest across reserve, intent, key use, result and recovery.
5. Crash, timeout, stale quorum, equivocation, backup rollback and key-provider non-invocation fault tests.
6. Four genuinely independent deployments, credentials, databases, operators and recovery procedures.

Until accepted, production validator signing stays disabled.

### B0 — PoW commitment and state commitment
Tracking: [Issue #310](https://github.com/m39114940-sys/Wallet-/issues/310), [Issue #63](https://github.com/m39114940-sys/Wallet-/issues/63)

Required:
- Define a versioned PoW preimage committing to all non-circular consensus-relevant header fields.
- Define a new versioned state commitment that includes the intended validator/evidence/EVM state scope.
- Preserve old Genesis and historical replay byte-for-byte; do not silently alter current rules.
- Add mutation, replay, fork/reorg and independent-node determinism tests.

### B0 — Decentralized mining and peer identity lifecycle
Tracking: [Issue #377](https://github.com/m39114940-sys/Wallet-/issues/377), [Issue #281](https://github.com/m39114940-sys/Wallet-/issues/281), [Issue #380](https://github.com/m39114940-sys/Wallet-/issues/380)

Required:
- Authenticated receiver/dispatch for mining gossip messages.
- Candidate/job construction remains node-controlled and consensus-derived.
- Multi-peer work delivery and solution verification.
- Durable idempotent submissions/leases across restarts and multi-proposer deployments.
- Identity revocation/rotation, peer isolation, Sybil and correlated-operator analysis.
- Resource-aware opt-in mobile mining with no hidden work or validator authority.

### B0 — PQC network migration
Tracking: [Issue #380](https://github.com/m39114940-sys/Wallet-/issues/380)

Required:
- Select a reviewed hybrid key-establishment construction; do not invent a KEM combiner.
- Bind peer identities, chain ID, Genesis, protocol version and negotiated suite into the authenticated transcript.
- Enforce downgrade rejection where hybrid policy is required.
- Cross-implementation interoperability and performance tests on server, desktop and constrained mobile hardware.
- Separate key rotation, revocation and recovery.
- Keep activation disabled until independent review and owner-approved protocol migration.

### B1 — Wallet custody and external wallet interoperability
Tracking: [Issue #384](https://github.com/m39114940-sys/Wallet-/issues/384), design PR #385, hardening PR #386

Required:
- Complete session lock/unlock and inactivity lock; do not claim JS heap zeroization.
- CSP, XSS/dependency/supply-chain controls and malicious RPC/provider defenses.
- Encrypted backup/restore and recovery testing.
- Human-readable transaction review bound to exact signed bytes.
- Watch-only external account support first, then EIP-1193 and WalletConnect sessions with narrow permissions and per-transaction approval.
- Hardware wallet integration only after device-specific testing.
- No seed import, bridges or cross-chain custody.

### B1 — Platform support and secure updates
Tracking: [Issue #383](https://github.com/m39114940-sys/Wallet-/issues/383), Android device test [Issue #373](https://github.com/m39114940-sys/Wallet-/issues/373)

Required:
- CI matrix for Linux, Windows and macOS, with x86_64 and ARM64 where runners exist.
- Android/iOS light-client validation; physical Android 9 test on the target handset is still absent.
- 2 GB devices restricted by default to light observer/bounded relay; mining only after measured resource tests.
- TUF-conformant update metadata verification, threshold keys, expiry, rollback/freeze/mix-and-match protection and recovery.
- Main branch rulesets requiring review and exact-head CI.

## 5. PR state at assessment

These PRs are open and unmerged; none should be counted as deployed main-branch functionality:

| PR | Scope | State |
|---|---|---|
| #378 | Authenticated bounded mining gossip envelope | Open; transport foundation only, not full P2P mining |
| #379 | Unified device/PQC/trust architecture | Open; design |
| #382 | Zero-trust computers, P2P and PQC design | Open; design |
| #385 | Wallet custody and external-wallet integration design | Open; design |
| #386 | Temporary wallet private-key buffer hygiene | Open; code change; CodeQL, Semgrep, OSV, full test suite, PostgreSQL integration and hybrid crypto all passed |

Other open work includes #371/#375 browser mining and its start-race fix, #369/#362 Witness server work, and several consensus/security changes. They must be reviewed in dependency order; do not merge stacked or incompatible PRs independently.

## 6. Platform and resource policy

- Protocol encoding and consensus validation must be platform-independent.
- Desktop/server targets: Linux, Windows, macOS; x86_64 and ARM64 are targets, not certified support until CI/device evidence exists.
- Mobile targets: Android and iOS light wallet/observer/relay first; full node/validator status is not implied.
- 2 GB RAM: light observer or bounded relay baseline. No full auditor, validator or Witness role by default. Low-duty mining is optional only after measured CPU, memory, heat, battery and storage tests.
- Android 9 is a legacy test target because a physical device test is requested; it is not the network's sole platform or a blanket minimum-version promise.

## 7. Release gates and decision

A Mainnet readiness decision must wait until all B0 items are closed, B1 items are reviewed, and the following evidence exists:
- Independent external security review of consensus, signer/Witness, wallet custody, P2P and PQC.
- Four independent authority deployments with recovery and rollback drills.
- Multi-node network tests under partitions, loss, malicious peers, restarts and correlated operator compromise.
- Cross-platform CI and physical-device reports.
- Secure update release/recovery rehearsal.
- Wallet backup/restore and provider-adapter security review.
- Explicit owner approval of any protocol/Genesis migration.

**Current decision: NO-GO for Mainnet and real funds.** Continue controlled Testnet development only. No merge, protocol activation, Genesis change, economic change, or Mainnet launch is authorized by this assessment.

## 8. References

- [TUF specification](https://theupdateframework.github.io/specification/latest/) — threshold metadata, rollback/freeze and mix-and-match protections.
- [EIP-1193](https://eips.ethereum.org/EIPS/eip-1193) — Ethereum provider API and account/chain events.
- [WalletConnect Wallet SDK](https://docs.walletconnect.com/wallets) — external wallet session and signing integration.
