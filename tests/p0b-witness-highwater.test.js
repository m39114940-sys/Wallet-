import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WitnessHighWaterStore } from "../node/witness-highwater-store.js";

test("rollback below recorded high-water is rejected with WITNESS_ROLLBACK", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-p0b-hw-"));
  try {
    const store = new WitnessHighWaterStore({ dataDir: dir, fileName: "hw.json" });
    store.initialize({ createIfMissing: true });
    store.record("validator-a", 5);
    assert.throws(() => store.record("validator-a", 3), (err) => err.code === "WITNESS_ROLLBACK");
    assert.equal(store.get("validator-a"), 5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("high-water does not decrease after restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-p0b-hw-"));
  try {
    const first = new WitnessHighWaterStore({ dataDir: dir, fileName: "hw.json" });
    first.initialize({ createIfMissing: true });
    first.record("validator-a", 7);
    const restarted = new WitnessHighWaterStore({ dataDir: dir, fileName: "hw.json" });
    restarted.load();
    assert.equal(restarted.get("validator-a"), 7);
    assert.throws(() => restarted.record("validator-a", 4), (err) => err.code === "WITNESS_ROLLBACK");
    assert.equal(restarted.get("validator-a"), 7);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("check rejects votes below recorded high-water", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-p0b-hw-"));
  try {
    const store = new WitnessHighWaterStore({ dataDir: dir, fileName: "hw.json" });
    store.initialize({ createIfMissing: true });
    store.record("validator-a", 2);
    assert.throws(() => store.check("validator-a", 1), (err) => err.code === "WITNESS_ROLLBACK");
    assert.equal(store.check("validator-a", 2), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
