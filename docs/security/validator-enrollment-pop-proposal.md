# Validator enrollment proof-of-possession proposal

**Status: design proposal only — not approved for implementation or consensus use.**

This proposal defines a possible offline proof that an operator controls both the validator consensus key and the TLS private key named in a candidate validator roster. It reuses existing repository primitives where possible. It does not enroll validators, modify Genesis, change consensus, or authorize a network launch.

## 1. Existing repository evidence

- node/identity.js already defines a domain-separated Ed25519 challenge message, snn-hello-v1, binding chain ID, verifier ID, a 32-byte nonce, and the claimed node ID.
- node/handshake.js already issues random 32-byte nonces, bounds pending challenges, expires them, consumes each nonce before checking the proof, and verifies the signature against the claimed public key.
- chain/crypto.js provides canonicalJson, sha256Hex, signText, and verifyText.
- node/tls.js creates Ed25519 TLS identities and derives the TLS fingerprint from the certificate's DER SubjectPublicKeyInfo.
- node/genesis-roster.js can assemble a deterministic candidate Genesis from public keys, stake strings, and TLS fingerprints. It deliberately does not verify enrollment.

The existing node handshake proves a node identity only. It does not prove that the same operator controls a validator consensus key and the TLS key listed in the validator roster.

## 2. Proposed proof model

Require two independent signatures over the exact same enrollment challenge:

1. **Consensus-key proof:** Ed25519 signature by the validator consensus private key, verified against the roster's publicKey using the existing verifyText primitive.
2. **TLS-key proof:** Ed25519 signature by the private key corresponding to the submitted TLS certificate, verified against that certificate's public key. The certificate's SPKI fingerprint must equal the roster's tlsFingerprint.

A valid proof establishes cryptographic possession of both private keys at challenge time. It does not establish that the keys are held by different people, that the operator is independent, or that the operator is authorized to join. Those remain separate approval and operational checks.

## 3. Challenge envelope (proposed v1)

Use a strict, versioned object with exactly these fields:

| Field | Requirement |
|---|---|
| protocol | Exact string snn-validator-enrollment-pop-v1 |
| chainId | Exact target network chain ID |
| genesisHash | Hash of the candidate Genesis being reviewed |
| rosterDigest | SHA-256 of canonical JSON for the sorted public roster |
| publicKey | Validator consensus public key, 64 lowercase hex characters |
| tlsFingerprint | TLS certificate SPKI fingerprint, 64 lowercase hex characters |
| verifierId | Stable identity of the authorized enrollment verifier |
| nonce | Fresh random 32-byte value, 64 lowercase hex characters |
| expiresAt | Finite expiry time issued by the verifier |

The signed message is the domain prefix SNN-VALIDATOR-ENROLLMENT-POP-V1| followed by the canonical JSON serialization of the exact envelope.

The domain prefix prevents the proof from being reused as a transaction, consensus vote, node handshake, or other signature. The challenge binds the proof to one chain, one candidate Genesis, one roster, one validator identity, one TLS identity, and one verifier.

### Roster digest

Compute the digest from a canonical, deterministically sorted array containing only the public roster fields: publicKey, stake, and tlsFingerprint.

Do not include proof signatures in this digest or in Genesis. This avoids a circular dependency between the candidate Genesis hash and signatures over that hash. The candidate Genesis hash is computed first; the verifier then issues challenges bound to that hash and roster digest.

## 4. Proof artifact (proposed v1)

The operator returns:
- the exact challenge envelope;
- the TLS certificate PEM;
- the consensus-key signature (128 lowercase hex characters);
- the TLS-key signature (64-byte Ed25519 signature, 128 lowercase hex characters).

The verifier must:

1. Reject unknown/missing fields, malformed encodings, non-canonical envelope representations, or unsupported protocol versions.
2. Confirm that the challenge was issued by this verifier, is still within its finite validity period, and has not previously been consumed.
3. Consume the nonce before cryptographic verification, including when a proof is invalid, so the same challenge cannot be tried repeatedly.
4. Recompute and compare the candidate Genesis hash and roster digest from the exact approved candidate files.
5. Confirm the envelope's chain ID, verifier ID, consensus public key, and TLS fingerprint exactly match the candidate roster and verifier state.
6. Verify the consensus-key signature over the exact domain-separated message.
7. Parse the TLS certificate, require an Ed25519 public key, recompute its SPKI fingerprint, and compare it to the roster fingerprint.
8. Verify the TLS-key signature over the same exact message using the public key in that certificate.
9. Record the result in an auditable enrollment record without storing either private key.

A failure in any step rejects the proof. There is no fallback to a one-key proof.

## 5. Challenge lifecycle and replay resistance

- The verifier generates the nonce with a cryptographically secure random source. Nonces must be unique among pending and recently consumed challenges.
- Use a finite, configurable TTL. A challenge must expire; do not accept proofs with a missing expiry or a verifier clock that cannot establish validity.
- Pending challenges must be bounded. If the bound is reached, reject new challenges rather than allowing unbounded memory growth.
- A nonce is single-use and is consumed before signature verification.
- On verifier restart, either restore a durable, integrity-protected challenge ledger or invalidate every outstanding challenge. Never silently recreate pending challenges.
- Reissuing a challenge produces a new nonce and new signed message. Never reuse a nonce after timeout or an uncertain result.
- Proof files are bound to the candidate Genesis hash and roster digest. Any change to chain ID, validator key, stake, TLS fingerprint, roster, or candidate Genesis requires a new challenge and proof.

## 6. TLS certificate considerations

The current TLS helper creates self-signed Ed25519 certificates and fingerprints the SubjectPublicKeyInfo. A proof verifier must pin the certificate by that fingerprint and verify possession of its corresponding private key. A fingerprint by itself is not proof of possession.

The enrollment proof is separate from the live mutual-TLS handshake. Runtime peer authentication must continue to enforce the configured TLS pins and TLS 1.3 policy. Certificate rotation requires a new approved roster/identity transition; it must not be silently inferred from a new certificate.

### 6.1 Key-format boundary for implementation

The existing helper APIs do not accept PEM certificate/key strings directly:

- `verifyText(publicKeyHex, message, signatureHex)` imports a 32-byte raw Ed25519 public key from hex.
- `signText(privateKeyDerHex, message)` imports a DER-encoded Ed25519 private key from hex (PKCS#8 as used by the repository signing helpers).
- `createTlsIdentity()` returns a PEM TLS private key and PEM X.509 certificate. The certificate fingerprint is SHA-256 over DER SubjectPublicKeyInfo, which is not the same byte representation as the 32-byte raw Ed25519 public key expected by `verifyText`.

Therefore an implementation must explicitly and testably:

1. Parse the submitted certificate as an X.509 certificate and require an Ed25519 public key.
2. Derive the 32-byte raw Ed25519 public key from the certificate public-key object (for example, via its JWK `x` member), then verify that its SPKI fingerprint equals the roster fingerprint.
3. Import the TLS PEM private key as a private KeyObject and either sign using Node's Ed25519 signing API, or export it as PKCS#8 DER and pass that DER to `signText`. Never treat the certificate's SPKI DER bytes as a raw Ed25519 public key.
4. Verify that the certificate public key corresponds to the private key by verifying the TLS proof signature against the extracted raw public key.
5. Test the conversion path using the exact certificate and key formats emitted by `createTlsIdentity()`, plus mismatched-key and non-Ed25519 cases.

The current `fingerprintOfPem()` helper checks the SPKI fingerprint but does not itself enforce certificate validity dates or a certificate trust policy. The enrollment verifier must apply the certificate policy approved for the ceremony; a matching fingerprint alone is not certificate validation. The exact policy remains an owner/reviewer decision, not an implicit change in this proposal.

## 7. Approval and Genesis boundary

A valid dual-key proof is necessary but not sufficient for enrollment.

Before a candidate roster is accepted, a separate authorized approval process must confirm:
- the operator is authorized to propose this validator;
- validator operators are independently controlled (not merely multiple keys on one host or by one entity);
- stake and weight allocation follow the already approved economic/consensus policy;
- the candidate Genesis hash and all critical parameters match across independent reviewers.

The proof artifacts and approval records should be retained alongside the ceremony record, not inserted into consensus messages or silently added to Genesis. No validator should begin signing until the existing durable anti-equivocation journal and signer readiness requirements are met.

## 8. Required tests before implementation

A future implementation must cover at least:
- valid dual-key proof;
- wrong consensus key and wrong TLS key independently;
- mismatched TLS certificate/fingerprint;
- non-Ed25519 TLS certificate;
- altered chain ID, Genesis hash, roster digest, verifier ID, public key, fingerprint, or nonce;
- expired, unknown, duplicate, and already-consumed nonces;
- malformed, unknown, missing, duplicate, and non-canonical JSON fields;
- verifier restart with pending challenges;
- challenge-capacity exhaustion;
- certificate/key mismatch;
- proof replay against another chain, roster, verifier, or candidate Genesis.

## 9. Decisions still required

This document does not silently decide the protocol. Before implementation, the project owner and an independent security reviewer must approve:

1. Whether dual-key proof is mandatory for the first public Testnet and Mainnet ceremonies.
2. The exact challenge field names, canonical encoding, domain prefix, and protocol version.
3. The verifier identity model and who is authorized to issue challenges.
4. The challenge TTL and durable challenge-ledger policy.
5. The exact TLS certificate policy, including certificate lifetime and rotation.
6. The approval evidence required to establish operator authorization and validator independence.

Until these decisions are approved, keep this as a proposal. Do not implement a new signing preimage, accept validator enrollment proofs, change Genesis, or activate a validator based on this document.

## 10. Explicit non-goals

This proposal does not:
- change consensus messages, quorum, validator weights, or chain rules;
- add new Genesis fields or alter existing Genesis serialization;
- generate, export, or transmit private keys;
- establish legal identity or prove organizational independence;
- authorize Testnet/Mainnet launch or real funds;
- replace durable anti-equivocation protection, signer journals, or independent review.
