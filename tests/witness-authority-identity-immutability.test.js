import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const migrationUrl = new URL(
  "../migrations/postgresql/005_witness_authority_identity_immutability.sql",
  import.meta.url,
);

test("Witness authority identity has forward-only mutation guards", async () => {
  const sql = await readFile(migrationUrl, "utf8");
  assert.match(sql, /BEFORE UPDATE OR DELETE ON witness_local_authority_identity/);
  assert.match(sql, /BEFORE TRUNCATE ON witness_local_authority_identity/);
  assert.match(sql, /WITNESS_LOCAL_AUTHORITY_IDENTITY_IMMUTABLE/);
  assert.match(sql, /REVOKE ALL ON witness_local_authority_identity FROM PUBLIC/);
  assert.match(sql, /BEGIN;[\s\S]*COMMIT;/);
});
