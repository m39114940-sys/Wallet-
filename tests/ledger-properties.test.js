// Property-style tests: many random sequences of operations, with invariants checked after every step.
// The generator is seeded, so any failure is reproducible from the seed printed in the message.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Ledger, LedgerError, UNITS_PER_SNN } from "../js/ledger.js";
import { makeAccount, signedTransfer } from "./helpers.js";

// Small deterministic PRNG (mulberry32). Not for security, only for reproducible test inputs.
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = (rand, items) => items[Math.floor(rand() * items.length)];

async function world(rand, count) {
  const accounts = [];
  for (let i = 0; i < count; i++) accounts.push(await makeAccount());
  const ledger = new Ledger();
  let minted = 0n;
  for (const a of accounts) {
    // genesisMint refuses zero, so every account gets at least one whole SNN.
    const units = BigInt(1 + Math.floor(rand() * 50)) * UNITS_PER_SNN;
    ledger.genesisMint(a.address, units);
    minted += units;
  }
  return { ledger, accounts, minted };
}

// Snapshot of every balance and nonce, so a rejected operation can be shown to leave nothing behind.
const snapshot = (ledger, accounts) =>
  accounts.map((a) => `${ledger.balanceOf(a.address)}:${ledger.nextNonce(a.address)}`).join("|");

for (const seed of [1, 7, 42, 2026]) {
  test(`random transfers keep supply, non-negative balances and nonce order (seed ${seed})`, async () => {
    const rand = prng(seed);
    const { ledger, accounts, minted } = await world(rand, 5);
    for (let step = 0; step < 150; step++) {
      const sender = pick(rand, accounts);
      const to = pick(rand, accounts.filter((a) => a !== sender)).address;
      const nonce = rand() < 0.85 ? ledger.nextNonce(sender.address) : Math.floor(rand() * 4);
      const units = BigInt(1 + Math.floor(rand() * 30)) * UNITS_PER_SNN / 2n;
      const tx = await signedTransfer(sender, to, (Number(units) / 1e6).toFixed(6), nonce);
      const before = snapshot(ledger, accounts);
      try {
        await ledger.transfer(tx);
      } catch (err) {
        assert.ok(err instanceof LedgerError, `seed ${seed} step ${step}: unexpected ${err}`);
        assert.equal(snapshot(ledger, accounts), before, `seed ${seed} step ${step}: rejected transfer changed state`);
      }
      // Invariants after every step.
      assert.equal(ledger.totalBalance(), minted, `seed ${seed} step ${step}: supply changed`);
      for (const a of accounts) {
        assert.ok(ledger.balanceOf(a.address) >= 0n, `seed ${seed} step ${step}: negative balance`);
      }
    }
  });

  test(`a replayed transfer is always refused and never applied twice (seed ${seed})`, async () => {
    const rand = prng(seed + 1000);
    const { ledger, accounts } = await world(rand, 3);
    const sender = accounts[0];
    const receiver = accounts[1].address;
    const tx = await signedTransfer(sender, receiver, "1", ledger.nextNonce(sender.address));
    await ledger.transfer(tx);
    const after = ledger.balanceOf(receiver);
    for (let i = 0; i < 20; i++) {
      await assert.rejects(ledger.transfer(tx), (err) => err instanceof LedgerError && err.code === "NONCE_MISMATCH");
    }
    assert.equal(ledger.balanceOf(receiver), after);
  });

  test(`a successful transfer advances the sender nonce by exactly one (seed ${seed})`, async () => {
    const rand = prng(seed + 2000);
    const { ledger, accounts } = await world(rand, 2);
    const sender = accounts[0];
    for (let i = 0; i < 10; i++) {
      const before = ledger.nextNonce(sender.address);
      await ledger.transfer(await signedTransfer(sender, accounts[1].address, "0.5", before));
      assert.equal(ledger.nextNonce(sender.address), before + 1);
    }
  });
}
