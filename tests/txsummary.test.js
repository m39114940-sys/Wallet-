import { test } from "node:test";
import assert from "node:assert/strict";
import { buildTransferSummary, SIGNATURE_BINDS_CHAIN_ID } from "../js/txsummary.js";

const A = "snn1" + "a".repeat(40);
const B = "snn1" + "b".repeat(40);

test("the summary shows the full recipient, exact amount and resulting balance", () => {
  const s = buildTransferSummary({ from: A, to: B, units: 2_500_000n, balance: 10_000_000n, networkName: "Testnet" });
  assert.ok(s.lines.includes(`المستلم: ${B}`), "full recipient address");
  assert.ok(s.lines.some((l) => l.startsWith("المبلغ:") && l.includes("2.5")), "exact amount");
  assert.ok(s.lines.some((l) => l.includes("7.5")), "balance after transfer");
});

test("an amount above the balance is flagged, and the resulting balance is not shown negative", () => {
  const s = buildTransferSummary({ from: A, to: B, units: 5_000_000n, balance: 1_000_000n, networkName: "Testnet" });
  assert.ok(s.warnings.includes("المبلغ أكبر من الرصيد."));
  assert.ok(s.lines.some((l) => l.startsWith("الرصيد بعد التحويل: 0")));
});

test("the missing chain-id binding is always disclosed while the signature lacks it", () => {
  assert.equal(SIGNATURE_BINDS_CHAIN_ID, false);
  const s = buildTransferSummary({ from: A, to: B, units: 1n, balance: 1n, networkName: "Testnet" });
  assert.ok(s.warnings.some((w) => w.includes("معرّف الشبكة")));
});

test("the network name is always shown", () => {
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

test("text is the lines followed by the warnings, one per line", () => {
  const s = buildTransferSummary({ from: A, to: B, units: 1n, balance: 0n, networkName: "Testnet" });
  assert.equal(s.text, [...s.lines, ...s.warnings].join("\n"));
});
