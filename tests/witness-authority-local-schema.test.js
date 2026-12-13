import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const migration = readFileSync(
  new URL("../migrations/postgresql/004_witness_authority_local_signing_journal.sql", import.meta.url),
  "utf8",
);
const auditMigration = readFileSync(
  new URL("../migrations/postgresql/006_witness_authority_audit_hash_chain.sql", import.meta.url),
  "utf8",
);

test("authority-local migration is transactional and pins one identity per database", () => {
  assert.match(migration, /\nBEGIN;/);
  assert.match(migration, /COMMIT;\s*-- IMPORTANT:/);
  assert.match(migration, /CREATE TABLE witness_local_authority_identity/);
  assert.match(migration, /singleton_id smallint PRIMARY KEY DEFAULT 1 CHECK \(singleton_id = 1\)/);
  assert.match(migration, /authority_id text NOT NULL UNIQUE/);
});

test("authority-local operations bind IDs, consensus tuples, digests and signer fences", () => {
  for (const required of [
    "CREATE TABLE witness_local_journal_head",
    "CREATE TABLE witness_local_signing_operations",
    "CREATE TABLE witness_local_signing_audit",
    "UNIQUE (chain_id, validator_public_key, consensus_height, consensus_round, operation_type)",
    "operation_id text NOT NULL CHECK (operation_id ~ '^[0-9a-f]{64}$')",
    "request_digest bytea NOT NULL CHECK (octet_length(request_digest) = 32)",
    "message_digest bytea NOT NULL CHECK (octet_length(message_digest) = 32)",
    "WITNESS_LOCAL_RESERVATION_FENCE_INVALID",
    "WITNESS_LOCAL_OPERATION_IDENTITY_IMMUTABLE",
  ]) assert.ok(migration.includes(required), `missing local journal invariant: ${required}`);
});

test("intent and result receipt payloads are separately retained for crash recovery", () => {
  assert.match(migration, /intent_receipt_payload jsonb/);
  assert.match(migration, /result_receipt_payload jsonb/);
  assert.match(migration, /rejection_receipt_payload jsonb/);
  assert.match(migration, /NEW\.intent_receipt_payload IS DISTINCT FROM OLD\.intent_receipt_payload/);
  assert.match(migration, /NEW\.result_receipt_payload IS NULL/);
  assert.match(migration, /NEW\.rejection_receipt_payload IS NULL/);
  assert.doesNotMatch(migration, /NEW\.receipt_payload\b/);
});

test("authority-local transition trigger preserves head-before-operation lock order", () => {
  const trigger = migration.slice(
    migration.indexOf("CREATE FUNCTION witness_local_guard_operation()"),
    migration.indexOf("CREATE FUNCTION witness_local_guard_audit_insert()"),
  );
  assert.equal((trigger.match(/FOR UPDATE/g) ?? []).length, 1,
    "only a new reservation may acquire the head lock inside this trigger");
  assert.match(migration, /-- touching this operation row; this trigger deliberately takes no head lock\./);
  assert.match(trigger, /NEW\.previous_generation <> h\.generation/);
  assert.match(trigger, /NEW\.previous_journal_digest IS DISTINCT FROM h\.journal_digest/);
  assert.match(trigger, /OLD\.phase = 'INTENT_COMMITTED' AND NEW\.phase = 'RESULT_COMMITTED'/);
});

test("authority-local journal has append-only audit and no-delete/no-truncate guards", () => {
  for (const required of [
    "witness_local_audit_no_mutation",
    "witness_local_operation_no_delete",
    "witness_local_head_no_delete",
    "witness_local_operation_no_truncate",
    "witness_local_audit_no_truncate",
    "witness_local_head_no_truncate",
    "WITNESS_LOCAL_AUDIT_SEQUENCE_MUST_ADVANCE_ONCE",
    "WITNESS_LOCAL_HEAD_MUST_ADVANCE_ONCE",
    "WITNESS_LOCAL_RESERVED_AUDIT_MISSING",
    "WITNESS_LOCAL_INTENT_AUDIT_MISSING",
    "WITNESS_LOCAL_RESULT_AUDIT_MISSING",
    "witness_local_head_audit_complete",
    "WITNESS_LOCAL_HEAD_AUDIT_MISSING",
  ]) assert.ok(migration.includes(required), `missing anti-rollback guard: ${required}`);
});

test("local receipt issuance is explicitly post-commit and not quorum-dependent", () => {
  assert.match(migration, /Sign that exact payload only AFTER commit\./);
  assert.match(migration, /Apply separately to EACH authority database/);
  assert.doesNotMatch(migration, /verifyReceiptQuorum/);
  assert.doesNotMatch(migration, /3-of-4 receipt bundle/);
});


test("audit hash-chain migration fails closed on unanchored legacy audit history", () => {
  assert.match(auditMigration, /WITNESS_AUDIT_HASH_BACKFILL_REQUIRED/);
  assert.match(auditMigration, /previous_audit_hash bytea NOT NULL/);
  assert.match(auditMigration, /audit_hash bytea NOT NULL/);
  assert.match(auditMigration, /NEW\.previous_audit_hash IS DISTINCT FROM h\.audit_hash/);
  assert.match(auditMigration, /WITNESS_LOCAL_HEAD_AUDIT_HASH_MISMATCH/);
  assert.match(auditMigration, /WITNESS_LOCAL_AUDIT_HASH_MUST_ADVANCE/);
});
