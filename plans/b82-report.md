# B82 version transition report

1. Files reviewed (10): node/hybrid-signature-envelope.js, node/hybrid-signer.js, node/hybrid-signature-verifier.js, chain/pqc/hybrid-signature.js, chain/pqc/hybrid-key-vault.js, chain/pqc/policy.js, node/keyfile.js, js/keystore.js, node/wallet-storage.js, node/anti-rollback-anchor.js.

2. Confirmed gaps: none found. All inspected version parsers already fail closed with named errors. Potential gap (not confirmed): tx-settlement-log version mismatch returns SETTLEMENT_LOG_CORRUPT instead of a version-specific code; left unchanged to avoid altering existing behavior and tests.

3. Fixes: none (no confirmed fail-closed gap; no format or field semantics changed).

4. Tests: tests/security/b82-version-transition.test.js (12), all passing in focused run. Merge review added two: the hybrid envelope rejects older/zero/unknown version bytes without silent downgrade, and keyfile and wallet reject missing, null and non-integer versions.

5. Security review: supported older versions are read without silent failure; unknown/newer/non-numeric/missing versions are rejected with named errors; round-trip byte equality verified for hybrid envelope, keyfile, wallet. No cryptography invented.

6. Not done and why: tx-settlement-log version-specific error code not added because current behavior already rejects and a change could break existing callers/tests; hybrid validator envelope version parser already rejects via magic/version check and no separate test added beyond envelope.

7. Next step: PR #755; the branch is merged with main (B81 included) and CI runs on the merged head.

8. npm test result: 2563 tests, 2558 pass, 1 fail, 4 skip, exit code 1. The single failure is the known flake `tests/long-outage-load.test.js` ("a validator frozen through a burst of transfers under 10% loss catches up to the exact same chain"); it passes in isolation (1 pass, 0 fail).

9. Evidence: evidence/b82-version-transition.json (14 cases).