import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MemoryMonotonicAnchor,
  FileMonotonicAnchor,
  AtomicFileMonotonicAnchor,
  createMonotonicAnchor,
  normalizeMonotonicValue,
  isRollback,
} from "../node/monotonic-anchor.js";

const hex = (c) => c.repeat(64);
const tmp = join(tmpdir(), "snn-monotonic-anchor-ma-test.json");

test("memory anchor reads/writes and detects rollback", async () => {
  const a = new MemoryMonotonicAnchor();
  assert.equal(await a.read(), null);
  await a.write({ counter: 2, fingerprint: hex("a") });
  assert.deepEqual(await a.read(), { counter: 2, fingerprint: hex("a") });
  await assert.rejects(() => a.write({ counter: 1, fingerprint: hex("b") }), (e) => e.code === "MONOTONIC_ANCHOR_ROLLBACK_DETECTED");
  await assert.rejects(() => a.write({ counter: 2, fingerprint: hex("c") }), (e) => e.code === "MONOTONIC_ANCHOR_ROLLBACK_DETECTED");
});

test("file anchor persists and detects rollback", async () => {
  try { fs.unlinkSync(tmp); } catch {}
  const a = new FileMonotonicAnchor(tmp);
  await a.write({ counter: 3, fingerprint: hex("d") });
  const a2 = new FileMonotonicAnchor(tmp);
  assert.deepEqual(await a2.read(), { counter: 3, fingerprint: hex("d") });
  await assert.rejects(() => a2.write({ counter: 2, fingerprint: hex("e") }), (e) => e.code === "MONOTONIC_ANCHOR_ROLLBACK_DETECTED");
  try { fs.unlinkSync(tmp); } catch {}
});

test("atomic anchor CAS", async () => {
  const p = join(tmpdir(), "snn-monotonic-anchor-ama-test.json");
  try { fs.unlinkSync(p); } catch {}
  const a = new AtomicFileMonotonicAnchor(p);
  assert.equal(await a.compareAndSet(null, { counter: 0, fingerprint: hex("f") }), true);
  assert.equal(await a.compareAndSet({ counter: 0, fingerprint: hex("f") }, { counter: 1, fingerprint: hex("1") }), true);
  assert.equal(await a.compareAndSet({ counter: 0, fingerprint: hex("f") }, { counter: 2, fingerprint: hex("2") }), false);
  try { fs.unlinkSync(p); } catch {}
});

test("createMonotonicAnchor factory", () => {
  const m = createMonotonicAnchor({ type: "memory" });
  assert.ok(m instanceof MemoryMonotonicAnchor);
  const f = createMonotonicAnchor(join(tmpdir(), "snn-monotonic-anchor-x.json"));
  assert.ok(f instanceof FileMonotonicAnchor);
});

test("normalize accepts various shapes", () => {
  assert.deepEqual(normalizeMonotonicValue({ height: 4, digest: hex("a") }), { counter: 4, fingerprint: hex("a") });
  assert.deepEqual(normalizeMonotonicValue({ generation: 7, journalDigest: hex("b") }), { counter: 7, fingerprint: hex("b") });
});

test("isRollback", () => {
  assert.equal(isRollback({ counter: 5, fingerprint: hex("a") }, { counter: 3, fingerprint: hex("b") }), true);
  assert.equal(isRollback({ counter: 5, fingerprint: hex("a") }, { counter: 5, fingerprint: hex("b") }), true);
  assert.equal(isRollback({ counter: 5, fingerprint: hex("a") }, { counter: 6, fingerprint: hex("b") }), false);
});
