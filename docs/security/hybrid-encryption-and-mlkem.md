# Hybrid Encryption and ML-KEM-768

## Scope

This document describes the hybrid encryption envelope added in batch B1.
It combines X25519 and ML-KEM-768 (FIPS 203) into an authenticated
encryption scheme using HKDF-SHA256 and AES-256-GCM.

## Components

- `chain/pqc/mlkem768.js`: ML-KEM-768 implementation (vendored from
  `@noble/post-quantum`, MIT license) over `@noble/hashes`.
- `node/hybrid-encryption-envelope.js`: hybrid envelope with canonical,
  versioned format.
- `js/secure-messages.js`: pure helpers for the wallet "encrypted messages"
  screen.

## Algorithm

1. Generate ephemeral X25519 key pair.
2. X25519 shared secret with recipient public key.
3. ML-KEM-768 encapsulation to recipient ML-KEM public key.
4. Concatenate both shared secrets as IKM.
5. HKDF-SHA256 (salt = 32 zero bytes, info = canonical version/algorithm/chain id).
6. AES-256-GCM encrypt plaintext with derived key, AAD = canonical info + user AAD.

## Envelope format

Fields: `v`, `x25519_pk`, `mlkem_ct`, `nonce`, `ciphertext`, `tag`.
Missing field or old `v` -> `ENVELOPE_DOWNGRADE`. No silent downgrade.

## Security limits

- ML-KEM-768 provides implicit rejection on decapsulation (FIPS 203).
- Wrong AAD, wrong key, or tampering cause AES-GCM authentication failure.
- Session lock: the wallet screen refuses to read or decrypt while locked.

## Verification status

- ML-KEM-768 verified against NIST ACVP vectors (keyGen and
  encapDecap, ML-KEM-768 parameter set) for byte-exact key generation,
  encapsulation, and decapsulation.
- Compared to `openssl`: not possible in this environment (OpenSSL 3.0.13
  does not expose ML-KEM). Verification is therefore ACVP-based, not
  an independent implementation comparison.
- This is not a FIPS 140 module validation or certification.
- Side-channel resistance is not assessed.
