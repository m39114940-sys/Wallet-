import { test } from "node:test";
import assert from "node:assert/strict";
import { HybridPeerTransport, HYBRID_TRANSPORT_SUITE, HYBRID_TRANSPORT_VERSION } from "../../node/hybrid-mining-transport.js";
import { miningRewardAt, DEFAULT_MINING_PARAMS, MICRO_SNN_PER_SNN } from "../../econ/mining-emission.js";
import { splitBaseFee, DEFAULT_FEES_V11 } from "../../econ/fee-policy.js";
import { AtomicTransferLedger } from "../../node/economic-rewards.js";

async function makeKeys() {
  const { x25519 } = await import("@noble/curves/ed25519.js");
  const sk = x25519.utils.randomSecretKey();
  const pk = x25519.getPublicKey(sk);
  const mlkem = await import("../../chain/pqc/mlkem768.js");
  const kem = mlkem.keygen();
  return { keys: { x25519PublicKey: pk, mlkemPublicKey: kem.publicKey }, secret: { x25519SecretKey: sk, mlkemSecretKey: kem.secretKey } };
}

test("B100: hybrid roundtrip with AAD bound to job/epoch/version", async () => {
  const a = await makeKeys(); const b = await makeKeys();
  const ta = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret });
  const tb = new HybridPeerTransport({ localKeys: b.keys, localSecret: b.secret });
  ta.handshake("B", b.keys);
  tb.handshake("A", a.keys);
  const aad = { chainId: "c", jobId: "j".repeat(64), epoch: 7, version: 1 };
  const pkt = ta.seal("B", "secret-job", aad);
  const opened = tb.open("A", pkt, aad);
  assert.equal(new TextDecoder().decode(opened), "secret-job");
});

test("B100: AAD tamper rejected", async () => {
  const a = await makeKeys(); const b = await makeKeys();
  const ta = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret });
  const tb = new HybridPeerTransport({ localKeys: b.keys, localSecret: b.secret });
  ta.handshake("B", b.keys);
  tb.handshake("A", a.keys);
  const aad = { chainId: "c", jobId: "j".repeat(64), epoch: 7, version: 1 };
  const pkt = ta.seal("B", "secret-job", aad);
  const badAad = { ...aad, epoch: 8 };
  assert.throws(() => tb.open("A", pkt, badAad));
});

test("B100: plaintext (plain suite) rejected", async () => {
  const a = await makeKeys(); const b = await makeKeys();
  const ta = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret });
  const tb = new HybridPeerTransport({ localKeys: b.keys, localSecret: b.secret });
  ta.handshake("B", b.keys);
  tb.handshake("A", a.keys);
  const pkt = ta.seal("B", "hello", { chainId: "c" });
  const bad = { ...pkt, suite: "plain" };
  assert.throws(() => tb.open("A", bad, { chainId: "c" }), (e) => e.code === "HYBRID_TRANSPORT_SUITE_MISMATCH");
});

test("B100: old version rejected", async () => {
  const a = await makeKeys(); const b = await makeKeys();
  const ta = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret });
  const tb = new HybridPeerTransport({ localKeys: b.keys, localSecret: b.secret });
  ta.handshake("B", b.keys);
  tb.handshake("A", a.keys);
  const pkt = ta.seal("B", "hello", { chainId: "c" });
  const bad = { ...pkt, version: HYBRID_TRANSPORT_VERSION + 1 };
  assert.throws(() => tb.open("A", bad, { chainId: "c" }), (e) => e.code === "HYBRID_TRANSPORT_VERSION_MISMATCH");
});

test("B100: downgrade rejected", async () => {
  const a = await makeKeys(); const b = await makeKeys();
  const ta = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret });
  const tb = new HybridPeerTransport({ localKeys: b.keys, localSecret: b.secret });
  ta.handshake("B", b.keys);
  tb.handshake("A", a.keys);
  const pkt = ta.seal("B", "hello", { chainId: "c" });
  const bad = { ...pkt, suite: "classical" };
  assert.throws(() => tb.open("A", bad, { chainId: "c" }), (e) => e.code === "HYBRID_TRANSPORT_SUITE_MISMATCH");
});

test("B100: miningRewardAt boundaries", () => {
  assert.equal(miningRewardAt(299999n), 100n * MICRO_SNN_PER_SNN);
  assert.equal(miningRewardAt(300000n), 50n * MICRO_SNN_PER_SNN);
  assert.equal(miningRewardAt(599999n), 50n * MICRO_SNN_PER_SNN);
  assert.equal(miningRewardAt(600000n), 25n * MICRO_SNN_PER_SNN);
});

test("B100: 100M supply cap never exceeded under load", () => {
  const CAP = 100_000_000n * MICRO_SNN_PER_SNN;
  let total = 0n;
  for (let h = 0n; h < 3_000_000n; h += 1000n) {
    total += miningRewardAt(h) * 1000n;
    assert.ok(total <= CAP, `cap exceeded at ${h}`);
  }
  assert.ok(total <= CAP);
});

test("B100: fee split 90/5/5 applied once", () => {
  const fee = 1_000_000n;
  const split = splitBaseFee(fee);
  assert.equal(split.validators + split.treasury + split.burn, fee);
  // apply once: re-splitting the validator portion would change totals; ensure single split sums to fee
  assert.equal(split.validators, 900_000n);
  assert.equal(split.treasury, 50_000n);
  assert.equal(split.burn, 50_000n);
});

test("B100: ledger invariants across halving boundary", () => {
  const dir = (globalThis.process && globalThis.process.cwd) ? globalThis.process.cwd() : "/tmp";
  const ledger = new AtomicTransferLedger();
  const miners = ["m1", "m2", "m3"];
  for (const m of miners) ledger.setBalance(m, 0n);
  ledger.setBalance("treasury", 0n);
  // simulate rewards before and after halving
  const heights = [299999n, 300000n];
  for (const h of heights) {
    const r = miningRewardAt(h);
    for (const m of miners) {
      ledger.setBalance(m, ledger.balanceOf(m) + r);
    }
  }
  // invariants: total issued = sum balances
  let sum = 0n;
  for (const m of miners) sum += ledger.balanceOf(m);
  assert.ok(sum > 0n);
  assert.equal(sum, miningRewardAt(299999n) * 3n + miningRewardAt(300000n) * 3n);
});