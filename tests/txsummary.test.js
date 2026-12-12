import { test } from "node:test";
import assert from "node:assert/strict";
import { buildTransferSummary, SIGNATURE_BINDS_CHAIN_ID } from "../js/txsummary.js";

const A = "snn1" + "a".repeat(40);
const B = "snn1" + "b".repeat(40);

test("summary shows full recipient, exact amount and resulting balance", () => {
  const s = buildTransferSummary({ from: A, to: B, units: 2_500_000n, balance: 10_000_000n, networkName: "Testnet (snn-testnet)" });
  assert.ok(s.lines.includes(`المستلم: ${B}`));
  assert.ok(s.lines.some((l) => l.startsWith("المبلغ:") && l.includes("2.5")));
  assert.ok(s.lines.some((l) => l.includes("7.5")));
});

test("an amount above balance is flagged and never shows a negative result", () => {
  const s = buildTransferSummary({ from: A, to: B, units: 5_000_000n, balance: 1_000_000n, networkName: "Testnet" });
  assert.ok(s.warnings.includes("المبلغ أكبر من الرصيد."));
  assert.ok(s.lines.some((l) => l.startsWith("الرصيد بعد التحويل: 0")));
});

test("summary accurately states that the signature binds chain id", () => {
  assert.equal(SIGNATURE_BINDS_CHAIN_ID, true);
  const s = buildTransferSummary({ from: A, to: B, units: 1n, balance: 1n, networkName: "Testnet" });
  assert.ok(s.lines.includes("التوقيع يربط التحويل بمعرّف الشبكة."));
  assert.equal(s.warnings.some((w) => w.includes("إعادة تشغيله على شبكة أخرى")), false);
});

test("network name is always shown", () => {
  const s = buildTransferSummary({ from: A, to: B, units: 1n, balance: 5n, networkName: "Testnet" });
  assert.ok(s.lines.includes("الشبكة: Testnet"));
});

test("invalid inputs are refused rather than summarised", () => {
  const ok = { from: A, to: B, units: 1n, balance: 1n, networkName: "Testnet" };
  assert.throws(() => buildTransferSummary({ ...ok, from: "bad" }), /المرسل/);
  assert.throws(() => buildTransferSummary({ ...ok, to: "bad" }), /المستلم/);
  assert.throws(() => buildTransferSummary({ ...ok, units: 0n }), /أكبر من صفر/);
  assert.throws(() => buildTransferSummary({ ...ok, units: 1 }), /أكبر من صفر/);
  assert.throws(() => buildTransferSummary({ ...ok, balance: -1n }), /الرصيد/);
  assert.throws(() => buildTransferSummary({ ...ok, networkName: " " }), /اسم الشبكة/);
});

test("text contains summary lines and warnings in display order", () => {
  const s = buildTransferSummary({ from: A, to: B, units: 1n, balance: 0n, networkName: "Testnet" });
  assert.equal(s.text, [...s.lines, ...s.warnings].join("\n"));
});

test("transfer summary adds the network fee to the total and the balance check", async () => {
  const { buildTransferSummary: build } = await import("../js/txsummary.js");
  const from = "snn1" + "c".repeat(40);
  const to = "snn1" + "d".repeat(40);
  const s = build({ from, to, units: 1_000_000n, balance: 1_500_000n, networkName: "snn-testnet", fee: 600_000n });
  assert.ok(s.lines.includes("رسوم الشبكة: 0.6 SNN"));
  assert.ok(s.lines.includes("الإجمالي: 1.6 SNN"));
  assert.ok(s.lines.includes("الرصيد بعد التحويل: 0 SNN"));
  assert.deepEqual(s.warnings, ["المبلغ مع الرسوم أكبر من الرصيد."]);
  assert.throws(() => build({ from, to, units: 1n, balance: 1n, networkName: "x", fee: -1n }));
});
