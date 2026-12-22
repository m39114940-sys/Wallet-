# Witness server runtime: durable store and deployment entrypoint

Date: 2026-12-20
Status: **deployable single-host witness service; not yet a production quorum member**.

## 1. What this batch adds

The external signer witness protocol already had three pieces: the provider-neutral
service logic (`node/signer-witness-service.js`), the mTLS HTTPS transport
(`node/signer-witness-https.js`), and the client used by the signer
(`node/signer-anti-rollback-witness.js`). What was missing was a store the service
could durably commit into and a process an operator could actually run.

- `node/witness-file-backend.js` implements the `read(key)` / `transact(key, callback)`
  contract the service requires, over one local filesystem directory.
- `node/witness-server.js` validates a deployment configuration, loads the TLS
  material, builds the service over that store, and serves the four signer routes.

This makes the witness runnable as an additional verification layer behind the
signer: the signer cannot advance its journal generation without a matching signed
receipt from this service, and the service refuses to answer if its own record
cannot be verified.

## 2. Durability and fail-closed rules

Every mutation is written to a fresh temporary file in the state directory, fsynced,
renamed over the record file, and the directory is fsynced before the transaction
returns. The stored envelope carries `version`, `key`, `record`, and a SHA-256 digest
over the canonical form of the first three fields.

**Security boundary:** this unkeyed SHA-256 digest detects accidental corruption and
simple byte edits; it is not an authenticity mechanism against an attacker who can
write the state directory, because that attacker can recompute the digest. Filesystem
ownership and host isolation are therefore mandatory assumptions, not cryptographic
proofs. This file backend also cannot detect restoration of an older, internally
consistent directory snapshot. It must not be treated as the independent monotonic
high-water anchor required by Witness v2.

A record that exists but cannot be parsed, has an unexpected field set, names a
different key, or fails its digest is reported as `WITNESS_BACKEND_STATE_INVALID`.
It is never reported as an absent identity, because an absent identity is what
authorizes a first enrollment.

One process owns the state directory through `.witness.lock`. A second process is
refused with `WITNESS_BACKEND_LOCKED`. A lock file left behind by a crash is
deliberately not reclaimed automatically: an operator inspects the directory, then
removes the file. `close()` removes the lock and is what a graceful shutdown calls.

Transactions on one key are serialized in-process, so a lost HTTP response can be
retried and resolved by the service as an exact idempotent retry rather than a second
generation advance.

Closing the backend while any transaction is queued or in flight is refused with
`WITNESS_BACKEND_BUSY`; the exclusive directory lock remains held until the caller
retries close after those transactions settle.

## 3. Configuration

A single JSON file, strict about unknown fields:

```json
{
  "version": 1,
  "listen": { "host": "0.0.0.0", "port": 8443 },
  "tls": {
    "keyFile": "/etc/snn-witness/tls/server-key.pem",
    "certFile": "/etc/snn-witness/tls/server-cert.pem",
    "clientCaFile": "/etc/snn-witness/tls/signer-client-ca.pem"
  },
  "stateDirectory": "/var/lib/snn-witness/state",
  "clients": { "<sha256 spki fingerprint of the signer client cert>": ["<identity key>"] },
  "enrollmentApprovalDigests": ["<sha256 of the operator approval token>"],
  "timeoutMs": 3000,
  "maxRequestBytes": 4096
}
```

`clients` maps each provisioned signer client-certificate fingerprint to the identity
keys it may act for; the transport derives the fingerprint from the verified TLS peer
certificate, so a body-supplied identity is never trusted on its own.

`enrollmentApprovalDigests` holds only SHA-256 digests of operator approval tokens,
compared in constant time. An empty list is valid and means no enrollment can be
performed by that deployment: it can only read and compare-and-set an identity that
was enrolled earlier. Rotate the token after a first enrollment ceremony.

Run it with:

```sh
node node/witness-server.js --config /etc/snn-witness/witness.json
```

The process prints one readiness line with the bound address and nothing else. It
shuts down on `SIGTERM` or `SIGINT`, closing the listener and releasing the store lock.
Configuration, TLS, and store failures exit non-zero with the error code only.

## 4. Deployment steps

1. Provision the host outside the signer journal backup/rollback domain, under a
   separate administrative boundary, as required by `signer-witness-http-api.md`.
2. Create the state directory owned by the service user with mode `0700`; create it
   empty. The server verifies the final directory and path components, rejects
   symlinks or writable untrusted ancestors, and fails closed on unreadable or
   foreign records. System-owned ancestors are allowed if they are not writable by
   untrusted users, including a root-owned sticky temporary directory.
3. The file backend requires POSIX ownership/mode metadata, `O_NOFOLLOW`,
   `O_DIRECTORY`, and a descriptor-relative namespace (`/proc/self/fd` on Linux or
   `/dev/fd` on supported BSD/macOS systems). It refuses startup if these protections
   are unavailable; Windows ACL equivalence is not implemented.
4. Issue the server certificate and the dedicated signer client certificate; pin the
   server SPKI fingerprint in the signer configuration.
5. Write the configuration file with the client fingerprint and the approval digest.
6. Start the process, then perform the first enrollment ceremony and confirm the
   signer reads the same generation and digest it wrote.
7. Keep the state directory on a filesystem whose fsync is real; a store on a network
   filesystem without durable rename semantics breaks the guarantee this service makes.

## 5. What this batch does not provide

- No multi-host quorum. One witness process is one authority; the 3-of-4 independent
  authority requirement is unchanged and unfulfilled by this module.
- No replication, backup automation, or disaster recovery procedure for the state
  directory. A restore is a rollback unless the restore point is itself verified.
- No operator CLI for enrollment, revocation, or lock removal. Those remain manual
  and audited procedures.
- No signer-side wiring change: the signer still needs an explicit, reviewed decision
  to require this witness before every signature.
- No independent security review, and no Testnet or Mainnet activation.

## 6. Test coverage

`tests/witness-file-backend.test.js` covers restart durability, serialized concurrent
transactions, ignored temporary files, fail-closed reads on corrupt and tampered
records, unchanged state after a failed transaction, exclusive locking including a
stale lock, and explicit configuration/key/closed-store rejections.

`tests/witness-server.test.js` starts the real HTTPS server over TLS 1.3 mutual
authentication and covers the unenrolled read, a refused enrollment approval, a
successful enrollment, a generation advance, an exact idempotent retry, the persisted
generation after a full restart, rejection of a client certificate outside the trust
anchors, and refusal to start on an invalid configuration, a stale lock, or missing
TLS material.

Passing these tests does not establish multi-host consensus safety, production key
custody, or readiness to authorize real funds.
