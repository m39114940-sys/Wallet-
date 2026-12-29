import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBackup, validateSnapshot } from "../../node/storage-recovery.js";

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), `snn-b66-${prefix}-`));
}

test("backup manifest: path traversal entry is rejected", () => {
  const dir = tempDir("trav");
  try {
    const src = join(dir, "data");
    const backup = join(dir, "backup");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "a.json"), JSON.stringify({ x: 1 }));
    createBackup(src, backup);
    const manifestPath = join(backup, "backup-manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.files.push({ path: "../escape.txt", sha256: "0".repeat(64), size: 1 });
    writeFileSync(manifestPath, JSON.stringify(manifest));
    assert.throws(() => validateSnapshot(backup), (e) => e.code === "BACKUP_UNSAFE_PATH");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("backup manifest: absolute path entry is rejected", () => {
  const dir = tempDir("abs");
  try {
    const src = join(dir, "data");
    const backup = join(dir, "backup");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "a.json"), JSON.stringify({ x: 1 }));
    createBackup(src, backup);
    const manifestPath = join(backup, "backup-manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.files[0].path = "/etc/passwd";
    writeFileSync(manifestPath, JSON.stringify(manifest));
    assert.throws(() => validateSnapshot(backup), (e) => e.code === "BACKUP_UNSAFE_PATH");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("backup manifest: symlink entry is rejected", () => {
  const dir = tempDir("sym");
  try {
    const src = join(dir, "data");
    const backup = join(dir, "backup");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "a.json"), JSON.stringify({ x: 1 }));
    createBackup(src, backup);
    try { symlinkSync(join(dir, "secret"), join(backup, "link.json")); } catch {}
    writeFileSync(join(dir, "secret"), "x");
    const manifestPath = join(backup, "backup-manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (manifest.files.length > 0) manifest.files[0].path = "link.json";
    writeFileSync(manifestPath, JSON.stringify(manifest));
    assert.throws(() => validateSnapshot(backup), (e) => e.code === "BACKUP_UNSAFE_PATH");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
