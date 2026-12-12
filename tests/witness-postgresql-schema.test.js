import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const migration = readFileSync(
  new URL("../migrations/postgresql/001_witness_operation_ledger.sql", import.meta.url),
  "utf8",
);

test("Witness PostgreSQL migration uses balanced PL/pgSQL dollar-quoted bodies", () => {
  const openers = migration.match(/AS \$\$/g) ?? [];
  const closers = migration.match(/^\$\$;$/gm) ?? [];
  assert.equal(openers.length, 5, "all five PL/pgSQL functions must use $$ openers");
  assert.equal(closers.length, 5, "all five PL/pgSQL functions must close with $$;");
  assert.doesNotMatch(migration, /AS \$(?:\r?\n)/, "bare dollar is not a valid function-body delimiter");
  assert.doesNotMatch(migration, /^\$;$/m, "bare dollar close is not a valid function-body delimiter");
});

test("Witness migration retains operation, state, audit and anti-mutation guards", () => {
  for (const required of [
    "CREATE TABLE witness_validator_state",
    "CREATE TABLE witness_operations",
    "CREATE TABLE witness_audit",
    "witness_one_pending_operation_per_validator",
    "witness_guard_validator_state",
    "witness_reject_audit_mutation",
    "witness_guard_operation_transition",
    "witness_reject_operation_delete",
    "witness_reject_validator_state_delete",
  ]) {
    assert.ok(migration.includes(required), `missing required migration element: ${required}`);
  }
});

test("Witness validator revocation is monotonic and cannot be reversed", () => {
  assert.ok(
    migration.includes("OLD.enrollment_status = 'REVOKED' AND NEW.enrollment_status <> 'REVOKED'"),
    "a revoked validator must never be reactivated by an update",
  );
  assert.ok(
    migration.includes("WITNESS_VALIDATOR_REVOCATION_ROLLBACK"),
    "revocation rollback must fail closed with a stable error",
  );
});
