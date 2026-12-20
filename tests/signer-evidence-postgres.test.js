// Unit tests for the PostgreSQL evidence store with an injected pg-compatible fake pool.
// The real-database check is in the integration test below and runs only when
// WITNESS_POSTGRES_URL points at a disposable database with migration 007 applied.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openSigningOnDurableEvidence, startupEvidenceDigest } from "../node/signer-startup-evidence-gate.js";
import { createPostgresEvidenceStore } from "../node/signer-startup-evidence-postgres.js";

const hex = (c) => c.repeat(64);

function reconciliation(overrides = {}) {
  return {
    status: "reconciled",
    signingAllowed: true,
    chainId: "snn-test",
    validator: hex("a"),
    signerInstanceId: "signer-1",
    reconciliationDigest: hex("b"),
    signerDigest: hex("c"),
    signerGeneration: 7,
    signerRecordCount: 7,
    witnessHeight: 42,
    ...overrides,
  };
}

// A tiny in-memory stand-in: it understands only the statements the store issues.
function fakePool({ failInsert = false } = {}) {
  const rows = [];
  const log = [];
  const client = {
    async query(sql, params = []) {
      log.push(sql.trim().split(/\s+/).slice(0, 2).join(" "));
      if (sql.startsWith("SELECT record FROM")) {
        const scope = params[0];
        const matching = rows.filter((r) => r.scope_key === scope)
          .sort((a, b) => b.signer_generation - a.signer_generation);
        return { rows: matching.slice(0, 1).map((r) => ({ record: r.record })) };
      }
      if (sql.startsWith("INSERT INTO")) {
        if (failInsert) throw new Error("connection reset");
        rows.push({ scope_key: params[0], signer_generation: params[4], record: JSON.parse(params[10]) });
        return { rows: [] };
      }
      return { rows: [] };
    },
    release() { log.push("RELEASE"); },
  };
  return {
    rows,
    log,
    async query(sql, params) { return client.query(sql, params); },
    async connect() { return client; },
  };
}

test("the store appends inside one transaction under a scope advisory lock", async () => {
  const pool = fakePool();
  const store = createPostgresEvidenceStore(pool);
  const opened = await openSigningOnDurableEvidence({ reconciliation: reconciliation(), store, now: 1_000 });
  assert.equal(opened.resumed, false);
  assert.equal(pool.rows.length, 1);
  const order = ["BEGIN", "pg_advisory_xact_lock", "INSERT INTO", "COMMIT"].map((step) =>
    pool.log.findIndex((entry) => entry.includes(step)));
  assert.ok(order.every((index) => index >= 0), `missing step in ${pool.log.join(" | ")}`);
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.ok(pool.log.indexOf("RELEASE") > order[3], "the client is released after COMMIT");
});

test("a stale expectation rolls back and is reported as PRIOR_MISMATCH", async () => {
  const pool = fakePool();
  const store = createPostgresEvidenceStore(pool);
  await openSigningOnDurableEvidence({ reconciliation: reconciliation(), store, now: 1_000 });
  await assert.rejects(
    () => store.appendIfPrior(null, { ...reconciliation(), version: 1, openedAt: 2_000, chainId: "snn-test",
      validator: hex("a"), signerInstanceId: "signer-1", reconciliationDigest: hex("b"), signerDigest: hex("c"),
      signerGeneration: 8, signerRecordCount: 8, witnessHeight: 42 }),
    (e) => e.code === "PRIOR_MISMATCH",
  );
  assert.ok(pool.log.includes("ROLLBACK"));
  assert.equal(pool.rows.length, 1);
});

test("a failed insert rolls back and fails the gate closed", async () => {
  const pool = fakePool({ failInsert: true });
  const store = createPostgresEvidenceStore(pool);
  await assert.rejects(
    () => openSigningOnDurableEvidence({ reconciliation: reconciliation(), store }),
    (e) => e.code === "STARTUP_EVIDENCE_WRITE_FAILED",
  );
  assert.ok(pool.log.includes("ROLLBACK"));
  assert.equal(pool.rows.length, 0);
});

test("a restart on the same verdict resumes from the stored record", async () => {
  const pool = fakePool();
  const store = createPostgresEvidenceStore(pool);
  const first = await openSigningOnDurableEvidence({ reconciliation: reconciliation(), store, now: 1_000 });
  const again = await openSigningOnDurableEvidence({ reconciliation: reconciliation(), store: createPostgresEvidenceStore(pool), now: 9_000 });
  assert.equal(again.resumed, true);
  assert.equal(again.evidenceDigest, first.evidenceDigest);
  assert.equal(pool.rows.length, 1);
  assert.equal(startupEvidenceDigest(first.evidence), first.evidenceDigest);
});

test("a pool without connect is refused", () => {
  assert.throws(() => createPostgresEvidenceStore({ query: async () => ({ rows: [] }) }),
    (e) => e.code === "EVIDENCE_STORE_POOL_INVALID");
});

test("a real PostgreSQL database enforces the same contract",
  { skip: !process.env.WITNESS_POSTGRES_URL && "WITNESS_POSTGRES_URL is not configured (disposable database with migration 007)" },
  async () => {
    const { Pool } = await import("pg");
    const { readFile } = await import("node:fs/promises");
    const pool = new Pool({ connectionString: process.env.WITNESS_POSTGRES_URL, max: 4 });
    try {
      // Apply migration 007 once per disposable database; the migration itself is not idempotent.
      const applied = await pool.query("SELECT to_regclass('witness_startup_evidence') AS t");
      if (applied.rows[0].t === null) {
        const migration = await readFile(
          new URL("../migrations/postgresql/007_witness_startup_evidence.sql", import.meta.url), "utf8",
        );
        await pool.query(migration);
      }
      // A fresh signer instance id keeps this run isolated from earlier runs on the same database.
      const id = "pg-" + Date.now();
      const r = reconciliation({ signerInstanceId: id });
      const record = {
        version: 1,
        chainId: r.chainId,
        validator: r.validator,
        signerInstanceId: r.signerInstanceId,
        reconciliationDigest: r.reconciliationDigest,
        signerGeneration: r.signerGeneration,
        signerRecordCount: r.signerRecordCount,
        signerDigest: r.signerDigest,
        witnessHeight: r.witnessHeight,
        openedAt: 1_000,
      };
      const store = createPostgresEvidenceStore(pool);

      // Two writers that both expect "no record": exactly one commits, the other is rejected.
      const writes = await Promise.allSettled([
        store.appendIfPrior(null, record),
        store.appendIfPrior(null, { ...record, openedAt: 1_001 }),
      ]);
      assert.equal(writes.filter((w) => w.status === "fulfilled").length, 1);
      const rejected = writes.find((w) => w.status === "rejected");
      assert.equal(rejected.reason.code, "PRIOR_MISMATCH");
      const count = await pool.query("SELECT count(*)::int AS n FROM witness_startup_evidence WHERE signer_instance_id = $1", [id]);
      assert.equal(count.rows[0].n, 1);

      // Gate-level openers may both succeed (the second one resumes on the same verdict) or
      // one may lose the race. Either way, the database holds one record and nothing else.
      const id2 = id + "-gate";
      const gateResults = await Promise.allSettled([
        openSigningOnDurableEvidence({ reconciliation: reconciliation({ signerInstanceId: id2 }), store }),
        openSigningOnDurableEvidence({ reconciliation: reconciliation({ signerInstanceId: id2 }), store }),
      ]);
      for (const result of gateResults) {
        if (result.status === "rejected") assert.equal(result.reason.code, "STARTUP_EVIDENCE_CONCURRENT_WRITE");
      }
      const digests = new Set(gateResults.filter((g) => g.status === "fulfilled").map((g) => g.value.evidenceDigest));
      assert.equal(digests.size, 1);
      const count2 = await pool.query("SELECT count(*)::int AS n FROM witness_startup_evidence WHERE signer_instance_id = $1", [id2]);
      assert.equal(count2.rows[0].n, 1);
    } finally {
      await pool.end();
    }
  },
);
