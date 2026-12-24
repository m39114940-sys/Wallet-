// P0-B: the witness high-water journal refuses to sign below a slot it already used,
// and keeps that mark after a restart.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WitnessHighWaterStore } from "../node/witness-highwater-store.js";
import { ChainNode } from "../node/node.js";
import { createGenesisConfig } from "../chain/core.js";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";

test("a recorded slot cannot be signed again, and the mark survives a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-p0b-witness-"));
  try {
    const path = join(dir, "witness-highwater.log");
    const store = new WitnessHighWaterStore(path, { chainId: "snn-p0b-witness" });
    store.load();
    assert.equal(store.highest(), null);
    store.record({ height: 7, round: 1, kind: "vote" });
    // The same slot repeats in one round (proposal, then votes); it never moves the mark.
    assert.equal(store.record({ height: 7, round: 1, kind: "proposal" }), null);
    assert.throws(() => store.record({ height: 6, round: 3, kind: "vote" }), (err) => err.code === "WITNESS_ROLLBACK");
    store.record({ height: 7, round: 2, kind: "proposal" });

    const reopened = new WitnessHighWaterStore(path, { chainId: "snn-p0b-witness" });
    reopened.load();
    assert.deepEqual(reopened.highest(), { height: 7, round: 2, kind: "proposal" });
    assert.throws(() => reopened.record({ height: 7, round: 1, kind: "vote" }), (err) => err.code === "WITNESS_ROLLBACK");
    reopened.record({ height: 8, round: 0, kind: "vote" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a torn last line in the journal is ignored, never trusted", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-p0b-witness-torn-"));
  try {
    const path = join(dir, "witness-highwater.log");
    const store = new WitnessHighWaterStore(path, { chainId: "snn-p0b-witness-torn" });
    store.load();
    store.record({ height: 3, round: 0, kind: "vote" });
    appendFileSync(path, "{\"v\":1,\"chainId\":\"x\",\"hei", "utf8");
    const reopened = new WitnessHighWaterStore(path, { chainId: "snn-p0b-witness-torn" });
    reopened.load();
    assert.deepEqual(reopened.highest(), { height: 3, round: 0, kind: "vote" });
    reopened.record({ height: 4, round: 0, kind: "vote" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a validator node fences its own signing slots across a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-p0b-witness-node-"));
  try {
    const validator = await generateValidatorKey();
    const genesis = createGenesisConfig({
      chainId: "snn-p0b-witness-node",
      timestamp: Date.now(),
      allocations: [],
      validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }],
      maxShareBps: 10_000,
    });
    const first = new ChainNode({ dataDir: dir, genesis, validator });
    await first.init();
    first.assertWitnessEpoch({ kind: "vote", height: 5, round: 0 });
    await first.close();

    const second = new ChainNode({ dataDir: dir, genesis, validator });
    await second.init();
    // Replaying the recorded slot is allowed, so a crash mid-round can resume.
    second.assertWitnessEpoch({ kind: "vote", height: 5, round: 0 });
    assert.throws(
      () => second.assertWitnessEpoch({ kind: "proposal", height: 4, round: 9 }),
      (err) => err.code === "WITNESS_ROLLBACK",
    );
    second.assertWitnessEpoch({ kind: "vote", height: 6, round: 0 });
    await second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
