# Hybrid key identifier framing — v1 (proposed, for review)

**Status:** proposed specification. Implemented as an isolated module (`node/hybrid-key-id.js`, PR #320), with vectors computed independently with Python `hashlib`. **Not used by consensus or wallet code. Not activated.**

Open: the Bouncy Castle vectors in §5 item 2 still need a real ML-DSA-65 key from the independent Java harness.
**Resolves:** the open decision "Exact canonical public-key representation and key-ID framing" in `hybrid-validator-key-registry-proposal.md`.
**Depends on:** `testnet-hybrid-signature-activation-design.md` (T1).

## 1. Purpose

A key identifier is the value a registry entry and a hybrid envelope use to name a public key. It must be computed from the exact public-key bytes, so that two different keys can never share an identifier by accident of encoding, and so that the algorithm cannot be confused. The registry must compute it itself; it must never trust an identifier copied from an envelope.

## 2. Canonical public-key bytes

| Suite | Tag | Canonical bytes | Length |
|---|---|---|---|
| Ed25519 | `0x01` | raw 32-byte public key (RFC 8032 encoding) | 32 |
| ML-DSA-65 | `0x02` | raw FIPS 204 public key `pk` | 1952 |

Rules:
- The canonical form is the raw key, not SPKI DER. SPKI wrapping is an exchange format only and must be stripped before hashing. A SPKI-wrapped key whose inner bytes do not match the raw form is rejected.
- No other encodings are accepted for these suites: no compressed forms, no PEM, no JWK.
- Key length is checked against the table before hashing. A key of the wrong length is rejected, never truncated or padded.

## 3. Identifier construction

```
keyId = SHA-256( "SNN-HYBRID-KEY-ID-v1" || suiteTag (1 byte) || length (2 bytes, big-endian) || canonicalPublicKey )
```

- The domain string is ASCII, 20 bytes, with no terminator.
- `length` is the canonical key length from §2, so the framing is unambiguous.
- Output is 32 bytes, encoded as 64 lowercase hex characters in registry entries and envelopes.

A registry entry carries one identifier per suite. Ed25519 and ML-DSA-65 identifiers are computed independently and are never interchangeable: the suite tag is inside the hash, so an Ed25519 key cannot produce an ML-DSA-65 identifier, or the reverse.

## 4. Difference from the current prototype

`node/hybrid-signature-verifier.js` currently uses `SHA-256(raw key)` with no domain, suite tag, or length. That prototype value is **not** a key identifier under this specification. Any code that stores or compares identifiers must use §3. The prototype comparison must be replaced when the verifier is wired, and the change must be covered by a test that fails on the old value.

## 5. Required test vectors

Before implementation is accepted, the following must be produced by an independent implementation and stored as fixtures:

1. Ed25519 identifier for a fixed raw key.
2. ML-DSA-65 identifier for a fixed raw public key of 1952 bytes. The key should come from the NIST ACVP key-generation vectors already pinned in `pqc-acvp-kat-report.md`, or from a Bouncy Castle key, so the bytes are not produced by SmartNode code alone.
3. A SPKI-wrapped key that must be rejected, and a key with a wrong length that must be rejected.
4. Two different keys that differ only in the last byte must produce different identifiers.
5. The same raw bytes under the Ed25519 tag and the ML-DSA-65 tag must produce different identifiers.

## 6. Failure behavior

- Wrong suite tag, wrong length, or non-canonical encoding: reject with a coded error.
- An identifier that does not match the recomputed value: reject. The registry does not accept the envelope's identifier as a fact.

## 7. Open items

- Whether a validator may reuse a key identifier across validators. The registry proposal leaves this open; this specification does not decide it. Until decided, the registry must reject duplicate identifiers across validators.
- Whether the suite tag set may grow. Adding a suite requires a new domain string version (`v2`) so that existing identifiers never change meaning.
