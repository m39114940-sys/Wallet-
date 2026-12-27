# Independent Review Package v2

This document defines the scope and evidence bundle for an independent security review of the SNN repository.

## Scope

In scope:

- consensus and finality logic
- transaction lifecycle and replay protection
- mining proof-of-work and reward accounting
- signer and HSM key providers
- network admission and rate limiting

Out of scope:

- mainnet deployment
- production key material
- third-party service internals

## Evidence bundle

Generate with:

```
node tools/audit-bundle.js --out docs/evidence/audit-bundle-v2.json
```

The bundle contains commit hash, branch, tree hash, test file count, and document references. No secrets or private keys are included.

## Threat model

Assets: validator keys, user funds, chain state, network availability.
Threats: double spend, equivocation, key compromise, denial of service, replay.
Mitigations: finality checks, idempotency, HSM-backed signing, rate limits, admission gates.

## Reviewer checklist

- Verify all tests pass on Ubuntu and Windows, Node 20 and 22.
- Verify no mainnet configuration is enabled.
- Verify hybrid signing remains disabled by default.
