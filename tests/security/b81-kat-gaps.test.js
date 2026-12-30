import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createCryptoAbstraction } from "../../chain/pqc/crypto-abstraction.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const hex = (value) => Uint8Array.from(Buffer.from(value, "hex"));
const c = createCryptoAbstraction();

test("B81 KAT gaps: ML-DSA-65 round-trip cases", () => {
  const fx = JSON.parse(readFileSync(join(ROOT, "evidence", "b81-mldsa65-kat-gaps.json"), "utf8"));
  assert.ok(fx.source && fx.source.url, "source metadata required");
  const sk = hex(fx.privateKey);
  const pk = hex(fx.publicKey);
  for (const v of fx.roundTrip) {
    const msg = hex(v.message);
    const ctx = hex(v.context);
    const rnd = hex(v.randomness);
    const sig = c.sign("ml-dsa-65", sk, msg, { context: ctx, randomness: rnd });
    assert.equal(Buffer.from(sig).toString("hex"), v.signature.toLowerCase(), "sig tc " + v.tcId);
    assert.equal(sig.length, 3309, "sig length tc " + v.tcId);
    assert.equal(c.verify("ml-dsa-65", pk, msg, sig, { context: ctx }), true, "verify tc " + v.tcId);
    assert.equal(c.verify("ml-dsa-65", pk, msg, hex(v.signature), { context: ctx }), true, "stored sig tc " + v.tcId);
  }
});

test("B81 KAT gaps: ML-DSA-65 tampered signature is rejected", () => {
  const fx = JSON.parse(readFileSync(join(ROOT, "evidence", "b81-mldsa65-kat-gaps.json"), "utf8"));
  const pk = hex(fx.publicKey);
  for (const v of fx.negative) {
    const msg = hex(v.message);
    const ctx = hex(v.context);
    const sig = hex(v.signature);
    assert.equal(c.verify("ml-dsa-65", pk, msg, sig, { context: ctx }), v.expected, "tc " + v.tcId);
  }
});

test("B81 KAT gaps: ML-KEM-768 implicit rejection on corrupted ciphertext", () => {
  const fx = JSON.parse(readFileSync(join(ROOT, "evidence", "b81-mlkem768-kat-gaps.json"), "utf8"));
  const ir = fx.implicitRejection;
  const dec = c.kemDecaps("ml-kem-768", hex(ir.corruptedCiphertext), hex(ir.dk));
  assert.equal(dec.length, 32, "dec length");
  assert.notEqual(Buffer.from(dec).toString("hex"), ir.originalSharedSecret.toLowerCase(), "must differ");
});

test("B81 KAT gaps: ML-KEM-768 input check rejects corrupted secret-key hash", () => {
  const fx = JSON.parse(readFileSync(join(ROOT, "evidence", "b81-mlkem768-kat-gaps.json"), "utf8"));
  const ic = fx.inputCheck;
  assert.throws(() => {
    c.kemDecaps("ml-kem-768", hex(ic.ciphertext), hex(ic.corruptedDk));
  });
});

test("B81 KAT gaps: ML-KEM-768 implicit rejection is deterministic and unique per ciphertext", () => {
  const fx = JSON.parse(readFileSync(join(ROOT, "evidence", "b81-mlkem768-kat-gaps.json"), "utf8"));
  const ir = fx.implicitRejection;
  const dk = hex(ir.dk);
  const ct = hex(ir.corruptedCiphertext);
  const first = Buffer.from(c.kemDecaps("ml-kem-768", ct, dk)).toString("hex");
  const again = Buffer.from(c.kemDecaps("ml-kem-768", ct, dk)).toString("hex");
  assert.equal(again, first, "same corrupted ciphertext must give the same key");
  assert.notEqual(first, ir.originalSharedSecret.toLowerCase(), "must not reveal the valid key");
  const other = Uint8Array.from(ct);
  other[other.length - 1] ^= 0xff;
  const second = Buffer.from(c.kemDecaps("ml-kem-768", other, dk)).toString("hex");
  assert.notEqual(second, first, "a different corruption must give a different key");
  assert.notEqual(second, ir.originalSharedSecret.toLowerCase(), "must not reveal the valid key");
});

test("B81 KAT gaps: ML-KEM-768 input check fails closed with a named reason", () => {
  const fx = JSON.parse(readFileSync(join(ROOT, "evidence", "b81-mlkem768-kat-gaps.json"), "utf8"));
  const ic = fx.inputCheck;
  assert.throws(
    () => c.kemDecaps("ml-kem-768", hex(ic.ciphertext), hex(ic.corruptedDk)),
    /hash check failed/,
    "error must name the failed input check"
  );
});

test("B81 KAT gaps: ML-KEM-768 base vector still decapsulates", () => {
  const fx = JSON.parse(readFileSync(join(ROOT, "evidence", "b81-mlkem768-kat-gaps.json"), "utf8"));
  const ir = fx.implicitRejection;
  const dec = c.kemDecaps("ml-kem-768", hex(ir.originalCiphertext), hex(ir.dk));
  assert.equal(Buffer.from(dec).toString("hex"), ir.originalSharedSecret.toLowerCase());
});