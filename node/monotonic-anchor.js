// Monotonic anchor primitive for anti-rollback protection.
//
// A monotonic anchor holds a single, never-decreasing value: a counter (height,
// generation, or sequence) paired with a fingerprint (digest). Any attempt to
// move the counter backwards, or to change the fingerprint at the same counter,
// is rejected as a rollback/tamper event. The anchor is the trust root that lets
// a signer or admission gate detect restoration of an older, internally valid
// state.
//
// This module defines the interface and two file-backed implementations. It does
// not claim to be an independent hardware or remote anchor by itself; it is the
// software primitive that a deployment must back with an independent monotonic
// store. When no anchor is configured, callers must keep the feature disabled.
import fs from "node:fs";
import { createHash } from "node:crypto";
import { isAbsolute, resolve, join, dirname } from "node:path";
import { randomUUID } from "node:crypto";

const HASH = /^[0-9a-f]{64}$/;

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function isSafeCounter(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

export function normalizeMonotonicValue(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "object" || Array.isArray(value)) fail("MONOTONIC_ANCHOR_VALUE_INVALID");
  const counter =
    value.counter ?? value.height ?? value.generation ?? value.sequence ??
    value.value ?? value.counterValue;
  const fingerprint =
    value.fingerprint ?? value.digest ?? value.hash ?? value.stateDigest ??
    value.headHash ?? value.journalDigest;
  if (!isSafeCounter(counter)) fail("MONOTONIC_ANCHOR_VALUE_INVALID");
  if (typeof fingerprint !== "string" || !HASH.test(fingerprint)) {
    fail("MONOTONIC_ANCHOR_VALUE_INVALID");
  }
  return Object.freeze({ counter, fingerprint });
}

export function isRollback(current, next) {
  if (current === null || current === undefined) return false;
  const c = normalizeMonotonicValue(current);
  const n = normalizeMonotonicValue(next);
  if (n.counter < c.counter) return true;
  if (n.counter === c.counter && n.fingerprint !== c.fingerprint) return true;
  return false;
}

function ensurePath(path) {
  if (typeof path !== "string" || path.length === 0 || path.length > 4096 || !isAbsolute(path)) {
    throw new TypeError("monotonic anchor path must be an absolute non-empty string");
  }
  return resolve(path);
}

function readFileSyncSafe(path) {
  let text;
  try {
    text = fs.readFileSync(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    fail("MONOTONIC_ANCHOR_READ_FAILED");
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    fail("MONOTONIC_ANCHOR_CORRUPT");
  }
  return normalizeMonotonicValue(parsed);
}

function fsyncFile(fd) {
  try { fs.fsyncSync(fd); } catch { /* best effort */ }
}

function fsyncDir(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, fs.constants.O_RDONLY);
    fs.fsyncSync(fd);
  } catch { /* best effort */ }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

export class MonotonicAnchor {
  async read() { throw new Error("MONOTONIC_ANCHOR_NOT_IMPLEMENTED"); }
  async write() { throw new Error("MONOTONIC_ANCHOR_NOT_IMPLEMENTED"); }
  async compareAndSet() { throw new Error("MONOTONIC_ANCHOR_NOT_IMPLEMENTED"); }
  async advance(expected, nextFingerprint) {
    const current = await this.read();
    const exp = normalizeMonotonicValue(expected === undefined ? current : expected);
    const next = normalizeMonotonicValue(
      typeof nextFingerprint === "string"
        ? { counter: exp.counter + 1, fingerprint: nextFingerprint }
        : nextFingerprint,
    );
    const ok = await this.compareAndSet(exp, next);
    if (ok !== true) fail("MONOTONIC_ANCHOR_CAS_CONFLICT");
    return next;
  }
}

export class FileMonotonicAnchor extends MonotonicAnchor {
  constructor(path) {
    super();
    this.path = ensurePath(path);
  }
  async read() {
    return readFileSyncSafe(this.path);
  }
  async write(value, expected = undefined) {
    const next = normalizeMonotonicValue(value);
    const current = await this.read();
    if (isRollback(current, next)) fail("MONOTONIC_ANCHOR_ROLLBACK_DETECTED");
    if (expected !== undefined && expected !== null) {
      const exp = normalizeMonotonicValue(expected);
      if (current && (current.counter !== exp.counter || current.fingerprint !== exp.fingerprint)) {
        fail("MONOTONIC_ANCHOR_CAS_CONFLICT");
      }
    }
    try {
      const dir = dirname(this.path);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch { /* exists */ }
    const tmp = this.path + ".tmp";
    const fd = fs.openSync(tmp, "w", 0o600);
    fs.writeSync(fd, JSON.stringify(next));
    fsyncFile(fd);
    fs.closeSync(fd);
    fs.renameSync(tmp, this.path);
    fsyncDir(dirname(this.path));
    return next;
  }
  async compareAndSet(expected, next) {
    const cur = await this.read();
    const exp = (expected === null || expected === undefined) ? null : normalizeMonotonicValue(expected);
    const n = normalizeMonotonicValue(next);
    if (exp === null) {
      if (cur !== null) return false;
    } else {
      if (!cur || cur.counter !== exp.counter || cur.fingerprint !== exp.fingerprint) return false;
    }
    if (isRollback(cur, n)) fail("MONOTONIC_ANCHOR_ROLLBACK_DETECTED");
    await this.write(n);
    return true;
  }
}

export class AtomicFileMonotonicAnchor extends MonotonicAnchor {
  constructor(path) {
    super();
    this.path = ensurePath(path);
    this.lockPath = this.path + ".lock";
  }
  #acquireLock() {
    for (let i = 0; i < 50; i += 1) {
      try {
        const fd = fs.openSync(this.lockPath, "wx", 0o600);
        return fd;
      } catch (error) {
        if (error?.code === "EEXIST") {
          const start = Date.now();
          while (Date.now() - start < 10) {}
          continue;
        }
        fail("MONOTONIC_ANCHOR_LOCK_FAILED");
      }
    }
    fail("MONOTONIC_ANCHOR_LOCK_BUSY");
  }
  async read() {
    return readFileSyncSafe(this.path);
  }
  async write(value, expected = undefined) {
    const next = normalizeMonotonicValue(value);
    const lock = this.#acquireLock();
    try {
      const current = readFileSyncSafe(this.path);
      if (isRollback(current, next)) fail("MONOTONIC_ANCHOR_ROLLBACK_DETECTED");
      if (expected !== undefined && expected !== null) {
        const exp = normalizeMonotonicValue(expected);
        if (current && (current.counter !== exp.counter || current.fingerprint !== exp.fingerprint)) {
          fail("MONOTONIC_ANCHOR_CAS_CONFLICT");
        }
      }
      const dir = dirname(this.path);
      try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch {}
      const tmp = this.path + ".tmp-" + randomUUID();
      const fd = fs.openSync(tmp, "w", 0o600);
      fs.writeSync(fd, JSON.stringify(next));
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fs.renameSync(tmp, this.path);
      fsyncDir(dir);
      return next;
    } finally {
      fs.closeSync(lock);
      try { fs.unlinkSync(this.lockPath); } catch {}
    }
  }
  async compareAndSet(expected, next) {
    const lock = this.#acquireLock();
    try {
      const current = readFileSyncSafe(this.path);
      const exp = (expected === null || expected === undefined) ? null : normalizeMonotonicValue(expected);
      const n = normalizeMonotonicValue(next);
      if (exp === null) {
        if (current !== null) return false;
      } else {
        if (!current || current.counter !== exp.counter || current.fingerprint !== exp.fingerprint) {
          return false;
        }
      }
      if (isRollback(current, n)) fail("MONOTONIC_ANCHOR_ROLLBACK_DETECTED");
      const dir = dirname(this.path);
      try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch {}
      const tmp = this.path + ".tmp-" + randomUUID();
      const fd = fs.openSync(tmp, "w", 0o600);
      fs.writeSync(fd, JSON.stringify(n));
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fs.renameSync(tmp, this.path);
      fsyncDir(dir);
      return true;
    } finally {
      fs.closeSync(lock);
      try { fs.unlinkSync(this.lockPath); } catch {}
    }
  }
}

export class MemoryMonotonicAnchor extends MonotonicAnchor {
  constructor(initial = null) {
    super();
    this._value = initial === null ? null : normalizeMonotonicValue(initial);
  }
  async read() { return this._value; }
  async write(value, expected = undefined) {
    const next = normalizeMonotonicValue(value);
    if (isRollback(this._value, next)) fail("MONOTONIC_ANCHOR_ROLLBACK_DETECTED");
    if (expected !== undefined && expected !== null) {
      const exp = normalizeMonotonicValue(expected);
      if (this._value && (this._value.counter !== exp.counter || this._value.fingerprint !== exp.fingerprint)) {
        fail("MONOTONIC_ANCHOR_CAS_CONFLICT");
      }
    }
    this._value = next;
    return next;
  }
  async compareAndSet(expected, next) {
    const exp = (expected === null || expected === undefined) ? null : normalizeMonotonicValue(expected);
    const n = normalizeMonotonicValue(next);
    if (exp === null) {
      if (this._value !== null) return false;
    } else {
      if (!this._value || this._value.counter !== exp.counter || this._value.fingerprint !== exp.fingerprint) return false;
    }
    if (isRollback(this._value, n)) fail("MONOTONIC_ANCHOR_ROLLBACK_DETECTED");
    this._value = n;
    return true;
  }
}

export function createMonotonicAnchor(options = {}) {
  if (typeof options === "string") {
    return new FileMonotonicAnchor(options);
  }
  const type = options?.type ?? (options?.atomic ? "atomic" : "file");
  const path = options?.path ?? options?.file ?? options?.location;
  if (type === "memory") return new MemoryMonotonicAnchor(options?.initial ?? null);
  if (type === "atomic") return new AtomicFileMonotonicAnchor(path ?? options?.path);
  return new FileMonotonicAnchor(path ?? options?.path);
}

export const createFileMonotonicAnchor = (path, options = {}) =>
  new FileMonotonicAnchor(path);
export const createAtomicFileMonotonicAnchor = (path, options = {}) =>
  new AtomicFileMonotonicAnchor(path);
export const createMemoryMonotonicAnchor = (initial = null) =>
  new MemoryMonotonicAnchor(initial);

export { FileMonotonicAnchor as LocalFileMonotonicAnchor };
export { AtomicFileMonotonicAnchor as AtomicMonotonicAnchor };
export { MemoryMonotonicAnchor as InMemoryMonotonicAnchor };

export default MonotonicAnchor;
