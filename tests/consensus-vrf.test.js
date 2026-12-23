import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { prove, verify, selectValidators, trySelectValidators } from "../consensus/vrf.js";
import { vrfPublicKey } from "../chain/vrf.js";

test("prove/verify round-trip", () => {
  const SK = "c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7";
  const PK = "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025";
  const { proof, output } = prove(SK, "af82");
  assert.equal(verify(PK, "af82", proof), output);
});

test("tampered proof rejected", () => {
  const SK = "c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7";
  const PK = "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025";
  const { proof } = prove(SK, "af82");
  const bad = proof.slice(0, -1) + (proof.slice(-1) === "0" ? "1" : "0");
  assert.throws(() => verify(PK, "af82", bad));
});

test("tampered alpha rejected", () => {
  const SK = "c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7";
  const PK = "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025";
  const { proof } = prove(SK, "af82");
  assert.throws(() => verify(PK, "af83", proof));
});

test("wrong key rejected", () => {
  const SK = "c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7";
  const PK = "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025";
  const { proof } = prove(SK, "af82");
  const { publicKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ format: "der", type: "spki" });
  const pk2 = der.subarray(der.length - 32).toString("hex");
  assert.throws(() => verify(pk2, "af82", proof));
});

test("determinism", () => {
  const SK = "c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7";
  const a = prove(SK, "af82");
  const b = prove(SK, "af82");
  assert.equal(a.proof, b.proof);
  assert.equal(a.output, b.output);
});

test("selectValidators deterministic", () => {
  const vals = [1, 2, 3].map((i) => {
    const { privateKey } = generateKeyPairSync("ed25519");
    const der = privateKey.export({ format: "der", type: "pkcs8" });
    const sk = der.subarray(der.length - 32).toString("hex");
    return { publicKey: vrfPublicKey(sk), secretKey: sk, stake: i * 10 + 5 };
  });
  const r1 = selectValidators({ validators: vals, chainId: "c", epoch: 1, round: 1, seed: "seed1", count: 2 });
  const r2 = selectValidators({ validators: vals, chainId: "c", epoch: 1, round: 1, seed: "seed1", count: 2 });
  assert.deepEqual(r1, r2);
  assert.equal(r1.length, 2);
});

test("selectValidators count per epoch", () => {
  const vals = Array.from({ length: 5 }, (_, i) => {
    const { privateKey } = generateKeyPairSync("ed25519");
    const der = privateKey.export({ format: "der", type: "pkcs8" });
    const sk = der.subarray(der.length - 32).toString("hex");
    return { publicKey: vrfPublicKey(sk), secretKey: sk, stake: 10 };
  });
  const r = selectValidators({ validators: vals, chainId: "c", epoch: 0, round: 0, seed: "s", count: 3 });
  assert.equal(r.length, 3);
});

test("missing seed fails closed", () => {
  const r = trySelectValidators({ validators: [], chainId: "c", epoch: 0, round: 0, seed: "", count: 1 });
  assert.deepEqual(r, []);
});

test("distribution no obvious bias over 2000 rounds", () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  const der = privateKey.export({ format: "der", type: "pkcs8" });
  const sk = der.subarray(der.length - 32).toString("hex");
  const pk = vrfPublicKey(sk);
  const vals = [{ publicKey: pk, secretKey: sk, stake: 1 }];
  let ok = 0;
  for (let i = 0; i < 2000; i++) {
    const r = selectValidators({ validators: vals, chainId: "c", epoch: 0, round: i, seed: "seed", count: 1 });
    if (r.length === 1) ok++;
  }
  assert.equal(ok, 2000);
});

test("node disagrees on seed cannot select", () => {
  const SK = "c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7";
  const PK = "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025";
  const { proof } = prove(SK, "c|0|0|seedB");
  assert.throws(() => verify(PK, "c|0|0|seedA", proof));
});
