import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const migration = readFileSync(
  new URL("../migrations/postgresql/002_witness_signing_operation_ledger.sql", import.meta.url),
  "utf8",
);

test("signing ledger binds one operation ID to one validator consensus tuple", () => {
  assert.ok(migration.includes("CREATE TABLE witness_signing_operations"));
  assert.ok(migration.includes("PRIMARY KEY (chain_id, validator_public_key, operation_id)"));
  assert.ok(migration.includes("UNIQUE (chain_id, validator_public_key, consensus_height, consensus_round, operation_type)"));
  assert.ok(migration.includes("operation_id ~ '^[0-9a-f]{64}$'"));
});

test("signing ledger requires an enrolled validator and current fencing epoch", () => {
  assert.ok(migration.includes("REFERENCES witness_validator_state (chain_id, validator_public_key)"));
  assert.ok(migration.includes("current_status <> 'ENROLLED' OR current_fence <> NEW.fence_epoch"));
  assert.ok(migration.includes("current_instance <> NEW.signer_instance_id"));
  assert.ok(migration.includes("WITNESS_SIGNING_FENCE_OR_ENROLLMENT_INVALID"));
});

test("intent must commit before a signature result can commit", () => {
  assert.ok(migration.includes("'INTENT_PENDING', 'INTENT_COMMITTED', 'COMMITTED', 'REJECTED'"));
  assert.ok(migration.includes("OLD.phase = 'INTENT_PENDING' AND NEW.phase = 'INTENT_COMMITTED'"));
  assert.ok(migration.includes("OLD.phase = 'INTENT_COMMITTED' AND NEW.phase = 'COMMITTED'"));
  assert.ok(migration.includes("WITNESS_SIGNING_PHASE_TRANSITION_INVALID"));
  assert.ok(migration.includes("signature IS NOT NULL AND octet_length(signature) = 64"));
});

test("committed phases require append-only matching audit events", () => {
  assert.ok(migration.includes("CREATE CONSTRAINT TRIGGER witness_signing_audit_complete"));
  assert.ok(migration.includes("DEFERRABLE INITIALLY DEFERRED"));
  assert.ok(migration.includes("event_type IN ('RESERVED', 'INTENT_COMMITTED', 'RESULT_COMMITTED', 'REJECTED')"));
  assert.ok(migration.includes("WITNESS_SIGNING_RESERVATION_AUDIT_MISSING"));
  assert.ok(migration.includes("WITNESS_SIGNING_INTENT_AUDIT_MISSING"));
  assert.ok(migration.includes("WITNESS_SIGNING_RESULT_AUDIT_MISSING"));
  assert.ok(migration.includes("BEFORE UPDATE OR DELETE ON witness_signing_audit"));
  assert.ok(migration.includes("WITNESS_SIGNING_TOMBSTONE_REQUIRED"));
  assert.ok(migration.includes("CREATE TRIGGER witness_signing_operation_no_delete"));
  assert.ok(migration.includes("CREATE TRIGGER witness_signing_audit_insert_guard"));
});

test("unknown intent outcomes must not be retried or silently rejected", () => {
  assert.ok(migration.includes("A row in INTENT_COMMITTED with unknown key outcome remains unresolved"));
  assert.ok(migration.includes("Never transition it to REJECTED or retry the key blindly"));
  assert.ok(migration.includes("SAME operation ID"));
});

test("migration has balanced PL/pgSQL bodies and avoids inverted update-row locking", () => {
  const opens = migration.match(/AS \$\$/g) ?? [];
  const closes = migration.match(/^\$\$;$/gm) ?? [];
  assert.equal(opens.length, 5);
  assert.equal(closes.length, 5);
  assert.doesNotMatch(migration, /AS \$\s*\n/);
  assert.ok(migration.includes("UPDATE has already locked the operation row before this BEFORE trigger"));
  assert.ok(migration.includes("The adapter MUST use SERIALIZABLE transactions"));
});

test("all terminal signing phases retain their reservation audit evidence", () => {
  assert.ok(migration.includes("WITNESS_SIGNING_RESERVATION_AUDIT_MISSING"));
  assert.ok(migration.includes("event_type = 'RESERVED'"));
  assert.ok(migration.includes("WITNESS_SIGNING_RESULT_AUDIT_MISSING"));
});
