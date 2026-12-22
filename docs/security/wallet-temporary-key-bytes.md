# Wallet temporary key bytes

## Scope

`js/keystore.js` and `js/signing.js` handle temporary PKCS#8 private-key bytes while creating or unlocking a browser-wallet keystore. This change limits how long those byte buffers remain reachable and clears them before control returns to the wallet UI.

## Behavior

- `createKeystore` returns `{ keystore, signingKey }`. `signingKey` is a non-extractable WebCrypto Ed25519 key usable only for signing. No PKCS#8 bytes are returned to the UI layer.
- The temporary exported PKCS#8 buffer is zeroed in a `finally` path after encryption, key import, and key/public-key verification. This also runs when any of those steps throws.
- `unlockKeystore` decrypts into a temporary buffer, imports the Ed25519 signing key, and verifies that it matches the stored public key. The decrypted buffer is zeroed in a `finally` path on success and on every failure after decryption.
- `createAccount` zeroes its exported PKCS#8 buffer if key creation fails after export. On success, ownership passes to the caller.
- Failures keep the existing generic errors. No cleartext key material is added to error messages, storage, or logs.
- The wallet UI no longer imports or fills temporary private-key bytes after keystore creation.

## Security limits

- Clearing a `Uint8Array` with `fill(0)` clears the referenced buffer. JavaScript runtimes and engines can still copy memory during garbage collection or internal operations, so this does not guarantee full heap zeroization.
- An unlocked page, XSS, malicious browser extensions, or a compromised device can still use the in-memory non-extractable signing key or read the passphrase while it is entered.
- Browser `localStorage` is not hardware-backed. The keystore file remains protected only by passphrase-based AES-256-GCM encryption.
- This change does not alter key or address formats, transaction bytes, Genesis, consensus rules, economics, validator keys, or Testnet/Mainnet settings.

## Validation

`tests/keystore.test.js` captures temporary exported, decrypted, and imported buffers to prove they are zeroed after success and after encryption, import, and verification failures. It also checks that keystore creation returns only `keystore` and a non-extractable `signingKey`.
