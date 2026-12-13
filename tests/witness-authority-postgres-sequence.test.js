import test from "node:test";
import assert from "node:assert/strict";
import { createPostgresWitnessAuthoritySequenceAllocator } from "../node/witness-authority-postgres-sequence.js";

function fakePool({ inRecovery = false, sequence = "1", failAllocation = false } = {}) {
  const calls = [];
  const releases = [];
  return {
    calls,
    releases,
    async connect() {
      return {
        async query(sql, params) {
          calls.push({ sql, params });
          if (sql.includes("pg_is_in_recovery")) return { rows: [{ in_recovery: inRecovery }] };
          if (failAllocation) throw new Error("connection lost during allocation");
          return { rows: [{ sequence }] };
        },
        release(destroy) { releases.push(destroy); },
      };
    },
  };
}

test("PostgreSQL sequence allocator checks primary on the same connection before allocation", async () => {
  const pool = fakePool({ sequence: "17" });
  const allocate = createPostgresWitnessAuthoritySequenceAllocator({ pool, authorityId: "authority-1" });
  assert.equal(await allocate(), 17);
  assert.equal(pool.calls.length, 2);
  assert.match(pool.calls[0].sql, /pg_is_in_recovery/);
  assert.match(pool.calls[1].sql, /witness_allocate_authority_statement_sequence/);
  assert.deepEqual(pool.calls[1].params, ["authority-1"]);
  assert.deepEqual(pool.releases, [false]);
});

test("PostgreSQL sequence allocator fails closed on a standby without allocating", async () => {
  const pool = fakePool({ inRecovery: true });
  const allocate = createPostgresWitnessAuthoritySequenceAllocator({ pool, authorityId: "authority-1" });
  await assert.rejects(allocate(), (error) => error.code === "WITNESS_SEQUENCE_PRIMARY_UNAVAILABLE");
  assert.equal(pool.calls.length, 1);
  assert.deepEqual(pool.releases, [true]);
});

test("PostgreSQL sequence allocator destroys a connection after an ambiguous allocation error", async () => {
  const pool = fakePool({ failAllocation: true });
  const allocate = createPostgresWitnessAuthoritySequenceAllocator({ pool, authorityId: "authority-1" });
  await assert.rejects(allocate(), /connection lost during allocation/);
  assert.equal(pool.calls.length, 2);
  assert.deepEqual(pool.releases, [true]);
});

test("PostgreSQL sequence allocator rejects unsafe or malformed sequence results", async () => {
  for (const sequence of ["0", "-1", "not-a-number", "9007199254740992"]) {
    const pool = fakePool({ sequence });
    const allocate = createPostgresWitnessAuthoritySequenceAllocator({ pool, authorityId: "authority-1" });
    await assert.rejects(allocate(), (error) => error.code === "WITNESS_SEQUENCE_RESULT_INVALID");
    assert.deepEqual(pool.releases, [true]);
  }
});

test("PostgreSQL sequence allocator validates its fixed authority identity", () => {
  assert.throws(() => createPostgresWitnessAuthoritySequenceAllocator({
    pool: fakePool(), authorityId: "authority id with spaces",
  }), /PostgreSQL pool and valid authority ID are required/);
});
