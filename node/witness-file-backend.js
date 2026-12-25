// Durable single-process record store for the external signer witness.
// The witness service requires linearizable reads and serializable transactions.
// This backend provides both for exactly one process on one local filesystem: every
// mutation is written to a fresh temporary file, fsynced, renamed over the record, and
// the directory is fsynced before the transaction returns. A record that exists but
// cannot be verified fails closed; it is never reported as an absent identity.
// It is not a replicated store: a second process on the same directory is refused, and
// a lock file left by a crash needs explicit operator inspection before restart.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { promises as fsp } from "node:fs";
import { isAbsolute, join, parse, resolve, sep } from "node:path";
import { readBoundedFileDescriptor } from "./bounded-file.js";
import { parseJsonWithoutDuplicateKeys } from "./strict-json.js";

const KEY = /^[0-9a-f]{64}$/;
const HASH = /^[0-9a-f]{64}$/;
const VERSION = 1;
const MAX_RECORD_BYTES = 64 * 1024;
const ENVELOPE_FIELDS = "digest|key|record|version";
const LOCK_FILE = ".witness.lock";
const TEMP_PREFIX = ".tmp-";
const CURRENT_UID = typeof process.getuid === "function" ? process.getuid() : null;
const DESCRIPTOR_DIRECTORY = process.platform === "linux"
  ? "/proc/self/fd"
  : process.platform === "darwin" || process.platform.endsWith("bsd")
    ? "/dev/fd"
    : null;

function fail(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

// Deterministic serialization, so an envelope digest does not depend on field order.
function canonicalJson(value) {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (value !== null && typeof value === "object") {
    return "{" + Object.keys(value).sort()
      .map((field) => JSON.stringify(field) + ":" + canonicalJson(value[field]))
      .join(",") + "}";
  }
  return JSON.stringify(value);
}

function envelopeDigest(key, record) {
  return createHash("sha256")
    .update(canonicalJson({ key, record, version: VERSION }))
    .digest("hex");
}

function sameFile(left, right) {
  return process.platform === "win32" || (left.dev === right.dev && left.ino === right.ino);
}

function assertOwnedPrivateFile(stat) {
  if (!stat.isFile() || stat.isSymbolicLink() ||
      stat.uid !== CURRENT_UID || (stat.mode & 0o077) !== 0 || stat.nlink !== 1) {
    throw fail("WITNESS_BACKEND_STATE_INVALID");
  }
}

function assertSecureDirectory(stat, { final = false } = {}) {
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
      (final && stat.uid !== CURRENT_UID) ||
      (final && (stat.mode & 0o077) !== 0)) {
    throw fail("WITNESS_BACKEND_CONFIGURATION_INVALID");
  }
}

function inspectSecureDirectory(directory) {
  const absolute = resolve(directory);
  const { root } = parse(absolute);
  let current = root;
  for (const component of absolute.slice(root.length).split(sep).filter(Boolean)) {
    current = join(current, component);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch {
      throw fail("WITNESS_BACKEND_CONFIGURATION_INVALID");
    }
    const isFinalDirectory = current === absolute;
    assertSecureDirectory(stat, { final: isFinalDirectory });
    const writableByOthers = (stat.mode & 0o022) !== 0;
    const protectedSharedDirectory = stat.uid === 0 && (stat.mode & 0o1000) !== 0;
    if (!isFinalDirectory && writableByOthers && !protectedSharedDirectory) {
      throw fail("WITNESS_BACKEND_CONFIGURATION_INVALID");
    }
  }
  const finalStat = fs.lstatSync(absolute);
  assertSecureDirectory(finalStat, { final: true });
  return finalStat;
}

export function createWitnessFileBackend({ directory }) {
  if (CURRENT_UID === null || !DESCRIPTOR_DIRECTORY ||
      !fs.constants.O_NOFOLLOW || !fs.constants.O_DIRECTORY ||
      typeof directory !== "string" || !isAbsolute(directory) || directory.length > 4096) {
    throw fail("WITNESS_BACKEND_CONFIGURATION_INVALID");
  }
  directory = resolve(directory);
  const directoryStat = inspectSecureDirectory(directory);
  const directoryFlags = fs.constants.O_RDONLY |
    (fs.constants.O_DIRECTORY ?? 0) |
    (fs.constants.O_NOFOLLOW ?? 0);
  let directoryFd;
  try {
    directoryFd = fs.openSync(directory, directoryFlags);
    const openedDirectory = fs.fstatSync(directoryFd);
    assertSecureDirectory(openedDirectory, { final: true });
    if (!sameFile(directoryStat, openedDirectory)) throw fail("WITNESS_BACKEND_CONFIGURATION_INVALID");
  } catch (error) {
    if (directoryFd !== undefined) fs.closeSync(directoryFd);
    if (error?.code === "WITNESS_BACKEND_CONFIGURATION_INVALID") throw error;
    throw fail("WITNESS_BACKEND_CONFIGURATION_INVALID");
  }

  const directoryFdPath = join(DESCRIPTOR_DIRECTORY, String(directoryFd));
  const lockPath = join(directoryFdPath, LOCK_FILE);
  let lockFd;
  let activeLockIdentity;
  try {
    assertDirectoryIdentity();
    lockFd = fs.openSync(
      lockPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL |
        (fs.constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    const openedLock = fs.fstatSync(lockFd);
    assertOwnedPrivateFile(openedLock);
    const pathLock = fs.lstatSync(lockPath);
    if (!sameFile(openedLock, pathLock)) throw fail("WITNESS_BACKEND_STATE_INVALID");
    const lockIdentity = { dev: openedLock.dev, ino: openedLock.ino };
    fs.writeSync(lockFd, String(process.pid) + "\n");
    fs.fsyncSync(lockFd);
    fs.closeSync(lockFd);
    lockFd = undefined;
    assertDirectoryIdentity();
    const currentLock = fs.lstatSync(lockPath);
    if (!sameFile(currentLock, lockIdentity)) throw fail("WITNESS_BACKEND_STATE_INVALID");
    fs.fsyncSync(directoryFd);
    activeLockIdentity = lockIdentity;
  } catch (error) {
    if (lockFd !== undefined) fs.closeSync(lockFd);
    if (error?.code === "EEXIST") {
      fs.closeSync(directoryFd);
      throw fail("WITNESS_BACKEND_LOCKED");
    }
    fs.closeSync(directoryFd);
    if (error?.code === "WITNESS_BACKEND_STATE_INVALID" ||
        error?.code === "WITNESS_BACKEND_CONFIGURATION_INVALID") throw error;
    throw fail("WITNESS_BACKEND_IO_ERROR");
  }

  let closed = false;
  const tails = new Map();

  function assertDirectoryIdentity() {
    let currentPathStat;
    let openedDirectory;
    try {
      currentPathStat = inspectSecureDirectory(directory);
      openedDirectory = fs.fstatSync(directoryFd);
    } catch {
      throw fail("WITNESS_BACKEND_DIRECTORY_CHANGED");
    }
    if (!sameFile(currentPathStat, directoryStat) || !sameFile(openedDirectory, directoryStat)) {
      throw fail("WITNESS_BACKEND_DIRECTORY_CHANGED");
    }
  }

  function assertOpen() {
    if (closed) throw fail("WITNESS_BACKEND_CLOSED");
    assertDirectoryIdentity();
  }

  function assertKey(key) {
    if (typeof key !== "string" || !KEY.test(key)) throw fail("WITNESS_BACKEND_KEY_INVALID");
  }

  function recordPath(key) {
    return join(directoryFdPath, key + ".json");
  }

  function syncDirectory() {
    try {
      assertDirectoryIdentity();
    } catch {
      throw fail("WITNESS_BACKEND_DIRECTORY_CHANGED");
    }
    try {
      fs.fsyncSync(directoryFd);
    } catch {
      throw fail("WITNESS_BACKEND_IO_ERROR");
    }
  }

  async function readRecord(key) {
    assertDirectoryIdentity();
    const path = recordPath(key);
    let before;
    try {
      before = fs.lstatSync(path);
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      throw fail("WITNESS_BACKEND_IO_ERROR");
    }
    assertOwnedPrivateFile(before);
    let fd;
    let text;
    try {
      fd = fs.openSync(path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      const opened = fs.fstatSync(fd);
      assertOwnedPrivateFile(opened);
      if (!sameFile(before, opened) || opened.size > MAX_RECORD_BYTES) {
        throw fail("WITNESS_BACKEND_STATE_INVALID");
      }
      try {
        text = readBoundedFileDescriptor(fd, MAX_RECORD_BYTES, "witness record", opened.size);
      } catch {
        throw fail("WITNESS_BACKEND_STATE_INVALID");
      }
      const after = fs.fstatSync(fd);
      const pathAfter = fs.lstatSync(path);
      if (!sameFile(opened, after) || !sameFile(opened, pathAfter) ||
          after.size !== opened.size) {
        throw fail("WITNESS_BACKEND_STATE_INVALID");
      }
    } catch (error) {
      if (error?.code === "WITNESS_BACKEND_STATE_INVALID") throw error;
      if (error?.code === "ENOENT" || error?.code === "ELOOP") {
        throw fail("WITNESS_BACKEND_STATE_INVALID");
      }
      throw fail("WITNESS_BACKEND_IO_ERROR");
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    assertDirectoryIdentity();
    const bytes = Buffer.from(text, "utf8");
    if (bytes.length === 0 || bytes.length > MAX_RECORD_BYTES) throw fail("WITNESS_BACKEND_STATE_INVALID");
    let envelope;
    try {
      envelope = parseJsonWithoutDuplicateKeys(bytes.toString("utf8"));
    } catch {
      throw fail("WITNESS_BACKEND_STATE_INVALID");
    }
    if (!envelope || typeof envelope !== "object" || Array.isArray(envelope) ||
        Object.keys(envelope).sort().join("|") !== ENVELOPE_FIELDS ||
        envelope.version !== VERSION ||
        envelope.key !== key ||
        !HASH.test(envelope.digest ?? "") ||
        !envelope.record || typeof envelope.record !== "object" || Array.isArray(envelope.record)) {
      throw fail("WITNESS_BACKEND_STATE_INVALID");
    }
    if (envelope.digest !== envelopeDigest(key, envelope.record)) {
      throw fail("WITNESS_BACKEND_STATE_INVALID");
    }
    return envelope.record;
  }

  async function persist(key, record) {
    assertDirectoryIdentity();
    const target = recordPath(key);
    if (record === null) {
      let existing;
      try {
        existing = fs.lstatSync(target);
      } catch (error) {
        if (error?.code === "ENOENT") {
          syncDirectory();
          return;
        }
        throw fail("WITNESS_BACKEND_IO_ERROR");
      }
      assertOwnedPrivateFile(existing);
      try {
        await fsp.unlink(target);
      } catch {
        throw fail("WITNESS_BACKEND_IO_ERROR");
      }
      syncDirectory();
      return;
    }
    if (typeof record !== "object" || Array.isArray(record)) throw fail("WITNESS_BACKEND_STATE_INVALID");
    const bytes = Buffer.from(JSON.stringify({
      version: VERSION,
      key,
      record,
      digest: envelopeDigest(key, record),
    }));
    if (bytes.length > MAX_RECORD_BYTES) throw fail("WITNESS_BACKEND_STATE_INVALID");
    const temporary = join(directoryFdPath, TEMP_PREFIX + process.pid + "-" + randomUUID());
    let temporaryIdentity;
    try {
      const handle = await fsp.open(
        temporary,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL |
          (fs.constants.O_NOFOLLOW ?? 0),
        0o600,
      );
      try {
        const info = await handle.stat();
        assertOwnedPrivateFile(info);
        temporaryIdentity = { dev: info.dev, ino: info.ino };
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      assertDirectoryIdentity();
      await fsp.rename(temporary, target);
      const persisted = fs.lstatSync(target);
      assertOwnedPrivateFile(persisted);
      if (!sameFile(persisted, temporaryIdentity)) throw fail("WITNESS_BACKEND_STATE_INVALID");
    } catch (error) {
      try { await fsp.unlink(temporary); } catch { /* best effort */ }
      throw fail(error?.code === "WITNESS_BACKEND_STATE_INVALID"
        ? "WITNESS_BACKEND_STATE_INVALID"
        : error?.code === "WITNESS_BACKEND_DIRECTORY_CHANGED"
          ? error.code
          : "WITNESS_BACKEND_IO_ERROR");
    }
    syncDirectory();
  }

  async function read(key) {
    assertOpen();
    assertKey(key);
    return readRecord(key);
  }

  async function transact(key, callback) {
    assertOpen();
    assertKey(key);
    if (typeof callback !== "function") throw fail("WITNESS_BACKEND_CONFIGURATION_INVALID");
    const previous = tails.get(key) ?? Promise.resolve();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const tail = previous.then(() => gate);
    tails.set(key, tail);
    await previous;
    try {
      const current = await readRecord(key);
      const outcome = await callback(current === null ? null : structuredClone(current));
      if (!outcome || typeof outcome !== "object" || !("nextState" in outcome) || !("result" in outcome)) {
        throw fail("WITNESS_BACKEND_STATE_INVALID");
      }
      await persist(key, outcome.nextState === null ? null : outcome.nextState);
      return structuredClone(outcome.result);
    } finally {
      release();
      if (tails.get(key) === tail) tails.delete(key);
    }
  }

  function close() {
    if (closed) return;
    // Keep the exclusive directory lock until every queued/in-flight transaction
    // has settled; otherwise another process could enter while this instance writes.
    if (tails.size > 0) throw fail("WITNESS_BACKEND_BUSY");
    closed = true;
    try {
      assertDirectoryIdentity();
      const currentLock = fs.lstatSync(lockPath);
      if (!sameFile(currentLock, activeLockIdentity)) {
        throw fail("WITNESS_BACKEND_LOCK_INVALID");
      }
      fs.unlinkSync(lockPath);
      fs.fsyncSync(directoryFd);
    } catch (error) {
      fs.closeSync(directoryFd);
      if (error?.code === "WITNESS_BACKEND_DIRECTORY_CHANGED" ||
          error?.code === "WITNESS_BACKEND_LOCK_INVALID") throw error;
      throw fail("WITNESS_BACKEND_LOCK_INVALID");
    }
    fs.closeSync(directoryFd);
  }

  return Object.freeze({ read, transact, close });
}
