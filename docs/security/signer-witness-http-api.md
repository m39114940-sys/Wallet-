# External signer witness HTTPS API

**Status:** provider-neutral client protocol and TLS 1.3 mTLS server transport implemented; production backend, independent trust root, and signer-journal integration are not supplied.
**Scope:** authenticated read, first enrollment, and generation/digest compare-and-set for one remote validator signer identity.
**Transport:** HTTPS with TLS 1.3 mutual authentication, a dedicated signer-to-witness client identity, and a pinned witness-server SPKI fingerprint.

## 1. Trust boundary

The witness service MUST run outside the signer journal's rollback/backup domain and under a separate administrative boundary. Its client certificate and server pin are distinct from the remote signer's node-facing TLS identity. The witness service is not hosted by the signer process.

The client in `node/signer-anti-rollback-witness.js` sends requests through the existing pinned HTTPS transport. It requires:
- an HTTPS origin with no path, query, fragment, or embedded credentials;
- a dedicated mTLS client key/certificate;
- an explicit lowercase SHA-256 SPKI fingerprint for the witness server;
- immutable identity tuple `(chainId, validatorPublicKey, signerInstanceId)`;
- bounded request timeout.

The transport verifies the pinned server identity before sending request bytes. It also presents the dedicated client certificate. A server response must still pass strict schema and identity checks.

## 2. Endpoints

All requests are JSON POST requests. The identity tuple is included in every body and MUST be independently authorized by the witness service from the authenticated mTLS client identity. The server MUST NOT trust the body identity by itself.

### Read

`POST /v1/witness/read`

Request:
```json
{
  "identity": {
    "chainId": "chain-id",
    "validatorPublicKey": "<64 lowercase hex>",
    "signerInstanceId": "stable-instance-id"
  }
}
```

Enrolled response:
```json
{
  "state": {
    "chainId": "chain-id",
    "validatorPublicKey": "<64 lowercase hex>",
    "signerInstanceId": "stable-instance-id",
    "status": "enrolled",
    "generation": 0,
    "journalDigest": "<64 lowercase hex>",
    "lastCommittedSequence": 1
  }
}
```

An unknown identity returns the explicit `unenrolled` state with only the identity fields and status. A revoked identity returns status `revoked` with generation, digest, and sequence. A missing, stale, unauthenticated, or unavailable witness is never represented as an empty journal.

### First enrollment

`POST /v1/witness/enroll`

Additional request fields:
- `expectedAbsent: true`
- `initialJournalDigest`: SHA-256 of the canonical empty journal bytes;
- `approval`: auditable operator approval token.

The service MUST implement linearizable create-if-absent. Exact duplicate enrollment is idempotent; an existing identity with a different signer instance, key, chain, or digest is rejected. Enrollment requires a separate operator ceremony and Genesis identity verification.

Successful response:
```json
{
  "receipt": {
    "operation": "enroll",
    "identity": {
      "chainId": "chain-id",
      "validatorPublicKey": "<64 lowercase hex>",
      "signerInstanceId": "stable-instance-id"
    },
    "oldGeneration": null,
    "newGeneration": 0,
    "oldJournalDigest": null,
    "newJournalDigest": "<64 lowercase hex>",
    "auditSequence": 1,
    "receiptId": "<64 lowercase hex>"
  }
}
```

### Advance

`POST /v1/witness/advance`

Request fields:
- `expectedGeneration` and `expectedDigest`;
- `nextGeneration`, which MUST equal `expectedGeneration + 1`;
- `nextDigest`, SHA-256 of the exact canonical journal bytes after durable local write and directory fsync.

The service MUST perform a linearizable compare-and-set over generation and digest. It must reject stale, skipped, or competing updates. Exact retry of an already committed transition is idempotent and returns the same receipt.

The receipt binds identity, old/new generation, old/new digest, operation, audit sequence, and receipt ID. The client validates every field before accepting it.

### Digest-only update

`POST /v1/witness/update-digest`

Request fields:
- `expectedGeneration` (≥ 1) and `expectedDigest`;
- `nextDigest`, which MUST differ from `expectedDigest`.

The generation does not change. The service accepts this only directly after an `advance`, and refuses a new `advance` until it has happened. Receipt `operation` is `update-digest`, `oldGeneration === newGeneration`, and `auditSequence === 2 * generation + 1` (an `advance` to generation *g* has `auditSequence === 2g`; enrollment has 1). Invalid input returns 400 `WITNESS_DIGEST_UPDATE_INVALID`; ordering violations return 409 `WITNESS_DIGEST_UPDATE_PENDING` or `WITNESS_DIGEST_UPDATE_NOT_ALLOWED`.

## 3. Error behavior

The service may return explicit error codes:
- `WITNESS_UNENROLLED`
- `WITNESS_ALREADY_ENROLLED`
- `WITNESS_CAS_CONFLICT`
- `WITNESS_REVOKED`
- `WITNESS_STALE`
- `WITNESS_UNAUTHORIZED`
- `WITNESS_DIGEST_UPDATE_PENDING`
- `WITNESS_DIGEST_UPDATE_NOT_ALLOWED`

Network errors, non-200 responses, malformed JSON, invalid state, wrong identity, malformed receipts, or unrecognized errors fail closed. A timeout is an ambiguous outcome, not proof that an operation failed. Under this current protocol, a fresh state read cannot prove that a timed-out handler will never commit later; the signer MUST remain halted and MUST NOT retry under a new operation identity. Safe automatic resolution requires the operation-ledger extension in section 6.

## 4. Required service guarantees

The protocol client does not make an ordinary database strongly consistent. The service implementation must prove:
- linearizable create-if-absent and generation/digest CAS;
- authenticated, fresh reads from the authoritative state;
- durable audit sequence and immutable receipt semantics;
- idempotent exact retries after lost responses;
- correct behavior through failover, partition, restore, and concurrent writers;
- no administrative path that silently decrements generation or rewrites identity;
- separate operator credentials, backup domain, and incident/recovery controls.

## 5. Implementation boundary

The provider-neutral HTTPS client and `node/signer-witness-https.js` transport are present, with local mTLS integration tests. The transport is only an adapter over the provider-neutral service; it does not supply a production backend or independently authenticated freshness. Operator enrollment ceremony, signer journal write-order integration, startup reconciliation, and production runbooks remain outstanding. Until those pieces are complete and independently reviewed, the client must not be treated as proof of anti-rollback protection and the remote signer must not be used with production validator keys or real funds.


## 6. Required operation-ledger extension (not implemented)

The current HTTP routes do **not** yet accept `operationId`, expose operation status, or retain immutable terminal outcomes. This section records the required next protocol version; it is not a description of current behavior.

A future version MUST add:
- a caller-generated `operationId` (at least 128 bits of cryptographic randomness) to every mutating enrollment/advance request;
- a versioned canonical request digest bound to identity, operation type, expected state, and proposed state;
- `POST /v1/witness/operation-status` with `operationId`, returning exactly one of `PENDING`, `COMMITTED`, or `REJECTED` for an accepted operation;
- `OPERATION_ID_CONFLICT` when an ID is reused with a different request digest;
- exact-retry behavior that returns the same terminal result and receipt without reapplying the transition.

The service MUST durably reserve accepted operations and fence delayed handlers. `NOT_FOUND` is permitted only when the authoritative consistency domain proves the request was never accepted and cannot commit later. A read of the old generation is not a substitute for operation-status resolution.

The backend transaction and recovery requirements are specified in [Witness operation ledger backend contract](witness-operation-ledger-backend-contract.md). Until the client, service, HTTPS routes, durable backend, and fault-injection tests implement that contract together, operation-ID semantics remain unavailable and production signing remains prohibited.
