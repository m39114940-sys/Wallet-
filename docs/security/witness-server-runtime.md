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

## 5. Rollback and recovery procedure

This section is the operator procedure required by issue #372. The file backend
fails closed on unsafe paths and damaged records, but it cannot detect restoration of
an older, internally consistent copy of the state directory. The envelope digest is
unkeyed, so any local user or backup operator who can write the directory can also
recompute it. A restored snapshot is therefore a rollback unless an independent
authority proves it is current. Follow these rules and never reset the state directory
to empty to "recover" a failure, because an absent identity authorizes a new first
enrollment.

### 5.1 Stop and preserve evidence

1. Stop signing first. A signer that cannot obtain a valid witness response must stay
   stopped; do not start it against an uncertain witness state.
2. Stop the witness process with `SIGTERM` or `SIGINT` so a graceful shutdown releases
   `.witness.lock`. Do not remove the lock by hand while a process may still run.
3. Preserve the whole state directory, its file metadata, and the process logs before
   changing anything. Do not delete a record, temporary file, or lock to see whether
   startup then succeeds.

### 5.2 Stale lock after a crash

The backend never reclaims `.witness.lock` automatically. After a crash, confirm on
the host that no witness process is running or paused for this state directory and
that no queued transaction still owns the lock. Only then remove `.witness.lock`
manually and restart the service. If the crash happened during a write, the next
startup must also pass the record verification checks below.

### 5.3 Refused records and path failures

| Error code | Meaning | Required action |
|---|---|---|
| `WITNESS_BACKEND_STATE_INVALID` | A record is corrupt, has an unexpected field set, names another key, fails its digest, or is a symlink/hard link/unsafe file. | Keep the directory intact. Treat the identity as untrusted. Do not create an empty replacement record. Recover only from a verified external state copy or a reviewed re-enrollment ceremony with the signer and all required authorities. |
| `WITNESS_BACKEND_CONFIGURATION_INVALID` | The directory is missing, symlinked, not owned by the service user, or too permissive; or the platform lacks the required protections. | Fix ownership and mode to `0700` on a private directory (files `0600`) and restart. Do not weaken the directory to make startup succeed. |
| `WITNESS_BACKEND_DIRECTORY_CHANGED` | The state directory path was replaced or removed while the process was running. | Keep both the original and replacement directories and the lock state for investigation. Restart only on the proven original directory. |
| `WITNESS_BACKEND_LOCK_INVALID` or `WITNESS_BACKEND_LOCKED` | The lock file changed, or another process owns it. | Stop the other process if it is legitimate; never unlink a lock that belongs to an unknown or replaced directory. |
| `WITNESS_BACKEND_IO_ERROR` | An fsync, rename, or later write failed. | Do not continue with writes. Restart the service after checking storage health; if a write result is ambiguous, verify its generation and digest against the independent authority before allowing signing. |

### 5.4 Restore or rollback from backup

A local backup or filesystem snapshot is only a candidate. It is not proof of
freshness and must not be restored over live witness state without the following
checks:

1. Confirm the backup was taken while no witness transaction was in flight and that
   its `.witness.lock` is absent. A backup with an active lock is an unclean copy.
2. Inspect every record file name, owner, mode, link count, and digest as required in
   sections 2 and 3. A copy that fails these checks is rejected.
3. Compare each restored record's generation and journal digest with the independent
   high-water evidence held outside this state directory, such as the signer journal
   and the other witness authorities. The restored state must be equal to or newer
   than the highest independently verified state for the same identity. If it is
   older, or the comparison cannot be completed, the restore is a rollback: keep
   signing disabled.
4. When the restored copy passes those checks, start the witness, verify that reads
   return the expected identity and generation, then start the signer and confirm it
   agrees with the witness receipt.
5. If no copy passes the checks, keep signing disabled. Recover by a reviewed operator
   ceremony tied to the signer, its journal history, and the required independent
   witness authorities. Never delete the directory or erase records to force a new
   first enrollment.

Automating backups is out of scope for this module. Until independent witness
authorities and an external monotonic anchor are deployed and reviewed, a single
restored file backend cannot re-establish anti-rollback safety alone.

## 6. What this batch does not provide

- No multi-host quorum. One witness process is one authority; the 3-of-4 independent
  authority requirement is unchanged and unfulfilled by this module.
- No replication or backup automation. Restoring the state directory is an operator
  procedure; use the checks in section 5. A restore is a rollback unless the restore
  point is verified against independent evidence.
- No operator CLI for enrollment, revocation, or lock removal. Those remain manual
  and audited procedures as described in section 5.
- No signer-side wiring change: the signer still needs an explicit, reviewed decision
  to require this witness before every signature.
- No independent security review, and no Testnet or Mainnet activation.

## 7. Test coverage

`tests/witness-file-backend.test.js` covers restart durability, serialized concurrent
transactions, ignored temporary files, fail-closed reads on corrupt and tampered
records, unchanged state after a failed transaction, exclusive locking including a
stale lock, explicit configuration/key/closed-store rejections, and the filesystem
hardening checks: symlinked state directory, unsafe directory permissions, foreign
directory owner where testable, symlinked record, hard-linked record, and replaced
state directory path.

`tests/witness-server.test.js` starts the real HTTPS server over TLS 1.3 mutual
authentication and covers the unenrolled read, a refused enrollment approval, a
successful enrollment, a generation advance, an exact idempotent retry, the persisted
generation after a full restart, rejection of a client certificate outside the trust
anchors, and refusal to start on an invalid configuration, a stale lock, or missing
TLS material.

Passing these tests does not establish multi-host consensus safety, production key
custody, or readiness to authorize real funds.
