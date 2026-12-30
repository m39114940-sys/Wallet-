# Secure rekey (passphrase/key rotation)

This note documents the safe passphrase/key rotation feature added in B77.

## Scope
- Browser keystore: `js/keystore.js` exposes `changeKeystorePassphrase(keystore, oldPassphrase, newPassphrase, iterations)`.
- Validator keyfile: `node/keyfile.js` exposes `rekeyKeyfile(file, oldPass, newPass, iterations)`.
- Sealed secret: `node/keyfile.js` exposes `rekeySealedSecret(sealed, label, oldPass, newPass, iterations)`.
- Wallet storage: `node/wallet-storage.js` exposes `rekeyWallet(filePath, oldPassword, newPassword)`.

## Guarantees
- The old passphrase must decrypt the existing material first; a wrong old passphrase fails closed and leaves the file unchanged.
- New salt and IV are generated for every rekey.
- The public key and address do not change.
- The new passphrase must differ from the old passphrase.
- Writes use a temporary file, fsync, verification read, and atomic rename; a `.bak` copy of the previous file is kept.
- No plaintext private key is written to the temporary file; only the encrypted result is written.
- Temporary files are removed on failure.
- File permissions are set to 0600 where supported.

## CLI
- `node node/cli.js --rekey-keyfile <path> --old-passphrase <old> --new-passphrase <new> [--rekey-iterations <n>]`

No private key or passphrase is printed.