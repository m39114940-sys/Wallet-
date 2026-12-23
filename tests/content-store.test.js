import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContentStore } from "../node/content-store.js";

test("put/get round trip", () => {
  const dir = mkdtempSync(join(tmpdir(), "cs-"));
  try {
    const store = new ContentStore({ dir, quotaBytes: 1024 * 1024 });
    const data = Buffer.from("hello world".repeat(100));
    const m = store.put(data);
    assert.ok(m.id);
    assert.equal(m.size, data.length);
    const got = store.get(m.id);
    assert.deepEqual(got, data);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("empty content round trip", () => {
  const dir = mkdtempSync(join(tmpdir(), "cs-"));
  try {
    const store = new ContentStore({ dir, quotaBytes: 1024 * 1024 });
    const m = store.put(Buffer.alloc(0));
    const got = store.get(m.id);
    assert.equal(got.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("corruption rejected", () => {
  const dir = mkdtempSync(join(tmpdir(), "cs-"));
  try {
    const store = new ContentStore({ dir, quotaBytes: 1024 * 1024 });
    const data = Buffer.from("important data");
    const m = store.put(data);
    const chunkHash = m.chunks[0].hash;
    writeFileSync(join(dir, "chunks", chunkHash), Buffer.from("tampered"));
    const got = store.get(m.id);
    assert.equal(got, null);
    assert.equal(store.has(m.id), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("wrong hash rejected on reload", () => {
  const dir = mkdtempSync(join(tmpdir(), "cs-"));
  try {
    const store = new ContentStore({ dir, quotaBytes: 1024 * 1024 });
    const data = Buffer.from("data");
    const m = store.put(data);
    const manPath = join(dir, "manifests", m.id + ".json");
    const man = JSON.parse(readFileSync(manPath, "utf8"));
    man.chunks[0].hash = "0".repeat(64);
    writeFileSync(manPath, JSON.stringify(man));
    const store2 = new ContentStore({ dir, quotaBytes: 1024 * 1024 });
    const got = store2.get(m.id);
    assert.equal(got, null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("quota enforced", () => {
  const dir = mkdtempSync(join(tmpdir(), "cs-"));
  try {
    const store = new ContentStore({ dir, quotaBytes: 100 });
    const big = Buffer.alloc(200);
    assert.throws(() => store.put(big), /QUOTA_EXCEEDED/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("expiry", () => {
  const dir = mkdtempSync(join(tmpdir(), "cs-"));
  try {
    const store = new ContentStore({ dir, quotaBytes: 1024 * 1024, defaultTtlMs: 1 });
    const m = store.put(Buffer.from("x"), { ttlMs: 1 });
    const start = Date.now();
    while (Date.now() - start < 5) {}
    assert.equal(store.get(m.id), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("pin prevents expiry", () => {
  const dir = mkdtempSync(join(tmpdir(), "cs-"));
  try {
    const store = new ContentStore({ dir, quotaBytes: 1024 * 1024, defaultTtlMs: 1 });
    const m = store.put(Buffer.from("x"), { ttlMs: 1 });
    store.pin(m.id);
    const start = Date.now();
    while (Date.now() - start < 5) {}
    const got = store.get(m.id);
    assert.ok(got);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("manifest verification", () => {
  const dir = mkdtempSync(join(tmpdir(), "cs-"));
  try {
    const store = new ContentStore({ dir, quotaBytes: 1024 * 1024 });
    const m = store.put(Buffer.from("verify me"));
    const man = store.getManifest(m.id);
    assert.equal(store.verifyManifest(man), true);
    writeFileSync(join(dir, "chunks", man.chunks[0].hash), Buffer.from("bad"));
    assert.equal(store.verifyManifest(man), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("persistence reload", () => {
  const dir = mkdtempSync(join(tmpdir(), "cs-"));
  try {
    const store = new ContentStore({ dir, quotaBytes: 1024 * 1024 });
    const data = Buffer.from("persist");
    const m = store.put(data);
    const store2 = new ContentStore({ dir, quotaBytes: 1024 * 1024 });
    assert.deepEqual(store2.get(m.id), data);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("list and delete", () => {
  const dir = mkdtempSync(join(tmpdir(), "cs-"));
  try {
    const store = new ContentStore({ dir, quotaBytes: 1024 * 1024 });
    const m = store.put(Buffer.from("abc"));
    assert.equal(store.list().length, 1);
    assert.equal(store.delete(m.id), true);
    assert.equal(store.get(m.id), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
