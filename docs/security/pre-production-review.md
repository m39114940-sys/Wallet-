# Pre-Production Review — B31

## Scope

Hybrid Ed25519 + ML-DSA-65 signing boundary and PKCS#11/HSM key provider.

## Findings

1. **Fail-closed key provider.** `Pkcs11KeyProvider.health()` returns `{ok:false}`
   on any login/discovery failure; `sign()` rejects with `HSM_UNAVAILABLE`.
2. **Anti-equivocation.** Hybrid signer persists signed tuples under
   `dataDir` and rejects conflicting reuse with `HYBRID_SIGNER_CONFLICT`.
3. **Injectable module loader.** PKCS#11 module is passed via `module` option,
   enabling deterministic tests without hardware.

## Residual risk

- Pure-JS ML-DSA performance and side-channel properties not audited.
- No real HSM validated; module ABI assumptions unverified on hardware.
- Activation gates, economics, and genesis logic are out of scope and unchanged.
