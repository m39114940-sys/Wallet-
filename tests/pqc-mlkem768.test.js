import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ML_KEM_768, keygen, encaps, decaps, getPublicKey } from "../chain/pqc/mlkem768.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = JSON.parse(readFileSync(join(ROOT, "tests/fixtures/pqc/mlkem768-acvp.json"), "utf8"));
const hex = (value) => Uint8Array.from(Buffer.from(value, "hex"));

test("ML-KEM-768 reproduces pinned ACVP key generation vectors", () => {
  for (const vector of FIXTURE.keyGen) {
    const seed = new Uint8Array(64);
    seed.set(hex(vector.d), 0);
    seed.set(hex(vector.z), 32);
    const pair = keygen(seed);
    assert.equal(pair.publicKey.length, ML_KEM_768.publicKeyBytes);
    assert.equal(pair.secretKey.length, ML_KEM_768.secretKeyBytes);
    assert.equal(Buffer.from(pair.publicKey).toString("hex"), vector.ek.toLowerCase());
    assert.equal(Buffer.from(pair.secretKey).toString("hex"), vector.dk.toLowerCase());
  }
});

test("ML-KEM-768 reproduces pinned ACVP encapsulation/decapsulation vectors", () => {
  for (const vector of FIXTURE.encapDecap) {
    const pk = hex(vector.ek);
    const msg = hex(vector.m);
    const { cipherText, sharedSecret } = encaps(pk, msg);
    assert.equal(cipherText.length, ML_KEM_768.cipherTextBytes);
    assert.equal(sharedSecret.length, ML_KEM_768.sharedSecretBytes);
    assert.equal(Buffer.from(cipherText).toString("hex"), vector.c.toLowerCase());
    assert.equal(Buffer.from(sharedSecret).toString("hex"), vector.k.toLowerCase());
    const sk = hex(vector.dk);
    const opened = decaps(hex(vector.c), sk);
    assert.equal(Buffer.from(opened).toString("hex"), vector.k.toLowerCase());
  }
});

test("ML-KEM-768 rejects wrong lengths", () => {
  assert.throws(() => keygen(new Uint8Array(63)), { code: "MLKEM_INVALID_SEED_LENGTH" });
  const pair = keygen();
  assert.throws(() => encaps(new Uint8Array(10), new Uint8Array(32)), { code: "MLKEM_INVALID_PUBLIC_KEY_LENGTH" });
  assert.throws(() => encaps(pair.publicKey, new Uint8Array(31)), { code: "MLKEM_INVALID_MESSAGE_LENGTH" });
  assert.throws(() => decaps(new Uint8Array(10), pair.secretKey), { code: "MLKEM_INVALID_CIPHERTEXT_LENGTH" });
  assert.throws(() => decaps(new Uint8Array(1088), new Uint8Array(10)), { code: "MLKEM_INVALID_SECRET_KEY_LENGTH" });
});

test("ML-KEM-768 round-trips with implicit rejection", () => {
  const pair = keygen();
  const { cipherText, sharedSecret } = encaps(pair.publicKey);
  const opened = decaps(cipherText, pair.secretKey);
  assert.deepEqual(opened, sharedSecret);
  // tampered ciphertext yields different shared secret, no throw
  const tampered = Uint8Array.from(cipherText);
  tampered[0] ^= 1;
  const rejected = decaps(tampered, pair.secretKey);
  assert.notEqual(Buffer.from(rejected).toString("hex"), Buffer.from(sharedSecret).toString("hex"));
});

test("ML-KEM-768 getPublicKey matches keygen", () => {
  const pair = keygen();
  const pk = getPublicKey(pair.secretKey);
  assert.deepEqual(pk, pair.publicKey);
});
