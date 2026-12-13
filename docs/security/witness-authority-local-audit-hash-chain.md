# Witness authority-local audit hash chain

**Status:** implemented as a Draft security slice; CI validation is required before acceptance. This is not production activation.

## Construction

Each `(chainId, validatorPublicKey)` has an authority-local audit sequence and a 32-byte audit head. The initial head is 32 zero bytes. Each event computes:

```text
auditHash = SHA-256(
  "SNN-WITNESS-AUDIT-HASH-v1\\n"
  || previousAuditHashBytes
  || UTF8(canonicalJson([
       "SNN-WITNESS-AUDIT-v1",
       auditSequence,
       chainId,
       validatorPublicKey,
       operationId,
       eventType,
       requestDigest,
       fenceEpoch,
       previousGeneration,
       resultingGeneration,
       previousJournalDigest,
       resultingJournalDigest
     ]))
)
```

The domain separator and fixed-order JSON array prevent ambiguous concatenation and cross-protocol reuse. PostgreSQL stores both hashes on every audit row. The authority-local journal head advances to the same hash in the same transaction. Database triggers require the new event to link to the prior head and require the head update to match the inserted event. Migration 006 provisions a dedicated `NOLOGIN` `witness_local_adapter_runtime` role with column-scoped INSERT/UPDATE rights for the adapter's legal transitions only; it cannot change the authority identity, delete audit records, truncate tables, or own the schema. Deployment must explicitly grant this role to the adapter's login principal.

The event hash also binds the committed `resultCode`, so the audit chain and signed receipt cannot silently disagree about the terminal meaning of an intent or result. The receipt's `auditCheckpoint` is `sha256:<64 lowercase hex>` and is authority-specific: separate authorities have separate histories, sequence counters, and hash-chain heads, so their checkpoint values are expected to differ. Each authority signs its own checkpoint. The signer must persist the last accepted checkpoint independently for each authority and reject rollback or same-sequence equivocation. The checkpoint is not a cross-authority quorum-equality field; operation state, generation, request digest, journal digest, and fence epoch remain quorum-critical.

## Verification and recovery

`verifyAuditChain` reads the full ordered event stream on the authoritative primary, recomputes each event hash, checks sequence continuity and previous-hash links, and compares the final hash and count with the stored head. A mismatch returns `valid: false`; it must never be treated as a valid checkpoint.

The PostgreSQL adapter still preserves the existing ambiguous-COMMIT rule: an unknown outcome is resolved by querying the same operation ID. It must not create a replacement operation ID or repeat a state transition.

## Migration safety

Migration 006 fails with `WITNESS_AUDIT_HASH_BACKFILL_REQUIRED` if legacy audit rows or nonzero legacy audit sequences exist. This is intentional. Historical rows must not be assigned invented hashes or silently reset. Any database with existing audit history requires a separately reviewed backfill using a trusted external checkpoint before migration.

## Security limits

- Hash chaining detects row edits, deletions, reordering, missing events, and head mismatch when the chain is verified.
- A database owner or superuser can disable triggers and rewrite the entire chain and head. Therefore each authority's signed checkpoint must be retained outside that database in rollback-resistant signer storage and compared against that authority's previously accepted checkpoint during recovery.
- Hash chaining does not replace independent authority key custody, key-provider fencing, ownership transfer epochs, mTLS endpoint authentication, separate operator/cloud accounts, backup/restore drills, or independent security review.
- The CI four-database setup proves separate test database services and credentials only. It does not prove real-world organizational or cloud failure-domain independence.

No Genesis, consensus, economics, validator membership, Testnet/Mainnet activation, or production signing behavior is changed by this slice.
