import { test } from "node:test";
import assert from "node:assert/strict";
import { generateMinerKey, loadMinerIdentity, signBytes, verifyBytes, exportIdentity, MinerIdentity } from "../mining/identity.js";

test("generateMinerKey produces identity", async () => {
  const id = await generateMinerKey();
  assert.ok(id.minerId);
  assert.ok(id.publicKey instanceof Uint8Array);
  assert.equal(id.publicKey.length, 32);
  assert.ok(id.address.startsWith("snnminer1"));
});

test("sign and verify roundtrip", async () => {
  const id = await generateMinerKey();
  const msg = new Uint8Array([1,2,3]);
  const sig = await signBytes(id, msg);
  assert.equal(typeof sig, "string");
  assert.equal(sig.length, 128);
  const ok = await verifyBytes(id.publicKey, msg, sig);
  assert.equal(ok, true);
  const bad = await verifyBytes(id.publicKey, new Uint8Array([9]), sig);
  assert.equal(bad, false);
});

test("loadMinerIdentity roundtrip", async () => {
  const id = await generateMinerKey();
  const exp = exportIdentity(id);
  const loaded = await loadMinerIdentity({ privateKeyDerHex: exp.privateKeyDerHex, publicKeyHex: exp.publicKeyHex });
  assert.equal(loaded.minerId, id.minerId);
  const msg = "hello";
  const sig = await signBytes(loaded, msg);
  assert.equal(await verifyBytes(loaded.publicKey, msg, sig), true);
});

test("MinerIdentity class", async () => {
  const id = await MinerIdentity.generate();
  assert.ok(id.minerId);
  const sig = await id.sign("abc");
  assert.equal(await verifyBytes(id.publicKey, "abc", sig), true);
});
