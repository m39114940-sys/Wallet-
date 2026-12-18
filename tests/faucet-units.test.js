import { test } from "node:test";
import assert from "node:assert/strict";
import { Ledger, LedgerError, TESTNET_FAUCET_UNITS, UNITS_PER_SNN } from "../js/ledger.js";

const A = "snn1" + "a".repeat(40);
const B = "snn1" + "b".repeat(40);
const ONE_SNN = UNITS_PER_SNN;

const expectCode = (fn, code) => assert.throws(fn, (err) => err instanceof LedgerError && err.code === code);
const expectCorrupt = (promise) => assert.rejects(promise, { code: "LEDGER_CORRUPT" });

test("default ledger keeps the legacy 100 SNN faucet grant", () => {
  const ledger = new Ledger("snn-faucet-default");
  assert.equal(ledger.faucetUnits, TESTNET_FAUCET_UNITS);
  assert.equal(ledger.credit(A, TESTNET_FAUCET_UNITS).amount, TESTNET_FAUCET_UNITS);
  expectCode(() => new Ledger("snn-faucet-default").credit(A, ONE_SNN), "INVALID_AMOUNT");
});

test("a 1 SNN faucet ledger grants exactly 1 SNN, once per address", () => {
  const ledger = new Ledger("snn-faucet-one", { faucetUnits: ONE_SNN });
  assert.equal(ledger.faucetUnits, ONE_SNN);
  ledger.credit(A, ONE_SNN);
  assert.equal(ledger.balanceOf(A), ONE_SNN);
  expectCode(() => ledger.credit(B, TESTNET_FAUCET_UNITS), "INVALID_AMOUNT");
  expectCode(() => ledger.credit(A, ONE_SNN), "FAUCET_USED");
});

test("faucetUnits option rejects zero, negative, non-BigInt and over-bound values", () => {
  for (const bad of [0n, -1n, 1, "1000000", 1_000_000_000_000_000_000n]) {
    expectCode(() => new Ledger("snn-faucet-bad", { faucetUnits: bad }), "INVALID_FAUCET_UNITS");
  }
});

test("toJSON omits faucetUnits for the default grant and writes it otherwise", () => {
  assert.equal("faucetUnits" in new Ledger("snn-faucet-json").toJSON(), false);
  assert.equal(new Ledger("snn-faucet-json", { faucetUnits: ONE_SNN }).toJSON().faucetUnits, "1000000");
});

test("a 1 SNN ledger survives a snapshot round trip", async () => {
  const ledger = new Ledger("snn-faucet-rt", { faucetUnits: ONE_SNN });
  ledger.credit(A, ONE_SNN);
  const snapshot = JSON.parse(JSON.stringify(ledger.toJSON()));
  const restored = await Ledger.fromSnapshot(snapshot, "snn-faucet-rt");
  assert.equal(restored.faucetUnits, ONE_SNN);
  assert.deepEqual(restored.toJSON(), ledger.toJSON());
});

test("a 1 SNN snapshot without its grant is rejected, because replay uses the default", async () => {
  const ledger = new Ledger("snn-faucet-missing", { faucetUnits: ONE_SNN });
  ledger.credit(A, ONE_SNN);
  const snapshot = JSON.parse(JSON.stringify(ledger.toJSON()));
  delete snapshot.faucetUnits;
  await expectCorrupt(Ledger.fromSnapshot(snapshot));
});

test("a snapshot cannot claim a grant that its faucet records do not match", async () => {
  const legacy = new Ledger("snn-faucet-forged");
  legacy.credit(A, TESTNET_FAUCET_UNITS);
  const forged = JSON.parse(JSON.stringify(legacy.toJSON()));
  forged.faucetUnits = "1000000";
  await expectCorrupt(Ledger.fromSnapshot(forged));
});

test("a snapshot with no faucet records takes its grant from the snapshot", async () => {
  const ledger = new Ledger("snn-faucet-empty", { faucetUnits: ONE_SNN });
  const snapshot = JSON.parse(JSON.stringify(ledger.toJSON()));
  const restored = await Ledger.fromSnapshot(snapshot);
  assert.equal(restored.faucetUnits, ONE_SNN);
  const tampered = { ...snapshot, faucetUnits: "2000000" };
  assert.equal((await Ledger.fromSnapshot(tampered)).faucetUnits, 2_000_000n);
  // The stored grant must match the canonical form: the default value is never written, so it is rejected.
  await expectCorrupt(Ledger.fromSnapshot({ ...snapshot, faucetUnits: "100000000" }));
});

test("malformed stored grants are rejected", async () => {
  const base = JSON.parse(JSON.stringify(new Ledger("snn-faucet-shape").toJSON()));
  for (const bad of ["0", "abc", "01", 1000000, "-1"]) {
    await expectCorrupt(Ledger.fromSnapshot({ ...base, faucetUnits: bad }));
  }
});

const C = "snn1" + "c".repeat(40);

test("faucetMaxRecipients refuses claims after the first N addresses", () => {
  const ledger = new Ledger("snn-faucet-cap", { faucetUnits: ONE_SNN, faucetMaxRecipients: 2 });
  ledger.credit(A, ONE_SNN);
  ledger.credit(B, ONE_SNN);
  expectCode(() => ledger.credit(C, ONE_SNN), "FAUCET_EXHAUSTED");
  assert.equal(ledger.balanceOf(C), 0n);
  // A repeat claim is still reported as used, not as exhausted.
  expectCode(() => ledger.credit(A, ONE_SNN), "FAUCET_USED");
});

test("faucetMaxRecipients rejects values that are not positive safe integers", () => {
  for (const bad of [0, -1, 1.5, "2", Number.NaN]) {
    expectCode(() => new Ledger("snn-faucet-limit-bad", { faucetMaxRecipients: bad }), "INVALID_FAUCET_LIMIT");
  }
});

test("toJSON writes the recipient limit only when one is set", () => {
  assert.equal("faucetMaxRecipients" in new Ledger("snn-faucet-limit-json").toJSON(), false);
  assert.equal(new Ledger("snn-faucet-limit-json", { faucetMaxRecipients: 2 }).toJSON().faucetMaxRecipients, 2);
});

test("a limited ledger survives a snapshot round trip", async () => {
  const ledger = new Ledger("snn-faucet-limit-rt", { faucetUnits: ONE_SNN, faucetMaxRecipients: 2 });
  ledger.credit(A, ONE_SNN);
  const snapshot = JSON.parse(JSON.stringify(ledger.toJSON()));
  const restored = await Ledger.fromSnapshot(snapshot, "snn-faucet-limit-rt");
  assert.equal(restored.faucetMaxRecipients, 2);
  assert.deepEqual(restored.toJSON(), ledger.toJSON());
  restored.credit(B, ONE_SNN);
  expectCode(() => restored.credit(C, ONE_SNN), "FAUCET_EXHAUSTED");
});

test("a snapshot whose records exceed its stored limit is rejected", async () => {
  const ledger = new Ledger("snn-faucet-over", { faucetUnits: ONE_SNN, faucetMaxRecipients: 3 });
  ledger.credit(A, ONE_SNN);
  ledger.credit(B, ONE_SNN);
  ledger.credit(C, ONE_SNN);
  const snapshot = JSON.parse(JSON.stringify(ledger.toJSON()));
  await expectCorrupt(Ledger.fromSnapshot({ ...snapshot, faucetMaxRecipients: 2 }));
});

test("a snapshot with an invalid stored limit is rejected", async () => {
  const base = JSON.parse(JSON.stringify(new Ledger("snn-faucet-limit-shape").toJSON()));
  for (const bad of [0, -1, 1.5, "2"]) {
    await expectCorrupt(Ledger.fromSnapshot({ ...base, faucetMaxRecipients: bad }));
  }
});

