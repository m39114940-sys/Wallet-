// The durable-evidence gate decides whether a reconciled signer may start signing.
// Every case here injects the failure at the boundary the gate is meant to police.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openSigningOnDurableEvidence, startupEvidenceDigest } from "../node/signer-startup-evidence-gate.js";

const hex = (c) => c.repeat(64);
const scopeOf = (record) => record.chainId + "|" + record.validator + "|" + record.signerInstanceId;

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

function memoryStore({ failWrite = false, corruptWrite = false } = {}) {
  const rows = new Map();
  return {
    writes: 0,
    rows,
    async appendIfPrior(expectedPriorDigest, record) {
      if (failWrite) throw new Error("durable store unavailable");
      const current = rows.get(scopeOf(record));
      const currentDigest = current ? startupEvidenceDigest(current) : null;
      if (currentDigest !== expectedPriorDigest) {
        const error = new Error("latest record changed");
        error.code = "PRIOR_MISMATCH";
        throw error;
      }
      this.writes += 1;
      const copy = JSON.parse(JSON.stringify(record));
      if (corruptWrite) copy.witnessHeight = copy.witnessHeight - 1;
      rows.set(scopeOf(copy), copy);
    },
    async latest(scope) {
      return rows.has(scope) ? JSON.parse(JSON.stringify(rows.get(scope))) : null;
    },
  };
}

test("signing opens only after the verdict is stored and read back", async () => {
  const store = memoryStore();
  const opened = await openSigningOnDurableEvidence({ reconciliation: reconciliation(), store, now: 1_000 });
  assert.equal(opened.signingOpen, true);
  assert.equal(opened.resumed, false);
  assert.equal(store.writes, 1);
  assert.match(opened.evidenceDigest, /^[0-9a-f]{64}$/);
  const stored = store.rows.get(scopeOf(opened.evidence));
  assert.equal(startupEvidenceDigest(stored), opened.evidenceDigest);
  assert.equal(stored.witnessHeight, 42);
});

test("a reconciliation that did not authorise signing keeps signing closed", async () => {
  const store = memoryStore();
  await assert.rejects(
    () => openSigningOnDurableEvidence({ reconciliation: reconciliation({ status: "conflict", signingAllowed: false }), store }),
    (error) => error.code === "STARTUP_EVIDENCE_RECONCILIATION_REFUSED",
  );
  assert.equal(store.writes, 0);
});

test("an incomplete reconciliation is refused", async () => {
  const store = memoryStore();
  await assert.rejects(
    () => openSigningOnDurableEvidence({ reconciliation: reconciliation({ witnessHeight: undefined }), store }),
    (error) => error.code === "STARTUP_EVIDENCE_RECONCILIATION_INVALID",
  );
  await assert.rejects(
    () => openSigningOnDurableEvidence({ reconciliation: reconciliation({ signerRecordCount: 6 }), store }),
    (error) => error.code === "STARTUP_EVIDENCE_RECONCILIATION_INVALID",
  );
  assert.equal(store.writes, 0);
});

test("a failing durable write keeps signing closed", async () => {
  const store = memoryStore({ failWrite: true });
  await assert.rejects(
    () => openSigningOnDurableEvidence({ reconciliation: reconciliation(), store }),
    (error) => error.code === "STARTUP_EVIDENCE_WRITE_FAILED",
  );
  assert.equal(store.writes, 0);
});

test("a store that does not return what it acknowledged keeps signing closed", async () => {
  const store = memoryStore({ corruptWrite: true });
  await assert.rejects(
    () => openSigningOnDurableEvidence({ reconciliation: reconciliation(), store }),
    (error) => error.code === "STARTUP_EVIDENCE_NOT_DURABLE",
  );
});

test("a store that already holds a newer generation refuses the rollback", async () => {
  const store = memoryStore();
  await openSigningOnDurableEvidence({
    reconciliation: reconciliation({ signerGeneration: 9, signerRecordCount: 9, reconciliationDigest: hex("e") }),
    store,
    now: 2_000,
  });
  await assert.rejects(
    () => openSigningOnDurableEvidence({ reconciliation: reconciliation(), store, now: 3_000 }),
    (error) => error.code === "STARTUP_EVIDENCE_ROLLBACK",
  );
});

test("the same generation with a different verdict is a conflict", async () => {
  const store = memoryStore();
  await openSigningOnDurableEvidence({ reconciliation: reconciliation(), store, now: 2_000 });
  await assert.rejects(
    () => openSigningOnDurableEvidence({ reconciliation: reconciliation({ reconciliationDigest: hex("d") }), store, now: 3_000 }),
    (error) => error.code === "STARTUP_EVIDENCE_CONFLICT",
  );
  assert.equal(store.writes, 1);
});

test("restarting on the same verdict resumes without a second write", async () => {
  const store = memoryStore();
  const first = await openSigningOnDurableEvidence({ reconciliation: reconciliation(), store, now: 1_000 });
  const second = await openSigningOnDurableEvidence({ reconciliation: reconciliation(), store, now: 5_000 });
  assert.equal(second.resumed, true);
  assert.equal(store.writes, 1);
  assert.equal(second.evidenceDigest, first.evidenceDigest);
});

test("the evidence digest binds the opening time and the verdict", async () => {
  const store = memoryStore();
  const opened = await openSigningOnDurableEvidence({ reconciliation: reconciliation(), store, now: 1_000 });
  const later = { ...opened.evidence, openedAt: 2_000 };
  const other = { ...opened.evidence, reconciliationDigest: hex("f") };
  assert.notEqual(startupEvidenceDigest(later), opened.evidenceDigest);
  assert.notEqual(startupEvidenceDigest(other), opened.evidenceDigest);
});

test("a store missing the durable contract is refused", async () => {
  await assert.rejects(
    () => openSigningOnDurableEvidence({ reconciliation: reconciliation(), store: { append: async () => {} } }),
    (error) => error.code === "STARTUP_EVIDENCE_STORE_INVALID",
  );
});

test("the same generation with a different signer digest is a conflict, not a resume", async () => {
  const store = memoryStore();
  await openSigningOnDurableEvidence({ reconciliation: reconciliation(), store, now: 1_000 });
  await assert.rejects(
    () => openSigningOnDurableEvidence({ reconciliation: reconciliation({ signerDigest: hex("9") }), store, now: 2_000 }),
    (error) => error.code === "STARTUP_EVIDENCE_CONFLICT",
  );
  assert.equal(store.writes, 1);
});

test("the same generation with a different witness height is a conflict, not a resume", async () => {
  const store = memoryStore();
  await openSigningOnDurableEvidence({ reconciliation: reconciliation(), store, now: 1_000 });
  await assert.rejects(
    () => openSigningOnDurableEvidence({ reconciliation: reconciliation({ witnessHeight: 43 }), store, now: 2_000 }),
    (error) => error.code === "STARTUP_EVIDENCE_CONFLICT",
  );
});

test("a higher generation with a lower witness height is refused as a witness rollback", async () => {
  const store = memoryStore();
  await openSigningOnDurableEvidence({ reconciliation: reconciliation(), store, now: 1_000 });
  await assert.rejects(
    () => openSigningOnDurableEvidence({
      reconciliation: reconciliation({ signerGeneration: 8, signerRecordCount: 8, witnessHeight: 41 }),
      store,
      now: 2_000,
    }),
    (error) => error.code === "STARTUP_EVIDENCE_ROLLBACK",
  );
  assert.equal(store.writes, 1);
});

test("two openers that both saw no record cannot both write: the loser fails closed", async () => {
  const store = memoryStore();
  const results = await Promise.allSettled([
    openSigningOnDurableEvidence({ reconciliation: reconciliation(), store, now: 1_000 }),
    openSigningOnDurableEvidence({ reconciliation: reconciliation(), store, now: 1_000 }),
  ]);
  const fulfilled = results.filter((r) => r.status === "fulfilled");
  const rejected = results.filter((r) => r.status === "rejected");
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.code, "STARTUP_EVIDENCE_CONCURRENT_WRITE");
  assert.equal(store.writes, 1);
});

test("a store without compare-and-append is refused even if it offers plain append", async () => {
  const store = { append: async () => {}, latest: async () => null };
  await assert.rejects(
    () => openSigningOnDurableEvidence({ reconciliation: reconciliation(), store }),
    (error) => error.code === "STARTUP_EVIDENCE_STORE_INVALID",
  );
});
