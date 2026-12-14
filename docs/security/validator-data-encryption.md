# Validator data encryption at rest

**Status:** implemented standalone cryptographic utility and unit tests; not yet integrated with a production validator registry, database, backup system, or consensus state.

## Protected data and threat boundary

Use authenticated encryption for sensitive validator/operator records such as private contact references, recovery metadata, infrastructure details, and confidential incident material. Public validator keys, public endpoints, finalized receipts, and consensus-visible facts are not secrets and should not be hidden from protocol participants.

The utility in `node/validator-data-encryption.js` uses AES-256-GCM with:
- a fresh cryptographically random 96-bit nonce for every encryption;
- a 128-bit authentication tag;
- authenticated additional data binding the envelope to chain ID, validator ID, record type, schema version, algorithm version, and key identifier;
- strict envelope schema and canonical base64url validation;
- a 1 MiB plaintext limit and fail-closed authentication errors.

The ciphertext envelope contains no encryption key. The caller must provide a 32-byte key and stable key identifier.

## Key custody requirements

1. Production keys must be generated and held by a KMS/HSM or equivalent isolated secret manager. Do not store keys beside ciphertext, in source control, validator database rows, logs, crash dumps, or ordinary backups.
2. Do not derive the production key from a user password or reuse validator consensus signing keys as data-encryption keys.
3. Restrict decrypt permission to the minimum service identity and record type. Separate production, testnet, backup, and recovery key domains.
4. Use envelope encryption at scale: a KMS-managed key-encryption key wraps per-tenant/per-validator data-encryption keys. Cache plaintext data keys only briefly in protected process memory and zero buffers when practical.
5. Rotate keys by creating a new key ID and re-encrypting records. Keep old decrypt-only keys only for the approved migration/backup retention window. Never silently reinterpret an old key ID.
6. Backups must remain encrypted and access-controlled. Test restoration with the correct KMS recovery procedure; a database backup without the external key is intentionally unreadable.
7. Never log plaintext, keys, nonce/tag contents as secrets, or decrypted payloads. Audit key access, decrypt authorization, rotation, export, and recovery.
8. Require TLS 1.3 or an approved secure transport in transit. At-rest encryption does not replace transport security, access control, audit, or endpoint hardening.

## Validator signing keys are a separate boundary

This module encrypts data records only. It is not a validator signing-key vault and does not protect a key while it is loaded in process memory. Consensus signing keys should remain non-exportable in an HSM or isolated remote signer wherever possible. Enforce validator-wide single-writer fencing and anti-rollback at the actual signing boundary; a database epoch check cannot stop a stale process that still holds an exportable signing key.

## Integration blockers before production

- Select the production KMS/HSM provider and document availability, quorum, backup, recovery, access policy, and incident procedures.
- Integrate encrypt/decrypt at the canonical persistence boundary, not only in API handlers.
- Define which fields are secret, public, or hashed; avoid encrypting consensus-critical values that all nodes must deterministically reproduce.
- Add migration, rotation, backup/restore, access-audit, memory-handling, and multi-operator recovery tests.
- Prove plaintext never enters logs, telemetry, analytics, crash reports, or unencrypted snapshots.
- Perform independent cryptographic and operational security review.

No production key, database schema, Genesis, Mainnet, balance, consensus, or validator selection behavior is changed by this reference utility.
