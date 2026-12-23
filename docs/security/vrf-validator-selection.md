# VRF-based validator selection (Stage 8)

## Design
Validator selection uses RFC 9381 ECVRF over Ed25519/SHA-512 (chain/vrf.js, wrapped by consensus/vrf.js).

- prove(secretKey, alpha) returns { proof, output }.
- verify(publicKey, alpha, proof) returns output or throws.

Alpha binds chain id, epoch, round, and committed randomness seed: alpha = chainId | epoch | round | seed.

## Fail-closed
- Missing/invalid seed => no selection.
- Unknown validator key => throws.
- Bad proof => throws.
- Node disagrees on seed cannot reproduce proof.

## Tests
tests/consensus-vrf.test.js
