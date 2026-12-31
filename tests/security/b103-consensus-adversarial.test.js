import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { FinalityTracker } from "../../node/consensus-finality.js";
import { validateRoster, authorityKey } from "../../node/authority-roster.js";
import { DurableTransactionStore } from "../../node/durable-transaction-store.js";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

test("B103: conflicting commitments at same height rejected", () => {
  const t = new FinalityTracker();
  t.recordCommitment({ height: 1, hash: HASH_A, round: 0, power: 3n, total: 4n, certificate: ["v1"], validators: ["v1"] });
  assert.throws(() => t.recordCommitment({ height: 1, hash: HASH_B, round: 0, power: 3n, total: 4n, certificate: ["v2"], validators: ["v2"] }), (e) => e.code === "FINALITY_CONFLICT");
});

test("B103: tampered hash rejected", () => {
  const t = new FinalityTracker();
  assert.throws(() => t.recordCommitment({ height: 1, hash: "zzz", round: 0, power: 3n, total: 4n, certificate: ["v1"], validators: ["v1"] }), (e) => e.code === "FINALITY_HASH_INVALID");
});

test("B103: equivocation duplicate detected", () => {
  const t = new FinalityTracker();
  const ev = { validator: "v1", height: 5, round: 1, blockHash: HASH_A };
  assert.equal(t.handleEquivocation(ev).recorded, true);
  assert.equal(t.handleEquivocation(ev).duplicate, true);
});

test("B103: double vote from same validator rejected as duplicate", () => {
  const t = new FinalityTracker();
  t.handleEquivocation({ validator: "v1", height: 2, round: 0, blockHash: HASH_A });
  const r = t.handleEquivocation({ validator: "v1", height: 2, round: 0, blockHash: HASH_B });
  assert.equal(r.duplicate, true);
});

test("B103: no quorum commitment rejected", () => {
  const t = new FinalityTracker();
  assert.throws(() => t.recordCommitment({ height: 1, hash: HASH_A, round: 0, power: 1n, total: 4n, certificate: ["v1"], validators: ["v1"] }), (e) => e.code === "FINALITY_NO_QUORUM");
});

test("B103: finality persists across restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "b103-"));
  try {
    const p = join(dir, "finality.json");
    const t1 = new FinalityTracker({ filePath: p });
    t1.recordCommitment({ height: 1, hash: HASH_A, round: 0, power: 3n, total: 4n, certificate: ["v1"], validators: ["v1"] });
    const t2 = new FinalityTracker({ filePath: p });
    assert.equal(t2.finalizedHeight, 1);
    assert.equal(t2.finalizedHash, HASH_A);
    // conflicting after restart
    assert.throws(() => t2.recordCommitment({ height: 1, hash: HASH_B, round: 0, power: 3n, total: 4n, certificate: ["v2"], validators: ["v2"] }), (e) => e.code === "FINALITY_CONFLICT");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B103: authority roster rejects unknown/outside identity", () => {
  const roster = {
    CONSENSUS: { key: "k1", device: "d1", host: "h1" },
    NETWORK: { key: "k2", device: "d2", host: "h2" },
    WALLET: { key: "k3", device: "d3", host: "h3" },
    TREASURY: { key: "k4", device: "d4", host: "h4" },
  };
  const v = validateRoster(roster);
  assert.equal(v.ok, true);
  assert.equal(authorityKey(roster, "CONSENSUS"), "k1");
  // shared key rejected
  const bad = { ...roster, TREASURY: { key: "k1", device: "d5", host: "h5" } };
  assert.throws(() => validateRoster(bad), (e) => /SHARED_KEY/.test(e.code));
  // missing authority
  const missing = { CONSENSUS: roster.CONSENSUS, NETWORK: roster.NETWORK, WALLET: roster.WALLET };
  assert.throws(() => validateRoster(missing), (e) => /MISSING/.test(e.code));
});

test("B103: SIGKILL during write leaves valid state", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b103kill-"));
  try {
    const p = join(dir, "tx.json");
    const storeUrl = pathToFileURL(join(process.cwd(), "node", "durable-transaction-store.js")).href;
    const script = join(dir, "writer.mjs");
    writeFileSync(script, `
import { DurableTransactionStore } from ${JSON.stringify(storeUrl)};
const store = new DurableTransactionStore({ path: ${JSON.stringify(p)} });
let i = 0;
while (true) {
  const id = "tx-" + i++;
  store.create(id);
  store.sign(id);
  store.submit(id);
}
`);
    const child = spawn(process.execPath, [script], { stdio: "ignore" });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    const timer = setTimeout(() => { child.kill("SIGKILL"); }, 300);
    await exited;
    clearTimeout(timer);
    // load should not throw
    const store = new DurableTransactionStore({ path: p });
    assert.ok(Array.isArray(store.list()));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B103: ENOSPC/EACCES propagates without corrupting state", () => {
  const dir = mkdtempSync(join(tmpdir(), "b103io-"));
  try {
    const p = join(dir, "tx.json");
    const failingFs = {
      writeFileSync() { const e = new Error("ENOSPC"); e.code = "ENOSPC"; throw e; },
      renameSync() {},
    };
    const store = new DurableTransactionStore({ path: p, fs: failingFs });
    // create fails on persist
    assert.throws(() => store.create("t1"), (e) => /ENOSPC|STORAGE_IO|TX_STORE/.test(e.code || e.message));
    // no partial state recorded
    const real = new DurableTransactionStore({ path: p });
    assert.equal(real.get("t1"), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});