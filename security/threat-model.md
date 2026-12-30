# Threat Model (built from real code, not assumptions)

Project: SmartNode (SNN) wallet/node. Status: testnet/development, Mainnet unauthorized. Basis: code in `chain/`, `node/`, `js/`, `econ/`, `evm/`, `witness/`, `tools/` as of B77 (base `95d8239c`).

## 1. Assets

- Private keys (Ed25519 seeds, ML-DSA-65 secret keys, X25519 secrets, ML-KEM secret keys).
- Wallet files, validator keyfiles, hybrid key vaults.
- Transaction state, settlement log, reward claims, mempool.
- Consensus state, validator set, stakes.
- Node identity and peer reputation.

## 2. Trust boundaries

- Browser (untrusted) ↔ node RPC (semi-trusted, rate-limited).
- Node ↔ node over P2P transport (untrusted network; hybrid channel encryption available).
- Node ↔ signer (local process or external/HSM; trust depends on provider).
- Node ↔ storage (local filesystem; crash/rollback attacker possible if filesystem compromised).
- Operator (trusted for key custody, untrusted for config).

## 3. Attacker capabilities considered

- Network attacker: replay, reorder, drop, spoof identity, inject malformed messages.
- Local attacker with filesystem access: read/modify wallet/key files, induce partial writes.
- Malicious peer: spam, sybil, replay shares, double-spend attempts.
- Compromised node operator: key exfiltration attempt, log inspection.
- Future quantum adversary: harvest-now-decrypt-later (mitigated partially by hybrid KEM).

## 4. Attack -> control mapping

| Attack | Where mitigated | Control | Residual gap |
|---|---|---|---|
| Signature forgery | `js/signing.js`, `chain/pqc/hybrid-signature.js` | Ed25519 + ML-DSA AND-only, no downgrade, version dispatcher rejects unknown versions | Pure-JS ML-DSA not audited for side channels |
| Cross-chain replay | `js/signing.js` transferMessage binds chainId | chainId in signed message | None in reviewed path |
| Transaction replay | `node/tx-lifecycle.js`, durable replay ledgers | canonical tx id from signed data, durable ledger | None confirmed |
| Nonce reuse | tx nonce handling, p2p nonce range checks | per-account nonce, out-of-range rejection | None confirmed |
| Key theft at rest | `js/keystore.js`, `node/keyfile.js`, `node/wallet-storage.js`, `chain/pqc/hybrid-key-vault.js` | AES-256-GCM + KDF, mode 0600, no plaintext secrets | Passphrase quality is operator responsibility |
| Passphrase rotation (rekey) | `js/keystore.js` (`changeKeystorePassphrase`), `node/keyfile.js` (`rekeyKeyfile`, `rekeySealedSecret`), `node/wallet-storage.js` (`rekeyWallet`) | old passphrase must decrypt first; new salt/IV; atomic temp+fsync+verify+rename; `.bak`; 0600; temp cleanup; new passphrase differs | Browser UI depends on operator lock state; no central audit of passphrase strength |
| Log/secret leak | `node/health-status.js` redaction | redacts token= in messages | No central scrubber; review each new log site |
| AES-GCM nonce reuse | all call sites | fresh random IV/nonce per encryption | None confirmed |
| Tampering before tag verify | all AES-GCM open paths | tag verified via final() before plaintext use | None confirmed |
| Partial write / crash | `node/atomic-store-file.js`, `node/wallet-storage.js` | temp + fsync + rename + dir fsync | Whole-directory restore of both state+sidecar still in scope gap |
| Rollback attack | high-water sidecar | identity + sequence + state hash | Independent anchor (HSM/remote) not yet wired |
| Double reward | `node/reward-claim-store.js`, `hybrid-mining-transport.js` | dedup key, used flag, reward ledger creditOnce | `job.used` set before queue drain (documented residual) |
| Share forgery (PoW/range/sig) | `hybrid-mining-transport.js` submitShare | nonce range, signature verify, fair work validate | PoW hash target check happens upstream; transport trusts job context |
| Identity spoof (p2p) | `p2p-peer-identity.js`, mtls gate | TLS 1.3 + mTLS where available; gate disabled by default where unavailable | mTLS off by default (documented, not half-enabled) |
| Message replay (p2p) | `p2p-replay-ledger.js`, durable ledgers | durable replay ledger | None confirmed |
| Fee bypass | `econ/fee-policy.js`, `node/fee-model-unified.js` | single source of truth, bounds enforced | Real-path enforcement depends on callers using the unified model |
| Downgrade hybrid→Ed25519 | `chain/pqc/hybrid-signature.js` | version dispatcher, AND-only, feature flag | None |
| Fork/consensus manipulation | `chain/consensus.js`, `node/consensus-safety.js` | finality checkpoints, safety checks | Out of B68 scope; see B17 docs |

## 5. Gaps / not covered

- No independent crypto audit of pure-JS ML-DSA side channels.
- No real HSM hardware validation.
- No real Android device evidence.
- No formal VRF RFC 9381 review beyond existing tests.
- Threat model is code-derived; not a full STRIDE automation.

## 6. Out of scope for B68 (explicit)

Mainnet, Genesis, SNN economics, hidden tokens, consensus rule changes, new crypto, new systems.
