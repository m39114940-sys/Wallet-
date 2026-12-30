# Hybrid Coverage Matrix

This document lists every signed structure in SmartNode Network and states whether it requires both Ed25519 and ML-DSA-65.

| Signed structure | Ed25519 | ML-DSA-65 | Verification location | Fail-closed on missing/invalid ML-DSA |
|---|---|---|---|---|
| Consensus block proposal signature | yes | yes | `node/hybrid-signature-verifier.js` | yes |
| Transaction signature | yes | optional legacy PQC | `chain/core.js` signature checks | yes for hybrid envelope |
| Mining share / mining message | yes | policy-gated | `node/hybrid-mining-transport.js` message validator + verifier | yes |
| Peer authentication (hybrid channel) | yes | yes | `node/hybrid-message-channel.js` | yes |
| Wallet session / checkpoint | yes | yes | `node/hybrid-signer.js` | yes |
| Snapshot / checkpoint | yes | yes | `node/hybrid-signer.js` | yes |
| Consensus vote (PQC bridge) | yes | yes | `node/hybrid-vote-signing.js` | yes |

Downgrade (Ed25519 only) is never accepted in environments that require hybrid signatures. The verifier returns `false` when either half is missing or invalid. No silent fallback exists.