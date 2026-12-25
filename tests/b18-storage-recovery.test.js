import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  StorageRecovery,
  ExternalAnchor,
  InMemoryAnchor,
  createBackup,
  restoreBackup,
  validateSnapshot,
  reconcileStorageAndLedger,
  readCrashSafeJson,
  writeCrashSafeJson,
  createInjectedFs,
  wrapIoError,
} from "../node/storage-recovery.js";

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), `snn-b18-${prefix}-`));
}

test("B18: external file anchor records and detects rollback", () => {
  const dir = tempDir("anchor");
  try {
    const anchorPath = join(dir, "anchor.json");
    const anchor = new ExternalAnchor(anchorPath);
    anchor.record(5, "a".repeat(64));
    const read = anchor.read();
    assert.equal(read.height, 5);
    anchor.assertNotRolledBack(5, "a".repeat(64));
    assert.throws(() => anchor.assertNotRolledBack(4, "a".repeat(64)), (e) => e.code === "STORAGE_ROLLBACK_BEYOND_ANCHOR");
    assert.throws(() => anchor.assertNotRolledBack(5, "b".repeat(64)), (e) => e.code === "STORAGE_ROLLBACK_BEYOND_ANCHOR");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B18: in-memory anchor works without disk", () => {
  const anchor = new InMemoryAnchor();
  anchor.record(3, "c".repeat(64));
  assert.equal(anchor.read().height, 3);
  anchor.assertNotRolledBack(3, "c".repeat(64));
});

test("B18: crash-safe JSON round trip and corruption fails closed", () => {
  const dir = tempDir("json");
  try {
    const path = join(dir, "state.json");
    writeCrashSafeJson(path, { value: 42 });
    assert.deepEqual(readCrashSafeJson(path), { value: 42 });
    writeFileSync(path, "{broken");
    assert.throws(() => readCrashSafeJson(path), (e) => e.code === "STORAGE_CORRUPT");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B18: injected ENOSPC is surfaced clearly and previous file survives", () => {
  const dir = tempDir("io");
  try {
    const path = join(dir, "state.json");
    writeCrashSafeJson(path, { value: 1 });
    const injected = createInjectedFs(null, {
      writeFileSync: () => { const e = new Error("ENOSPC"); e.code = "ENOSPC"; throw e; },
      renameSync: () => {},
    });
    const recovery = new StorageRecovery({ dataDir: dir, fs: injected });
    assert.throws(() => recovery.writeJson(path, { value: 2 }), (e) => e.code === "STORAGE_IO_ERROR" || e.ioCode === "ENOSPC");
    assert.deepEqual(readCrashSafeJson(path), { value: 1 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B18: backup and restore round trip with validation", () => {
  const dir = tempDir("backup");
  try {
    const src = join(dir, "data");
    const backup = join(dir, "backup");
    const restored = join(dir, "restored");
    const nested = join(src, "nested");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(src, "a.json"), JSON.stringify({ x: 1 }));
    writeFileSync(join(nested, "b.json"), JSON.stringify({ y: 2 }));
    createBackup(src, backup);
    validateSnapshot(backup);
    const result = restoreBackup(backup, restored);
    assert.ok(existsSync(join(restored, "a.json")));
    assert.ok(existsSync(join(restored, "nested", "b.json")));
    assert.ok(result.preRestore === null || typeof result.preRestore === "string");
    // pre-restore copy only exists when target existed; here target was absent.
    validateSnapshot(restored);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B18: restore keeps a timestamped pre-restore copy", () => {
  const dir = tempDir("restore");
  try {
    const src = join(dir, "data");
    const backup = join(dir, "backup");
    const target = join(dir, "target");
    mkdirSync(src, { recursive: true });
    mkdirSync(target, { recursive: true });
    writeFileSync(join(src, "a.json"), JSON.stringify({ x: 1 }));
    writeFileSync(join(target, "old.json"), JSON.stringify({ old: true }));
    createBackup(src, backup);
    const result = restoreBackup(backup, target);
    assert.ok(result.preRestore && existsSync(result.preRestore));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B18: reconciliation detects mismatch", () => {
  const ok = reconcileStorageAndLedger({ height: 5, balance: 10n }, { height: 5, balance: 10n });
  assert.equal(ok.ok, true);
  const bad = reconcileStorageAndLedger({ height: 5, balance: 10n }, { height: 6, balance: 10n });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.length > 0);
});

test("B18: StorageRecovery class backup/restore/reconcile", () => {
  const dir = tempDir("class");
  try {
    const data = join(dir, "data");
    const backup = join(dir, "backup");
    const restored = join(dir, "restored");
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "x.json"), JSON.stringify({ n: 7 }));
    const recovery = new StorageRecovery({ dataDir: data });
    recovery.backup(backup);
    const r2 = new StorageRecovery({ dataDir: restored });
    r2.restore(backup);
    assert.deepEqual(readCrashSafeJson(join(restored, "x.json")), { n: 7 });
    assert.equal(recovery.reconcile({ n: 7 }, { n: 7 }).ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});