# External signer witness integration gate — 2026-12-12

**Status: BLOCKED — client and reference service exist, but the signer does not consume them.**
**Scope:** PR #193 / `work/witness-state-proof-2026-12-11`.
**Safety:** no consensus, Genesis, validator roster, economics, Testnet, Mainnet, or key changes.

## Verified implementation boundary

The branch contains:

- `node/signer-anti-rollback-witness.js`: provider-neutral HTTPS client with identity binding, pinned server SPKI fingerprint, mTLS client identity, bounded timeout, strict response shape, and generation/digest CAS.
- `node/signer-witness-https.js`: TLS 1.3 mTLS HTTP transport, bounded request/response sizes, bounded connections/headers, strict JSON parsing, and read/enroll/advance routes.
- `node/signer-witness-service.js` and witness storage components: reference service/storage implementation.
- `node/validator-signer-journal.js`: local write-ahead intent and signed-record journal.
- `node/signer-startup-reconciliation.js`: startup evidence collection/reconciliation components.

The integration is not complete. The signer CLI/journal path still uses the local journal signing flow and does not construct or call `createRemoteSignerWitnessClient()` around each durable journal transition. A startup proof check is not a substitute for externally witnessing each state transition.

## Required transaction protocol

For every signer journal mutation, use a stable, cryptographically random operation ID and a canonical request digest. The backend must atomically bind the operation ID to one request and perform the expected-generation/expected-digest compare-and-set.

### Intent phase

1. Derive the next complete journal state and its canonical digest without calling the private-key provider.
2. Submit the intent transition to the external witness with expected old generation/digest, next generation/digest, and a fresh operation ID.
3. On success, validate the receipt's identity, operation ID, old/new generation and digests, and audit sequence.
4. If the response is lost or times out, query the same operation ID. Do not allocate a replacement ID, assume failure, or call the key provider while the outcome is unresolved.
5. Only after an authenticated terminal COMMITTED result may the signer proceed to the key operation.

### Signature phase

1. Produce the signature for the exact canonical message.
2. Verify it against the configured validator public key.
3. Derive the signed journal state and digest.
4. Advance the external witness using the same exact retry/status-resolution rules.
5. Persist the local signed state in a crash-safe order that can be reconciled against the witnessed digest.
6. Return the signature only after both local durability and externally witnessed commitment are proven. If any step is ambiguous, halt signing and require reconciliation.

The precise ordering must be implemented as a crash-recoverable state machine; a simple call before or after `persist()` is insufficient. Every crash boundary must have one deterministic recovery path.

## Mandatory fault-injection acceptance tests

- Witness unavailable before intent: private-key provider is never called.
- Intent CAS conflict: signer remains halted; no signature.
- Intent commit succeeds but response is lost: same operation ID resolves to the original receipt; no duplicate generation.
- Intent request remains queued and commits after timeout: signer stays blocked until that same operation is resolved.
- Crash after witnessed intent but before local persist: restart reconciles exact intent; no different tuple/target is signed.
- Crash after local intent but before witness response: restart resolves operation ID; never infer absence from timeout.
- Key provider throws after witnessed intent: intent remains a permanent anti-equivocation reservation.
- Signature is produced but final witness advance is unavailable: signature is not returned; restart resolves the exact final operation.
- Final witness commit succeeds but response is lost: exact retry returns the original receipt; no double increment.
- Operation ID reused with different request bytes: backend rejects it.
- Two signer processes race for one validator: backend fencing permits only the authorized active signer instance.
- Witness rollback, stale replica, lost tombstone, restore from backup, revoked identity, changed trust anchor, and malformed receipt: signing remains disabled.
- Local journal missing after enrollment: startup halts; it must not silently initialize an empty journal.
- Fresh first enrollment: requires explicit auditable approval and an independently retained trust anchor; a marker beside the journal is not sufficient.

## Deployment and merge gates

1. Select an independently administered durable backend and trust-anchor ownership model.
2. Prove serializable CAS, idempotent operation status, terminal rejection fencing, retention/tombstone behavior, failover consistency, and backup/restore safety.
3. Integrate the client into the journal's intent and signed-state transitions and into CLI startup.
4. Add the fault-injection tests above, including process-kill tests at every persistence/network boundary.
5. Run focused tests and the full CI matrix on the exact final PR head.
6. Obtain independent security review of protocol, backend operations, key custody, and recovery procedures.
7. Reconcile the PR branch with current `main` in a conflict-aware change; do not force-push or blindly rebase the long-diverged branch.

Until all gates pass, the remote signer/Witness path is experimental. Do not claim production anti-rollback protection, enable production validator keys, or merge/deploy it as a completed security control.
