import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createCryptoAbstraction } from "../../chain/pqc/crypto-abstraction.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const hex = (value) => Uint8Array.from(Buffer.from(value, "hex"));
const c = createCryptoAbstraction();

test("B74 KAT: ML-DSA-65 keyGen matches NIST ACVP known answers", () => {
  const fx = JSON.parse(readFileSync(join(ROOT, "evidence", "b74-mldsa65-kat.json"), "utf8"));
  assert.ok(fx.source && fx.source.url && fx.source.commit, "source metadata required");
  for (const v of fx.keyGen) {
    const seed = hex(v.seed);
    const kp = c.keyGen("ml-dsa-65", seed);
    assert.equal(Buffer.from(kp.publicKey).toString("hex"), v.pk.toLowerCase(), "pk tc " + v.tcId);
    assert.equal(Buffer.from(kp.privateKey).toString("hex"), v.sk.toLowerCase(), "sk tc " + v.tcId);
  }
});

test("B74 KAT: ML-DSA-65 sigGen matches NIST ACVP known answers", () => {
  const fx = JSON.parse(readFileSync(join(ROOT, "evidence", "b74-mldsa65-kat.json"), "utf8"));
  for (const v of fx.sigGen) {
    const sk = hex(v.sk);
    const msg = hex(v.message);
    const ctx = hex(v.context ?? "");
    const rnd = v.deterministic ? new Uint8Array(32) : hex(v.rnd);
    const sig = c.sign("ml-dsa-65", sk, msg, { context: ctx, randomness: rnd });
    assert.equal(sig.length, 3309);
    assert.equal(Buffer.from(sig).toString("hex"), v.signature.toLowerCase(), "sig tc " + v.tcId);
  }
});

test("B74 KAT: ML-DSA-65 sigVer matches NIST ACVP known answers", () => {
  const fx = JSON.parse(readFileSync(join(ROOT, "evidence", "b74-mldsa65-kat.json"), "utf8"));
  for (const v of fx.sigVer) {
    const pk = hex(v.pk);
    const msg = hex(v.message);
    const ctx = hex(v.context ?? "");
    const sig = hex(v.signature);
    const got = c.verify("ml-dsa-65", pk, msg, sig, { context: ctx });
    assert.equal(got, v.expected, "tc " + v.tcId);
  }
});

test("B74 KAT: ML-KEM-768 keyGen matches NIST ACVP known answers", () => {
  const fx = JSON.parse(readFileSync(join(ROOT, "evidence", "b74-mlkem768-kat.json"), "utf8"));
  assert.ok(fx.source && fx.source.url && fx.source.commit, "source metadata required");
  for (const v of fx.keyGen) {
    const seed = new Uint8Array(64);
    seed.set(hex(v.d), 0);
    seed.set(hex(v.z), 32);
    const kp = c.keyGen("ml-kem-768", seed);
    assert.equal(Buffer.from(kp.publicKey).toString("hex"), v.ek.toLowerCase(), "pk tc " + v.tcId);
    assert.equal(Buffer.from(kp.privateKey).toString("hex"), v.dk.toLowerCase(), "sk tc " + v.tcId);
  }
});

test("B74 KAT: ML-KEM-768 encaps/decaps matches NIST ACVP known answers", () => {
  const fx = JSON.parse(readFileSync(join(ROOT, "evidence", "b74-mlkem768-kat.json"), "utf8"));
  for (const v of fx.encapDecap) {
    const pk = hex(v.ek);
    const msg = hex(v.m);
    const { cipherText, sharedSecret } = c.kemEncaps("ml-kem-768", pk, msg);
    assert.equal(Buffer.from(cipherText).toString("hex"), v.c.toLowerCase(), "ct tc " + v.tcId);
    assert.equal(Buffer.from(sharedSecret).toString("hex"), v.k.toLowerCase(), "ss tc " + v.tcId);
    const sk = hex(v.dk);
    const dec = c.kemDecaps("ml-kem-768", hex(v.c), sk);
    assert.equal(Buffer.from(dec).toString("hex"), v.k.toLowerCase(), "dec tc " + v.tcId);
  }
});
