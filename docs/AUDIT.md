# Independent Audit Preparation (B63)

This document prepares an external review. It does not claim full coverage, production readiness, or verified hardware.

## Scope

Components in scope:

- Owner-key consensus authorization: `node/owner-key-consensus.js`, `node/consensus-finality.js`, `node/stage5-integration.js`, `node/chain-node.js` owner HTTP routes.
- Transaction lifecycle and finality: `node/tx-lifecycle.js`, `node/consensus-finality.js`, `node/chain-node.js`.
- Consensus and finality: `chain/weights.js`, `node/consensus-safety.js`, `node/consensus-finality.js`.
- Storage and recovery: `node/wallet-storage.js`, `node/update-service.js`, `node/storage-lock.js`, `node/b18-storage-recovery.js`.
- Hybrid and post-quantum cryptography: `chain/pqc/*`, `node/hybrid-signature-envelope.js`, `node/hybrid-signature-verifier.js`, `node/hybrid-validator-signer.js`.
- Key custody: `node/keyfile.js`, `node/identity.js`, `node/key-provider.js`, `node/key-provider-pkcs11.js`.

## Evidence

- `tests/security/owner-key-consensus.test.js`
- `tests/security/owner-key-production-path.test.js`
- `tests/security/owner-http-attack.test.js`
- `tests/tx-lifecycle.test.js`, `tests/tx-lifecycle-b16.test.js`, `tests/tx-lifecycle-node.test.js`
- `tests/consensus.test.js`, `tests/weights.test.js`
- `tests/wallet-storage.test.js`, `tests/update-service.test.js`
- `tests/b31-pqc-signing-hsm.test.js`, `tests/b39-hsm-pkcs11.test.js`
- `tests/keyfile.test.js`, `tests/keystore.test.js`, `tests/key-provider.test.js`

## Remaining Risks

1. Real HSM hardware and PKCS#11 tokens are not available; PKCS#11 support is software/module based.
2. Windows CI, Android devices, Go witness binaries, and Node 20/22 matrix are not available in this environment.
3. Owner HTTP endpoints are covered by attack tests, but production transport remains test/plain HTTP in this repository.
4. Dual approval and durable replay state exist as reusable primitives; not every sensitive operation is wired to them.
5. Witness v2 production integration remains incomplete for issues #206, #209, #211, and #216.

## Hardware and Environment Checklist

- [ ] Real PKCS#11 token or HSM module validation.
- [ ] Windows CI run of atomic-write and key-file tests.
- [ ] Android device validation for mining and resource limits.
- [ ] Go witness build and four-authority deployment test.
- [ ] Node 20 and Node 22 test matrix.
- [ ] Independent external security review.