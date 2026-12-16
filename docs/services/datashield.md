# DataShield — Client-Side Encryption Specification

**Status:** Proposed only. No production encryption service or key-management integration is implemented.

## Objective
Protect arbitrary byte streams — documents, images, video, archives, database exports, server backups, and application data — before they leave the user's device. Storage providers and validators receive ciphertext, not plaintext keys.

## Encryption envelope
A versioned envelope should contain: protocolVersion, algorithmSuite, opaqueObjectId, keyId, nonce/noncePrefix as required by the selected AEAD, ciphertextLength, chunkIndex/count, authenticatedContext, ciphertext, and authenticationTag. Exact serialization and size limits must be fixed before implementation.

Use a reviewed AEAD such as AES-256-GCM or XChaCha20-Poly1305. Generate fresh cryptographically random DEKs per object or defined key domain. Never reuse a nonce with the same key. Use HKDF for key derivation where appropriate; password-based key wrapping requires calibrated, versioned parameters suitable for low-end devices and a reviewed KDF policy.

## Key ownership
- User controls DEK and recovery material.
- No plaintext key, password, seed phrase, or sensitive plaintext metadata is stored on-chain.
- Separate keys by object and purpose; bind network, object ID, chunk index, and schema version as authenticated context.
- Specify rotation, revocation, migration, backup, recovery, and irreversible-loss behavior.
- Do not add a provider backdoor. Compromised endpoints and plaintext in process memory remain in scope.

## Data pipeline
Local validation → fresh DEK → client-side AEAD encryption → authenticated chunking → manifest creation → distribution to independent providers → client-side retrieval hash verification → local decryption. Content format is opaque to storage.

## Privacy limits
Encryption does not automatically hide file size, timing, retrieval patterns, IP/network identity, or placement. Use opaque identifiers and minimize public metadata. Padding, batching, relays, and private retrieval are optional mitigations with explicit costs.

## Correctness and performance
Encryption preserves plaintext after successful decryption, but ciphertext adds metadata and may alter size. Chunking and redundancy add further overhead. Test Android low-memory devices, interrupted uploads, nonce uniqueness, tampering, wrong keys, key loss, rotation, and recovery. Never claim zero overhead or absolute security.

## Release gates
Cryptographic review, independent test vectors, fuzzing, key lifecycle design, recovery drills, device benchmarks, metadata privacy assessment, and explicit owner approval. PQC algorithms may be evaluated separately; their presence in a design does not make the active network post-quantum secure.