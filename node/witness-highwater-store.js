// Durable witness high-water mark for one validator identity.
//
// Every signing intent this node makes (proposal or vote) is appended to a journal
// and fsynced before the signer is called. After a restart the journal is replayed
// and any attempt to sign below the highest recorded (height, round) is refused with
// WITNESS_ROLLBACK, so a crashed or rolled-back node cannot sign twice for an older
// slot it already used.
import { closeSync, fsyncSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { mkdirSync } from "node:fs";

export const WITNESS_JOURNAL_VERSION = 1;
export const KINDS = new Set(["proposal", "vote"]);

export class WitnessRollbackError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "WitnessRollbackError";
    this.code = "WITNESS_ROLLBACK";
    this.details = details;
  }
}

function isInt(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function parseLine(line) {
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    return null;
  }
  if (!entry || entry.v !== WITNESS_JOURNAL_VERSION) return null;
  if (!isInt(entry.height) || !isInt(entry.round)) return null;
  if (typeof entry.kind !== "string" || !KINDS.has(entry.kind)) return null;
  return entry;
}

export class WitnessHighWaterStore {
  constructor(path, { storageLock = null, chainId = null } = {}) {
    if (typeof path !== "string" || path.length === 0) throw new TypeError("witness journal path is required");
    this.path = path;
    this.storageLock = storageLock;
    this.chainId = chainId;
    this.high = null; // { height, round, kind }
    this.entries = 0;
    this.loaded = false;
  }

  load() {
    if (this.storageLock) this.storageLock.assertHeld?.();
    let text = "";
    try {
      text = readFileSync(this.path, "utf8");
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      this.loaded = true;
      return this.high;
    }
    let last = null;
    for (const line of text.split("\n")) {
      if (line.length === 0) continue;
      const entry = parseLine(line);
      if (entry === null) continue; // a torn last line is ignored, never trusted
      if (last !== null && compare(entry, last) < 0) {
        throw new WitnessRollbackError("سجل witness ليس تصاعدياً؛ رُفض الإقلاع.", { previous: last, entry });
      }
      last = entry;
      this.entries += 1;
    }
    this.high = last === null ? null : { height: last.height, round: last.round, kind: last.kind };
    this.loaded = true;
    return this.high;
  }

  highest() {
    return this.high;
  }

  // Refuse anything below the durable high-water mark, then persist the new mark
  // before returning so a crash right after signing cannot lose it. A repeat of the
  // same slot is allowed and does not move the mark: consensus safety already replays
  // the original target for a slot this validator used before.
  assertAbove({ height, round }) {
    if (!isInt(height) || !isInt(round)) throw new TypeError("height and round must be non-negative safe integers");
    if (this.high === null) return;
    if (height > this.high.height) return;
    if (height === this.high.height && round >= this.high.round) return;
    throw new WitnessRollbackError("محاولة توقيع تحت أعلى witness مسجل؛ رُفضت.", { height, round, high: this.high });
  }

  record({ height, round, kind }) {
    if (!isInt(height) || !isInt(round)) throw new TypeError("height and round must be non-negative safe integers");
    if (typeof kind !== "string" || !KINDS.has(kind)) throw new TypeError("unknown signing kind");
    if (this.storageLock) this.storageLock.assertHeld?.();
    this.assertAbove({ height, round });
    // The same slot repeats legitimately (proposal, then votes); the mark only moves forward.
    if (this.high !== null && height === this.high.height && round === this.high.round) {
      return null;
    }
    const entry = { v: WITNESS_JOURNAL_VERSION, chainId: this.chainId, height, round, kind, at: Date.now() };
    mkdirSync(dirname(this.path), { recursive: true });
    const fd = openSync(this.path, "a", 0o600);
    try {
      writeSync(fd, JSON.stringify(entry) + "\n");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    this.high = { height, round, kind };
    this.entries += 1;
    return entry;
  }
}

function compare(a, b) {
  if (a.height !== b.height) return a.height - b.height;
  return a.round - b.round;
}

export default WitnessHighWaterStore;
