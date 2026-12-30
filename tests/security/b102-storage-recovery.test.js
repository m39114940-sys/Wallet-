import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DurableTransactionStore, TRANSACTION_STATES } from "../../node/durable-transaction-store.js";
import { readCrashSafeJson, writeCrashSafeJson } from "../../node/storage-recovery.js";

test("B102: transaction lifecycle allows valid transitions", () => {
  const dir = mkdtempSync(join(tmpdir(), "b102-"));
  try {
    const store = new DurableTransactionStore({ path: join(dir, "tx.json") });
    store.create("t1", { amount: 1 });
    assert.equal(store.get("t1").state, "created");
    store.sign("t1");
    store.submit("t1");
    store.accept("t1");
    store.confirm("t1");
    assert.equal(store.get("t1").state, "confirmed");
    assert.equal(store.isConfirmed("t1"), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B102: illegal transition rejected", () => {
  const dir = mkdtempSync(join(tmpdir(), "b102-"));
  try {
    const store = new DurableTransactionStore({ path: join(dir, "tx.json") });
    store.create("t1");
    assert.throws(() => store.submit("t1"), (e) => e.code === "TX_TRANSITION_ILLEGAL");
    assert.throws(() => store.confirm("t1"), (e) => e.code === "TX_TRANSITION_ILLEGAL");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B102: terminal cannot transition", () => {
  const dir = mkdtempSync(join(tmpdir(), "b102-"));
  try {
    const store = new DurableTransactionStore({ path: join(dir, "tx.json") });
    store.create("t1");
    store.sign("t1"); store.submit("t1"); store.accept("t1"); store.confirm("t1");
    assert.throws(() => store.fail("t1"), (e) => e.code === "TX_TERMINAL");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B102: double payment prevented after confirmed", () => {
  const dir = mkdtempSync(join(tmpdir(), "b102-"));
  try {
    const store = new DurableTransactionStore({ path: join(dir, "tx.json") });
    store.create("t1");
    store.sign("t1"); store.submit("t1"); store.accept("t1"); store.confirm("t1");
    assert.throws(() => store.submit("t1"), (e) => e.code === "TX_TERMINAL");
    assert.throws(() => store.confirm("t1"), (e) => e.code === "TX_TERMINAL");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B102: crash recovery idempotent", () => {
  const dir = mkdtempSync(join(tmpdir(), "b102-"));
  try {
    const p = join(dir, "tx.json");
    const s1 = new DurableTransactionStore({ path: p });
    s1.create("t1"); s1.sign("t1"); s1.submit("t1");
    // simulate restart
    const s2 = new DurableTransactionStore({ path: p });
    assert.equal(s2.get("t1").state, "submitted");
    const s3 = new DurableTransactionStore({ path: p });
    assert.equal(s3.get("t1").state, "submitted");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B102: partial write detected", () => {
  const dir = mkdtempSync(join(tmpdir(), "b102-"));
  try {
    const p = join(dir, "tx.json");
    writeFileSync(p, "{ incomplete", "utf8");
    assert.throws(() => new DurableTransactionStore({ path: p }), (e) => /CORRUPT|JSON/.test(e.code || e.message));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B102: submitted not lost after restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "b102-"));
  try {
    const p = join(dir, "tx.json");
    const s1 = new DurableTransactionStore({ path: p });
    s1.create("t1"); s1.sign("t1"); s1.submit("t1");
    const s2 = new DurableTransactionStore({ path: p });
    assert.equal(s2.get("t1").state, "submitted");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B102: confirmed not re-paid after restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "b102-"));
  try {
    const p = join(dir, "tx.json");
    const s1 = new DurableTransactionStore({ path: p });
    s1.create("t1"); s1.sign("t1"); s1.submit("t1"); s1.accept("t1"); s1.confirm("t1");
    const s2 = new DurableTransactionStore({ path: p });
    assert.equal(s2.isConfirmed("t1"), true);
    assert.throws(() => s2.submit("t1"), (e) => e.code === "TX_TERMINAL");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B102: failed/dropped terminal", () => {
  const dir = mkdtempSync(join(tmpdir(), "b102-"));
  try {
    const p = join(dir, "tx.json");
    const s = new DurableTransactionStore({ path: p });
    s.create("a"); s.fail("a");
    const s2 = new DurableTransactionStore({ path: p });
    assert.equal(s2.get("a").state, "failed");
    const s3 = new DurableTransactionStore({ path: join(dir, "tx2.json") });
    s3.create("b"); s3.drop("b");
    assert.equal(s3.get("b").state, "dropped");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});