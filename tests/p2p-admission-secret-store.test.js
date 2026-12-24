import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync, rmSync, lstatSync, chmodSync,
  symlinkSync, writeFileSync, readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StorageLock } from "../node/storage-lock.js";
import { loadOrCreateAdmissionSecret, ADMISSION_SECRET_FILE } from "../node/p2p-admission-secret-store.js";

function withDirectory(run) {
  const dir = mkdtempSync(join(tmpdir(), "snn-admission-secret-"));
  const lock = new StorageLock(dir);
  lock.acquire();
  try { return run(dir, lock); }
  finally {
    if (lock.token !== null) {
      try { lock.release(); } catch {}
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

test("creates one random 256-bit verifier secret and reloads identical bytes after restart", () => {
  withDirectory((dir, lock) => {
    const first = loadOrCreateAdmissionSecret(dir, { storageLock: lock });
    assert.equal(first.length, 32);
    const stat = lstatSync(join(dir, ADMISSION_SECRET_FILE));
    assert.equal(stat.isFile(), true);
    if (process.platform !== "win32") assert.equal(stat.mode & 0o077, 0);
    lock.release();
    const restartedLock = new StorageLock(dir);
    restartedLock.acquire();
    try {
      const second = loadOrCreateAdmissionSecret(dir, { storageLock: restartedLock });
      assert.deepEqual(second, first);
      assert.deepEqual(readFileSync(join(dir, ADMISSION_SECRET_FILE)), first);
    } finally {
      restartedLock.release();
    }
  });
});

test("requires the exact active data-directory storage lock", () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-admission-secret-no-lock-"));
  try {
    assert.throws(() => loadOrCreateAdmissionSecret(dir), {
      code: "ADMISSION_SECRET_STORAGE_LOCK_REQUIRED",
    });
    const other = mkdtempSync(join(tmpdir(), "snn-admission-secret-other-lock-"));
    const lock = new StorageLock(other);
    lock.acquire();
    try {
      assert.throws(() => loadOrCreateAdmissionSecret(dir, { storageLock: lock }), {
        code: "ADMISSION_SECRET_STORAGE_LOCK_REQUIRED",
      });
      const forgedLock = {
        dataDirectory: dir,
        token: "forged-token",
        assertHeld() {},
      };
      assert.throws(() => loadOrCreateAdmissionSecret(dir, { storageLock: forgedLock }), {
        code: "ADMISSION_SECRET_STORAGE_LOCK_REQUIRED",
      });
    } finally {
      lock.release();
      rmSync(other, { recursive: true, force: true });
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("refuses to read or replace a symlink at the secret path", { skip: process.platform === "win32" }, () => {
  withDirectory((dir, lock) => {
    const target = join(dir, "victim");
    const path = join(dir, ADMISSION_SECRET_FILE);
    writeFileSync(target, Buffer.alloc(32, 7), { mode: 0o600 });
    symlinkSync(target, path);
    assert.throws(() => loadOrCreateAdmissionSecret(dir, { storageLock: lock }), {
      code: "ADMISSION_SECRET_FILE_INVALID",
    });
    assert.deepEqual(readFileSync(target), Buffer.alloc(32, 7));
  });
});

test("fails closed on truncated, oversized, or permissively accessible secret files", { skip: process.platform === "win32" }, () => {
  withDirectory((dir, lock) => {
    const path = join(dir, ADMISSION_SECRET_FILE);
    writeFileSync(path, Buffer.alloc(31, 1), { mode: 0o600 });
    assert.throws(() => loadOrCreateAdmissionSecret(dir, { storageLock: lock }), {
      code: "ADMISSION_SECRET_FILE_INVALID",
    });
    writeFileSync(path, Buffer.alloc(33, 1), { mode: 0o600 });
    assert.throws(() => loadOrCreateAdmissionSecret(dir, { storageLock: lock }), {
      code: "ADMISSION_SECRET_FILE_INVALID",
    });
    writeFileSync(path, Buffer.alloc(32, 1), { mode: 0o600 });
    if (process.platform !== "win32") {
      chmodSync(path, 0o644);
      assert.throws(() => loadOrCreateAdmissionSecret(dir, { storageLock: lock }), {
        code: "ADMISSION_SECRET_PERMISSIONS_INVALID",
      });
    }
  });
});

test("refuses operations after the storage lock is released", () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-admission-secret-lock-loss-"));
  const lock = new StorageLock(dir);
  lock.acquire();
  try {
    loadOrCreateAdmissionSecret(dir, { storageLock: lock });
    lock.release();
    assert.throws(() => loadOrCreateAdmissionSecret(dir, { storageLock: lock }), {
      code: "ADMISSION_SECRET_STORAGE_LOCK_REQUIRED",
    });
  } finally {
    if (lock.token !== null) lock.release();
    rmSync(dir, { recursive: true, force: true });
  }
});
