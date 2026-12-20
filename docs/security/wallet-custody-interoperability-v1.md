# SmartNode Wallet Custody and Interoperability v1

**Status:** security design and implementation contract. No Mainnet custody or external wallet connection is enabled by this document.
**Tracking:** issue #384.
**Scope:** SNN browser wallet, node wallet API, separate EVM Testnet account namespace, external wallet providers, and future hardware-wallet adapters.

## 1. Current repository facts (audit baseline)

The current browser wallet is a Testnet prototype:
- `js/keystore.js` stores an encrypted Ed25519 PKCS#8 keyfile using PBKDF2-HMAC-SHA-256 (default 600,000 iterations, bounded 100,000–1,000,000) and AES-256-GCM.
- The keyfile parser bounds file size, enforces exact fields and hex lengths, and validates the derived address/key on unlock.
- The signing key is imported as a non-extractable WebCrypto CryptoKey after unlock. Account creation temporarily exports the generated private key to encrypt it; raw key bytes exist in memory during that flow.
- `js/app.js` stores the encrypted keystore and sealed demo ledger in browser localStorage. The browser wallet therefore remains exposed to same-origin script compromise/XSS while unlocked; localStorage is not hardware-backed secure storage.
- `js/ledger-seal.js` seals the local demo ledger with AES-256-GCM and binds chain ID/address as associated data. It is integrity-protected but remains browser-local demo state.
- `js/signing.js` signs SNN transfers using Ed25519 and a domain-separated payload containing chain ID, sender, recipient, integer units, and nonce.
- `node/wallet-api.js` exposes a narrow same-origin HTTP API for status, account, history and submission of already-signed native SNN transfers. It does not receive private keys or seeds.
- The repository also contains a separate EVM Testnet implementation. Its address/key namespace must remain distinct from native SNN accounts.

These protections are useful but do not make the browser wallet suitable for real funds. Browser XSS, compromised extensions, malicious dependencies, device compromise, weak passphrases, insecure backups, and user-confirmation spoofing remain material risks.

## 2. Non-negotiable custody invariants

1. Seeds, private keys, decrypted PKCS#8 bytes, and passphrases never leave the wallet trust boundary. They must never be sent to node APIs, RPC providers, analytics, logs, crash reports, or external wallet adapters.
2. External wallets retain custody of their own keys. SmartNode requests narrowly scoped signatures; it never asks an external wallet to export a seed.
3. Native SNN and EVM identities remain separate. No automatic address mapping, key reuse, seed import, or cross-chain conversion.
4. Every signed payload is canonical, domain-separated, versioned, and bound to the intended chain ID, account, operation, recipient, asset, amount, fee and nonce/deadline as applicable.
5. Unknown chains, unsupported transaction types, malformed payloads, stale nonces, replayed requests, and unexpected provider changes fail closed.
6. Connection permission and transaction-signing permission are separate. Connecting an account never authorizes future signing.
7. A provider session is revocable, scoped to explicit chains/methods/events, and expires. Reject permissions not explicitly shown and approved.
8. The wallet must show a human-readable transaction summary generated from the exact bytes to be signed. The user must approve each transaction/signature.
9. Browser storage is not represented as hardware-backed custody. Hardware-backed storage is used only where a real platform API is present and verified.
10. No Mainnet funds, bridge, token approvals, cross-chain custody, or automatic conversion until the relevant protocol and security reviews are complete.

## 3. Threat model and defenses

| Threat | Required defense |
|---|---|
| XSS or malicious same-origin script | strict CSP, minimize third-party code, dependency pinning/audit, no seed export, explicit lock; acknowledge that an unlocked browser session can be compromised |
| Malicious browser extension | warn that extensions can inspect/alter pages; recommend dedicated browser profile/device for meaningful funds |
| Malicious RPC/node | validate all response shapes and chain identity; never trust displayed balance/fee without provenance; transaction signing is independent of RPC response |
| Clipboard/address substitution | checksum/format validation, full address confirmation on high-risk send, copy/paste revalidation |
| Phishing / fake provider | show provider origin/name, require explicit connection, no auto-connect, revoke and disconnect controls |
| Chain confusion/replay | chain ID + protocol/domain separation in signed bytes; reject mismatched network and nonce |
| Provider replacement/disconnect | bind session to provider instance and approved namespace; invalidate stale requests on account/chain change |
| Malicious token metadata | token contract/address is authoritative; metadata is untrusted display data and clearly labeled |
| Backup/device loss | documented encrypted export and restore; never upload recovery material; warn that browser profile sync/backups may copy encrypted files |
| Supply-chain compromise | lockfile, audit, provenance review, minimal dependencies, reproducible builds where feasible |

## 4. Wallet architecture

Use separate layers:
- **Custody core:** key generation, KDF, encryption, unlock/lock, signer interface, backup/restore.
- **SNN adapter:** native SNN addresses, native transaction serialization, SNN chain ID and nonce rules.
- **EVM adapter:** EVM account namespace, chain IDs, EIP-155 transaction semantics and EVM signing.
- **Provider adapters:** browser provider (EIP-1193), WalletConnect-compatible sessions, and future hardware wallet transports.
- **Read-only data providers:** node/RPC access for balances and history; never grant signing authority.
- **Approval UI:** canonical human-readable transaction review and explicit user consent.

No adapter may bypass the custody core or mutate the canonical bytes after approval.

## 5. Interoperability strategy

### A. Read-only first
- Allow adding an external address as watch-only.
- Validate its chain namespace and address format.
- Show balance/history only after verifying the selected network and response source.
- Watch-only import does not grant signing or account-control permissions.

### B. Browser EVM providers
- Implement the EIP-1193 provider contract only for EVM chains supported by the project.
- Subscribe to `accountsChanged`, `chainChanged`, `connect`, and `disconnect`; invalidate pending approval flows on account/chain changes.
- Request only the methods needed. Do not expose arbitrary provider RPC through an unreviewed pass-through.
- Require the chain ID to match the chain configured in SmartNode's EVM adapter before preparing or signing a transaction.
- Never assume that `window.ethereum` is unique or trustworthy; handle multiple providers explicitly and let the user choose.

### C. WalletConnect-compatible sessions
- Evaluate the maintained WalletConnect SDK and protocol versions before adding dependencies.
- Request the smallest namespace: explicit chain IDs, methods and events only.
- Display app origin, requested chains, methods, account exposure, and session expiry.
- Require explicit wallet approval; support session deletion/revocation and handle expiry/disconnect.
- Signing requests must be shown in the wallet and approved individually. A session is not blanket authorization.

### D. Hardware wallets
- First define signer adapter interfaces and transport capability tests.
- Add device-specific integrations only after vendor/protocol review and physical-device tests.
- Hardware support must not be inferred from browser/device labels.

## 6. Cryptographic and transaction requirements

- Retain the current Ed25519 SNN signing path for compatibility until a separately approved versioned transaction upgrade.
- Keep EVM signing and EVM chain ID semantics in the EVM adapter; do not pass EVM raw transaction bytes to the native SNN transfer API.
- For every transaction, derive the display summary from the same immutable canonical payload that is signed.
- Bind recipient, asset/contract, amount, fee/gas limit, chain ID, nonce and relevant transaction type.
- Prevent blind signing by default; unsupported typed data or opaque payloads are rejected rather than shown as generic "sign".
- Keep PQC wallet signatures as a future versioned migration. The existing ML-DSA prototype does not mean current SNN or EVM wallet signatures are PQC protected.

## 7. Implementation stages

### W0 — Audit and documentation
- Map all key lifecycle, storage, unlock, signing, backup, API, logging and transaction paths.
- Identify all browser trust boundaries and document the Testnet-only status.

### W1 — Custody hardening
- Add explicit lock/unlock/session lifecycle and clear transient byte buffers where possible (noting JavaScript cannot guarantee memory zeroization).
- Add encrypted backup/restore and recovery checks.
- Add CSP/dependency/supply-chain hardening and security tests.
- Validate passphrase and KDF parameters; consider a reviewed memory-hard KDF only after browser/mobile compatibility and migration testing.
- Ensure API, telemetry and logs never receive secrets.

### W2 — Approval and transaction safety
- Add immutable canonical payload construction and transaction review tests.
- Add recipient, amount, fee, chain, nonce, expiry, token-contract and signing-domain checks.
- Add replay, chain mismatch, malicious RPC and UI spoofing tests.

### W3 — Watch-only interoperability
- Add read-only address book and network-specific balance/history adapters.
- Make chain and provider provenance visible.

### W4 — EIP-1193 adapter
- Implement explicit provider selection, permissions, event handling, chain validation, disconnect and per-request approval.
- Support only reviewed EVM transaction methods.

### W5 — WalletConnect adapter
- Add scoped namespaces, session expiry/revocation, origin display and individual signing approval.
- Audit dependencies and test QR/deep-link flows on supported devices.

### W6 — Hardware and PQC research
- Prototype signer adapters and measure platform availability.
- Design versioned hybrid signature support separately; no activation in existing networks.

## 8. Acceptance tests

- Wrong passphrase, tampered keystore, malformed keyfile and invalid KDF bounds are rejected.
- Backup restore reproduces the same public account and never exposes plaintext secret material.
- Lock clears application references to the signing key and stops background refresh/signing; do not claim guaranteed JS heap zeroization.
- XSS-oriented tests verify CSP and absence of third-party script execution paths.
- Every send preview matches the exact canonical bytes later signed.
- Wrong chain, wrong account, altered recipient/amount/fee, stale nonce, duplicate request and replay are rejected.
- Provider account/chain changes invalidate pending requests.
- Only approved provider methods/chains are usable; unknown methods and unsupported payloads fail closed.
- Disconnect/revoke ends the session and stops future signing requests.
- No external wallet adapter ever receives a seed or private key.
- Tests run on supported desktop browsers and Android devices; CI/emulation is not represented as physical-device validation.

## 9. Explicit exclusions

This document does not authorize:
- importing seeds/private keys from MetaMask or any other wallet;
- deriving native SNN addresses from Ethereum keys;
- bridges, wrapped assets, cross-chain custody, swaps or token conversions;
- blind signing, automatic approvals or persistent signing sessions;
- Mainnet fund custody or production claims;
- changes to Genesis, consensus, token economics or existing address formats.

## 10. References

- [EIP-1193 Provider API](https://eips.ethereum.org/EIPS/eip-1193)
- [WalletConnect Wallet SDK](https://docs.walletconnect.com/wallets)
- [WalletConnect session namespaces](https://github.com/WalletConnect/walletconnect-specs/blob/main/docs/specs/clients/sign/namespaces.md)
- [SmartNode wallet custody and interoperability issue #384](https://github.com/m39114940-sys/Wallet-/issues/384)
