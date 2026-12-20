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
import { isAbsolute, join } from "node:path";
import { parseJsonWithoutDuplicateKeys } from "./strict-json.js";

const KEY = /^[0-9a-f]{64}$/;
const HASH = /^[0-9a-f]{64}$/;
const VERSION = 1;
const MAX_RECORD_BYTES = 64 * 1024;
const ENVELOPE_FIELDS = "digest|key|record|version";
const LOCK_FILE = ".witness.lock";
const TEMP_PREFIX = ".tmp-";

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

export function createWitnessFileBackend({ directory }) {
  if (typeof directory !== "string" || !isAbsolute(directory) || directory.length > 4096) {
    throw fail("WITNESS_BACKEND_CONFIGURATION_INVALID");
  }
  let stat;
  try {
    stat = fs.statSync(directory);
  } catch {
    throw fail("WITNESS_BACKEND_CONFIGURATION_INVALID");
  }
  if (!stat.isDirectory()) throw fail("WITNESS_BACKEND_CONFIGURATION_INVALID");

  const lockPath = join(directory, LOCK_FILE);
  let lockFd;
  try {
    lockFd = fs.openSync(lockPath, "wx", 0o600);
  } catch (error) {
    throw fail(error?.code === "EEXIST" ? "WITNESS_BACKEND_LOCKED" : "WITNESS_BACKEND_IO_ERROR");
  }
  try {
    fs.writeSync(lockFd, String(process.pid) + "\n");
    fs.fsyncSync(lockFd);
  } catch {
    try { fs.unlinkSync(lockPath); } catch { /* best effort */ }
    throw fail("WITNESS_BACKEND_IO_ERROR");
  } finally {
    fs.closeSync(lockFd);
  }

  let closed = false;
  const tails = new Map();

  function assertOpen() {
    if (closed) throw fail("WITNESS_BACKEND_CLOSED");
  }

  function assertKey(key) {
    if (typeof key !== "string" || !KEY.test(key)) throw fail("WITNESS_BACKEND_KEY_INVALID");
  }

  function recordPath(key) {
    return join(directory, key + ".json");
  }

  async function syncDirectory() {
    let handle;
    try {
      handle = await fsp.open(directory, "r");
      await handle.sync();
    } catch {
      throw fail("WITNESS_BACKEND_IO_ERROR");
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  }

  async function readRecord(key) {
    let bytes;
    try {
      const handle = await fsp.open(recordPath(key), "r");
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > MAX_RECORD_BYTES) throw fail("WITNESS_BACKEND_STATE_INVALID");
        bytes = await handle.readFile();
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      if (error?.code === "WITNESS_BACKEND_STATE_INVALID") throw error;
      throw fail("WITNESS_BACKEND_IO_ERROR");
    }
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
    const target = recordPath(key);
    if (record === null) {
      try {
        await fsp.unlink(target);
      } catch (error) {
        if (error?.code !== "ENOENT") throw fail("WITNESS_BACKEND_IO_ERROR");
      }
      await syncDirectory();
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
    const temporary = join(directory, TEMP_PREFIX + process.pid + "-" + randomUUID());
    try {
      const handle = await fsp.open(temporary, "wx", 0o600);
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fsp.rename(temporary, target);
    } catch (error) {
      try { await fsp.unlink(temporary); } catch { /* best effort */ }
      throw fail(error?.code === "WITNESS_BACKEND_STATE_INVALID"
        ? "WITNESS_BACKEND_STATE_INVALID"
        : "WITNESS_BACKEND_IO_ERROR");
    }
    await syncDirectory();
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
      fs.unlinkSync(lockPath);
    } catch { /* already removed */ }
  }

  return Object.freeze({ read, transact, close });
}
