# Secure software updates (Stage 8)

## Choice
In-tree TUF (node/tuf-updater.js). No external dependency. Reason: already ships Ed25519-based TUF metadata with threshold signatures, version monotonicity, expiry, freeze detection, mix-and-match checks.

## Client verifier (fail-closed)
- Rollback: checkVersionMonotonicity rejects old versions.
- Freeze: checkFreeze rejects expired timestamp beyond max age.
- Mix-and-match: checkMixAndMatch rejects version mismatch.
- Unauthorized keys: validateRootMetadata enforces threshold.
- Hash mismatch: verifyTarget rejects.

## Tests
tests/tuf-updater.test.js
