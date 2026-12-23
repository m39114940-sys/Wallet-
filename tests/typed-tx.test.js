import { test } from "node:test";
import assert from "node:assert/strict";
import { createTx } from "@ethereumjs/tx";
import { createTestnetCommon } from "../evm/engine.js";
import { decodeTypedTx, effectiveGasPrice } from "../evm/typed-tx.js";

const common = createTestnetCommon();
const KEY = new Uint8Array(32); KEY[31] = 1;
const TO = "0x1111111111111111111111111111111111111111";

function signedRaw(type) {
  const txData = type === 2
    ? { type: 2, chainId: 20261122n, nonce: 0n, maxFeePerGas: 2000000000n, maxPriorityFeePerGas: 1000000000n, gasLimit: 21000n, to: TO, value: 1000000000000000000n, data: "0x" }
    : { type: 1, chainId: 20261122n, nonce: 0n, gasPrice: 1000000000n, gasLimit: 21000n, to: TO, value: 1000000000000000000n, data: "0x", accessList: [] };
  const tx = createTx(txData, { common });
  const signed = tx.sign(KEY);
  return "0x" + Buffer.from(signed.serialize()).toString("hex");
}

test("2930 roundtrip", () => {
  const raw = signedRaw(1);
  const d = decodeTypedTx(raw, 20261122n);
  assert.equal(d.type, 1);
  assert.ok(d.hash.startsWith("0x"));
  assert.equal(d.entry.type, 1);
});

test("1559 roundtrip", () => {
  const raw = signedRaw(2);
  const d = decodeTypedTx(raw, 20261122n);
  assert.equal(d.type, 2);
  assert.ok(d.hash.startsWith("0x"));
  assert.equal(d.entry.type, 2);
});

test("1559 fee check maxPriority <= maxFee (construction rejects)", () => {
  assert.throws(() => createTx({ type: 2, chainId: 20261122n, nonce: 0n, maxFeePerGas: 1000000000n, maxPriorityFeePerGas: 2000000000n, gasLimit: 21000n, to: TO, value: 1n, data: "0x" }, { common }));
});

test("wrong chainId rejected", () => {
  const raw = signedRaw(2);
  assert.throws(() => decodeTypedTx(raw, 999n));
});

test("effectiveGasPrice 1559", () => {
  const tx = { maxFeePerGas: 2000000000n, maxPriorityFeePerGas: 1000000000n };
  const ep = effectiveGasPrice(2, tx, 500000000n);
  assert.equal(ep, 1500000000n);
});
