import {
  constants,
  closeSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { StorageLock } from "./storage-lock.js";

const SECRET_FILE = "p2p-admission-hmac.key";
const SECRET_BYTES = 32;

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function assertLock(storageLock, dataDirectory) {
  if (!(storageLock instanceof StorageLock) ||
      typeof storageLock.assertHeld !== "function" ||
      typeof storageLock.dataDirectory !== "string" ||
      resolve(storageLock.dataDirectory) !== dataDirectory ||
      typeof storageLock.token !== "string" || storageLock.token.length === 0) {
    fail("ADMISSION_SECRET_STORAGE_LOCK_REQUIRED");
  }
  try { storageLock.assertHeld(); }
  catch { fail("ADMISSION_SECRET_STORAGE_LOCK_LOST"); }
}

function syncDirectory(path) {
  if (process.platform === "win32") return;
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function readSecret(path) {
  let fd;
  try {
    const before = lstatSync(path);
    if (!before.isFile() || before.isSymbolicLink() || before.size !== SECRET_BYTES) {
      fail("ADMISSION_SECRET_FILE_INVALID");
    }
    if (process.platform !== "win32" && (before.mode & 0o077) !== 0) {
      fail("ADMISSION_SECRET_PERMISSIONS_INVALID");
    }
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size !== SECRET_BYTES ||
        process.platform !== "win32" && (opened.dev !== before.dev || opened.ino !== before.ino) ||
        (process.platform !== "win32" && (opened.mode & 0o077) !== 0)) {
      fail("ADMISSION_SECRET_FILE_CHANGED");
    }
    const secret = readFileSync(fd);
    if (secret.length !== SECRET_BYTES) fail("ADMISSION_SECRET_FILE_INVALID");
    return Buffer.from(secret);
  } catch (error) {
    if (error?.code?.startsWith?.("ADMISSION_SECRET_")) throw error;
    fail("ADMISSION_SECRET_READ_FAILED");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Load the stable verifier-only HMAC secret, creating it exactly once when absent.
 * The caller must hold the node's StorageLock. This is local single-host storage,
 * not a distributed secret-management or anti-rollback mechanism.
 */
export function loadOrCreateAdmissionSecret(dataDirectory, { storageLock } = {}) {
  if (typeof dataDirectory !== "string" || dataDirectory.length === 0) {
    fail("ADMISSION_SECRET_CONFIG_INVALID");
  }
  const directory = resolve(dataDirectory);
  const path = join(directory, SECRET_FILE);
  if (resolve(dirname(path)) !== directory) fail("ADMISSION_SECRET_CONFIG_INVALID");
  assertLock(storageLock, directory);

  try {
    const secret = randomBytes(SECRET_BYTES);
    let fd;
    try {
      fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY |
        (constants.O_NOFOLLOW ?? 0), 0o600);
    } catch (error) {
      if (error?.code === "EEXIST") {
        assertLock(storageLock, directory);
        return readSecret(path);
      }
      fail("ADMISSION_SECRET_CREATE_FAILED");
    }

    try {
      if (process.platform !== "win32") fchmodSync(fd, 0o600);
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size !== 0 ||
          (process.platform !== "win32" && (stat.mode & 0o077) !== 0)) {
        fail("ADMISSION_SECRET_FILE_INVALID");
      }
      let offset = 0;
      while (offset < secret.length) {
        const written = writeSync(fd, secret, offset, secret.length - offset);
        if (written <= 0) fail("ADMISSION_SECRET_WRITE_FAILED");
        offset += written;
      }
      fsyncSync(fd);
    } catch (error) {
      if (error?.code?.startsWith?.("ADMISSION_SECRET_")) throw error;
      fail("ADMISSION_SECRET_WRITE_FAILED");
    } finally {
      closeSync(fd);
    }
    syncDirectory(directory);
    assertLock(storageLock, directory);
    return Buffer.from(secret);
  } catch (error) {
    if (error?.code?.startsWith?.("ADMISSION_SECRET_")) throw error;
    throw error;
  }
}

export const ADMISSION_SECRET_FILE = SECRET_FILE;
