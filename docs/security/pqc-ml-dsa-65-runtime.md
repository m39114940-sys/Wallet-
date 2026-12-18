# ML-DSA-65 runtime implementation and vector verification

**Status:** implemented and vector-verified; not activated on any network.
**Modules:** `chain/pqc/mldsa65.js` (algorithm), `chain/pqc/provider.js` (provider boundary and activation gate).
**Tests:** `tests/pqc-mldsa65.test.js` with the pinned fixture `tests/fixtures/pqc/mldsa65-acvp.json`.

## What this adds

- A complete ML-DSA-65 implementation for FIPS 204: seed driven key generation, hedged and deterministic signing, verification, canonical encodings and strict decoders.
- No new dependency. The only primitive it takes from the platform is SHAKE128 and SHAKE256 from the Node.js built-in `node:crypto`, so the module runs on the repository minimum of Node 20 with no native build, no OpenSSL provider requirement and no npm package.
- The provider boundary described in section 5 of [post-quantum-readiness.md](post-quantum-readiness.md): explicit algorithm and parameter-set identifiers, fixed sizes, no algorithm inference from a length, and no fallback to Ed25519.
- An activation gate. `PQC_ACTIVATION_STATUS` reports `inactive`, and `assertActivationAllowed` refuses every call until a reviewed activation decision exists, so the scheme cannot be switched on by configuration, by Genesis or by an environment variable.

## Verification evidence

Vectors: NIST ACVP-Server at commit `c719d09ba78c58c8a2083f0967c23fafb2e088bc`, files under `gen-val/json-files/`, parameter set ML-DSA-65, external interface, pure message mode.

| Check | Result |
|---|---|
| ACVP key generation (public and secret key, byte for byte) | 25 of 25 |
| ACVP signature generation (deterministic and hedged, with context) | 30 of 30 |
| ACVP signature verification (positive and negative) | 15 of 15 |
| OpenSSL native ML-DSA-65 verifies signatures produced here | pass |
| Signatures produced by OpenSSL verify here | pass |

The cross-implementation check ran in both directions against the ML-DSA-65 implementation in the Node 24 and OpenSSL runtime, which is the independent second implementation the earlier ACVP report asked for. A pinned subset of the same vectors is committed so `npm test` re-checks correctness offline and deterministically.

## Security properties

- FIPS 204 domain separation: the pure-mode message is bound as `0x00 || length(context) || context || message`, and the context length is bounded at 255 bytes.
- Signatures bind the chain of hashes `tr = H(publicKey)`, `mu = H(tr || message)` and the per-signature mask seed, so a signature cannot be moved to another key, message or context.
- Hedged signing is the default: every signature mixes 32 fresh random bytes, which protects against fault attacks and deterministic nonce reuse. Deterministic signing requires an explicit 32-byte value, as the vectors need.
- Strict decoding. A wrong public key or signature length, a truncated encoding, non-canonical hint ordering, more than omega hint bits, an out-of-range coefficient or an unknown context length is rejected rather than repaired.
- Verification checks the infinity norm of z before the hash comparison and returns a plain false for any malformed input, so a caller cannot treat a parse failure as a valid signature.
- No downgrade path. Nothing in this module or its provider falls back to a legacy algorithm when a post-quantum operation fails.

## Limits, to be read before activation

- JavaScript cannot be constant time. JIT compilation, garbage collection and big-integer timing leave side channels that a reviewed native implementation does not have. This module must not become the validator signing path; that path stays with the remote signer and its hardware option.
- Secret material cannot be reliably zeroed in JavaScript, so key handling keeps the same limits as the existing keystore.
- The module is not FIPS 140 validated and has not been independently audited. Passing ACVP vectors is evidence of correctness, not of certification.
- No consensus, wallet, Genesis, block format, transaction format, validator identity or economics changed. `tests/pqc-activation-guard.test.js` still holds and still forbids reaching this code from a production entry point.

## Remaining activation work

1. Signature size and block growth budget: an ML-DSA-65 signature is 3309 bytes and a public key is 1952 bytes, so a hybrid transaction carries a measurable overhead that needs the block-size and propagation benchmarks before any parameter decision.
2. Versioned hybrid envelope with explicit algorithm identifiers and an AND verification rule, prototyped off the production path.
3. Remote signer algorithm negotiation and bounded signature envelopes, plus durable anti-equivocation before a post-quantum validator signature can be used.
4. An explicit reviewed activation decision added to the provider gate, and independent security review.

## Reproducing

- `npm test` runs the pinned ACVP subset, the tampering and downgrade checks, and the activation-gate checks.
- The full official set is re-checked by `node scripts/pqc-acvp-mldsa65-sigver.mjs` for the Node runtime and by `node scripts/pqc-acvp-mldsa65-bc.mjs` for the independent Bouncy Castle oracle; both download the same pinned commit.
