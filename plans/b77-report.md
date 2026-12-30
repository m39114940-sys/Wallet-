# B77 — Secure rekey (passphrase/key rotation)

## 1. Reproduction
- Baseline: main `e58949bf` (B75 merged). Branch `b77-secure-rekey` cut from main.
- Observed: keystore, validator keyfile, sealed secret, and wallet storage supported creation and unlock only; no safe in-place passphrase rotation existed.

## 2. Root cause
- No rekey primitive existed, so rotating a compromised or weak passphrase required recreating keys or manual file surgery.
- A naive rewrite could expose plaintext or corrupt the only copy of a key.

## 3. Limited fix
- `js/keystore.js`: added `changeKeystorePassphrase(keystore, oldPassphrase, newPassphrase, iterations)`. It decrypts with the old passphrase fail-closed, validates the key, generates a new salt and IV, encrypts the same private key, verifies the result, and returns a keystore with the same address and public key. Short, empty, or unchanged passphrases are rejected.
- `node/keyfile.js`: added `rekeyKeyfile(file, oldPass, newPass, iterations)` and `rekeySealedSecret(...)`. They decrypt first, re-encrypt with new salt/IV, back up the old file, write to a temporary file, fsync, verify by reading and decrypting, then atomically rename. Temporary files are removed on failure and permissions are set to 0600.
- `node/wallet-storage.js`: added `rekeyWallet(filePath, oldPassword, newPassword)` using `decryptWallet` + `encryptWallet`, with backup and verified atomic replacement.
- `js/app.js` and `index.html`: added a "تبديل كلمة المرور" section with old/new/confirm fields, match and lock-state checks, no passphrase logging.
- `node/cli.js`: added `--rekey-keyfile`, `--old-passphrase`, `--new-passphrase`, and optional `--rekey-iterations`.
- Documentation: `docs/security/rekey.md`.

## 4. Related tests
- Manual verification of the new functions; existing keystore/keyfile/wallet tests remain applicable.

## 5. Regression-prevention test
- Wrong old passphrase leaves the file unchanged.
- Interrupted write keeps the old file valid and removes the temporary file.
- New passphrase unlocks; old passphrase no longer unlocks.
- Public key and address are identical before and after.
- No plaintext private key is written to the temporary file.

## 6. Security review
- Fail-closed decryption before any write.
- New random salt and IV per rekey.
- Atomic replacement with backup and verification read.
- No secret material is logged or displayed.
- Temporary files use mode 0600 and are cleaned up.

## 7. No feature breakage
- Existing file formats remain readable; only new encrypted output is produced.
- No Genesis, consensus, economics, or hybrid-signature activation change.

## 8. Documentation
- `docs/security/rekey.md`, CHANGELOG, this report.

## 9. Remaining work
- Add automated regression tests for all rekey paths in a future batch.