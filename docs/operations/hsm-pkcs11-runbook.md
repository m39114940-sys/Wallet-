# HSM PKCS#11 Runbook

## CI (SoftHSM2)

Job `hsm-pkcs11` installs SoftHSM2 and runs `tests/b39-hsm-pkcs11.test.js` with a PKCS#11-compatible module. No keys or secrets are committed.

## Real hardware HSM

1. Install vendor PKCS#11 library and set `PKCS11_MODULE` (or pass `--module`).
2. Initialize token and create an Ed25519 key with a stable label.
3. Configure provider with slot, pin (from secret store), and key label.
4. Verify with `health()` and a sign/verify round trip.
5. Rotation: provision new key with new label, call `rotate(newLabel)`, then revoke old key.
6. Failover: if session is lost, provider fails closed; reinitialize and retry.

Never store pins or keys in the repository.
