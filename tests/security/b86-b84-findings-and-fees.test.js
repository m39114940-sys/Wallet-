import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HybridPeerTransport } from "../../node/hybrid-mining-transport.js";
import { UnifiedFeeModel, FeeOpStore, estimateTotal, validateFeeOp, verifyFeeOps } from "../../node/fee-model-unified.js";
import { MiningWorkerSupervisor } from "../../node/phone-resource-supervisor.js";

async function makeKeys() {
  const { x25519 } = await import("@noble/curves/ed25519.js");
  const sk = x25519.utils.randomSecretKey();
  const pk = x25519.getPublicKey(sk);
  const mlkem = await import("../../chain/pqc/mlkem768.js");
  const kem = mlkem.keygen();
  return { keys: { x25519PublicKey: pk, mlkemPublicKey: kem.publicKey }, secret: { x25519SecretKey: sk, mlkemSecretKey: kem.secretKey } };
}

test("B86 P2: fallback jobId is 64-hex CSPRNG", async () => {
  const k = await makeKeys();
  const t = new HybridPeerTransport({ localKeys: k.keys, localSecret: k.secret });
  const job = t.issueJob("miner", { expiresAt: 999999 });
  assert.match(job.jobId, /^[0-9a-f]{64}$/i);
});

test("B86 P3: maxFee rejects invalid values", () => {
  const m = new UnifiedFeeModel({ sendFee: 1000n, filePath: null });
  for (const bad of [Infinity, NaN, -1, "abc"]) {
    assert.throws(() => m.charge({ maxFee: bad }), (e) => e.code === "FEE_MAX_FEE_INVALID");
  }
  assert.throws(() => m.charge({ maxFee: 500 }), (e) => e.code === "FEE_MAX_FEE_INVALID");
  assert.throws(() => estimateTotal({ maxFee: Infinity }), (e) => e.code === "FEE_MAX_FEE_INVALID");
});

test("B86 P4: FeeOpStore.readAll records corrupt lines", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "b86fee-"));
  const file = path.join(dir, "ops.jsonl");
  fs.writeFileSync(file, JSON.stringify({ total: "5", burn: "1", validatorShare: "3", treasuryShare: "1" }) + "\n" + "not-json\n");
  const store = new FeeOpStore({ filePath: file });
  const ops = store.readAll();
  assert.equal(ops.length, 1);
  assert.equal(store.loadErrors.length, 1);
  assert.equal(ops.loadErrors.length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("B86 P1: production mode without adapter cannot start", () => {
  const s = new MiningWorkerSupervisor({ mode: "production" });
  assert.equal(s.canStart("w").ok, false);
});

test("B86 fee validator: share sum check", () => {
  const good = { total: "10", burn: "1", validatorShare: "8", treasuryShare: "1" };
  assert.equal(validateFeeOp(good), true);
  assert.throws(() => validateFeeOp({ total: "10", burn: "1", validatorShare: "8", treasuryShare: "2" }), (e) => e.code === "FEE_OP_INVALID");
  const r = verifyFeeOps([good, { total: "5", burn: "5", validatorShare: "0", treasuryShare: "1" }]);
  assert.equal(r.ok, false);
  assert.equal(r.errors.length, 1);
});
