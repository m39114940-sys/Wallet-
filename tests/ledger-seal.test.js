import { test } from "node:test";
import assert from "node:assert/strict";
import {
  deriveLedgerKey,
  sealLedgerSnapshot,
  openLedgerEnvelope,
  SEALED_LEDGER_FORMAT,
} from "../js/ledger-seal.js";

const SALT = "00112233445566778899aabbccddeeff";
const ITER = 100_000;
const BINDING = { chainId: "snn-testnet", address: "snn1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" };
const SNAPSHOT = JSON.stringify({ balances: { snn1x: "100000000" }, log: [] });

test("sealed ledger round-trips with the right passphrase", async () => {
  const key = await deriveLedgerKey("correct horse battery", SALT, ITER);
  const envelope = await sealLedgerSnapshot(key, SNAPSHOT, BINDING);
  assert.equal(envelope.format, SEALED_LEDGER_FORMAT);
  assert.equal(await openLedgerEnvelope(key, envelope, BINDING), SNAPSHOT);
});

test("the stored envelope does not contain the plaintext ledger", async () => {
  const key = await deriveLedgerKey("correct horse battery", SALT, ITER);
  const envelope = await sealLedgerSnapshot(key, SNAPSHOT, BINDING);
  assert.equal(JSON.stringify(envelope).includes("balances"), false);
});

test("a wrong passphrase cannot open the ledger", async () => {
  const good = await deriveLedgerKey("correct horse battery", SALT, ITER);
  const wrong = await deriveLedgerKey("wrong passphrase!!", SALT, ITER);
  const envelope = await sealLedgerSnapshot(good, SNAPSHOT, BINDING);
  await assert.rejects(openLedgerEnvelope(wrong, envelope, BINDING), /تالف أو تم تعديله/);
});

test("any edit to the ciphertext is detected", async () => {
  const key = await deriveLedgerKey("correct horse battery", SALT, ITER);
  const envelope = await sealLedgerSnapshot(key, SNAPSHOT, BINDING);
  const flipped = envelope.cipher.data.slice(0, -2) + (envelope.cipher.data.endsWith("00") ? "01" : "00");
  const tampered = { ...envelope, cipher: { ...envelope.cipher, data: flipped } };
  await assert.rejects(openLedgerEnvelope(key, tampered, BINDING));
});

test("the ledger cannot be moved to another chain or wallet", async () => {
  const key = await deriveLedgerKey("correct horse battery", SALT, ITER);
  const envelope = await sealLedgerSnapshot(key, SNAPSHOT, BINDING);
  await assert.rejects(openLedgerEnvelope(key, envelope, { ...BINDING, chainId: "other-chain" }));
  await assert.rejects(openLedgerEnvelope(key, envelope, { ...BINDING, address: "snn1bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }));
});

test("each seal uses a fresh IV, so equal ledgers produce different ciphertext", async () => {
  const key = await deriveLedgerKey("correct horse battery", SALT, ITER);
  const first = await sealLedgerSnapshot(key, SNAPSHOT, BINDING);
  const second = await sealLedgerSnapshot(key, SNAPSHOT, BINDING);
  assert.notEqual(first.cipher.iv, second.cipher.iv);
  assert.notEqual(first.cipher.data, second.cipher.data);
});

test("the ledger key depends on the keystore salt", async () => {
  const a = await deriveLedgerKey("correct horse battery", SALT, ITER);
  const b = await deriveLedgerKey("correct horse battery", "ffeeddccbbaa99887766554433221100", ITER);
  const envelope = await sealLedgerSnapshot(a, SNAPSHOT, BINDING);
  await assert.rejects(openLedgerEnvelope(b, envelope, BINDING));
});

test("malformed envelopes are rejected before decryption", async () => {
  const key = await deriveLedgerKey("correct horse battery", SALT, ITER);
  const valid = await sealLedgerSnapshot(key, SNAPSHOT, BINDING);
  const bad = [
    null,
    [],
    { ...valid, extra: 1 },
    { ...valid, version: 2 },
    { ...valid, format: "other" },
    { ...valid, cipher: { ...valid.cipher, name: "AES-128-GCM" } },
    { ...valid, cipher: { ...valid.cipher, iv: "00" } },
    { ...valid, cipher: { ...valid.cipher, data: valid.cipher.data.slice(1) } },
    { ...valid, cipher: { ...valid.cipher, data: "zz" } },
  ];
  for (const envelope of bad) {
    await assert.rejects(openLedgerEnvelope(key, envelope, BINDING));
  }
});

test("key derivation rejects iteration counts outside the allowed range", async () => {
  await assert.rejects(deriveLedgerKey("correct horse battery", SALT, 99_999), /غير صالح/);
  await assert.rejects(deriveLedgerKey("correct horse battery", SALT, 1_000_001), /غير صالح/);
  await assert.rejects(deriveLedgerKey("", SALT, ITER), /مطلوبة/);
});
