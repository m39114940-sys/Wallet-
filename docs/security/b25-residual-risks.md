# B25: Close the residual risks from B24

This batch closes the three residual risks recorded in
`docs/security/b24-adversarial-audit.md`.

## 1. Witness v2 signing gate (closed)

Fixed: `node/witness-v2-signing-gate.js` is now wired into the production
journal path. `RemoteValidatorSignerService` routes every signature (legacy
journal path included) through a `WitnessV2SigningGate` before the journal
writes anything. The gate is loaded dynamically so it stays out of the static
production import graph unless explicitly allow-listed.

Error codes kept: `WITNESS_GATE_*`.

Test: `tests/witness-v2-signing-gate.test.js` (in-memory) plus the
production-path behaviour exercised by `tests/remote-validator-signer-service.test.js`.

## 2. Legacy journal path in non-production (closed)

Fixed: the legacy journal path now passes through the same gate validation.
The service constructor refuses the legacy path outside `NODE_ENV=test` and
`NODE_ENV=undefined` (fail closed with `SIGNER_WITNESS_V2_RUNTIME_REQUIRED`).
No silent bypass.

## 3. `ExternalAnchor.read()` raw JSON parse (closed)

Fixed: `ExternalAnchor.read()` now validates structure and types and throws a
typed `STORAGE_CORRUPT` error (`StorageRecoveryError`) on bad input, mirroring
`#loadFeeHolds`.

Test: storage-recovery tests and direct read checks.

## Audit package

See `docs/security/audit-package.md`.

## Residual risks

None from B24 remain. New residual risks: none.
EOF