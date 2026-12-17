// ML-DSA-65 provider boundary (FIPS 204).
//
// The implementation in ./mldsa65.js is dependency free and verified against the official
// NIST ACVP vectors, but it is not activated on any network. Activating a post-quantum or
// hybrid signature scheme requires the reviewed design in
// docs/security/post-quantum-readiness.md, so every caller goes through this boundary and
// activation stays one explicit, reviewable decision.

import { ML_DSA_65, keygen, sign, verify } from './mldsa65.js';

// The change that activates the scheme adds its reviewed activation decision here.
const REVIEWED_ACTIVATION_DECISIONS = new Set();

export const PQC_ACTIVATION_STATUS = Object.freeze({
  algorithm: ML_DSA_65.algorithm,
  parameterSet: ML_DSA_65.parameterSet,
  standard: ML_DSA_65.standard,
  state: 'inactive',
  consensusEnabled: false,
  walletEnabled: false,
  validatorSigningEnabled: false,
  reason: 'implemented and vector-verified; consensus, wallet and validator activation still require the reviewed activation design',
});

export function assertActivationAllowed(decision) {
  if (typeof decision !== 'string' || !REVIEWED_ACTIVATION_DECISIONS.has(decision)) {
    throw new Error('ML-DSA-65 activation refused: no reviewed activation decision matches');
  }
}

function requireBytes(value, length, label) {
  if (!(value instanceof Uint8Array) || value.length !== length) {
    throw new Error('ML-DSA-65 ' + label + ' must be exactly ' + length + ' bytes');
  }
  return value;
}

export function createMlDsa65Provider() {
  return Object.freeze({
    algorithm: ML_DSA_65.algorithm,
    parameterSet: ML_DSA_65.parameterSet,
    standard: ML_DSA_65.standard,
    sizes: Object.freeze({
      seed: ML_DSA_65.seedBytes,
      publicKey: ML_DSA_65.publicKeyBytes,
      secretKey: ML_DSA_65.secretKeyBytes,
      signature: ML_DSA_65.signatureBytes,
    }),
    // Seed driven key generation, so a seed can be held by a remote or hardware signer.
    keygen(seed) {
      return keygen(requireBytes(seed, ML_DSA_65.seedBytes, 'seed'));
    },
    // Hedged signing is the default; deterministic signing requires 32 explicit random bytes.
    sign(secretKey, message, options) {
      return sign(requireBytes(secretKey, ML_DSA_65.secretKeyBytes, 'secret key'), message, options);
    },
    // Never falls back to another algorithm: a malformed or foreign signature returns false.
    verify(publicKey, message, signature, options) {
      if (!(publicKey instanceof Uint8Array) || publicKey.length !== ML_DSA_65.publicKeyBytes) return false;
      return verify(publicKey, message, signature, options);
    },
  });
}
