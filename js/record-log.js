// Append-only record log: one JSON line per record, split into numbered segment files.
// Each entry commits to the previous entry's hash, so an edited, removed or reordered line is detected on open.
// Used by ChainNode in log storage mode; records are hash-chained and newline-committed.
import { closeSync, constants, existsSync, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { canonicalJson } from "../chain/crypto.js";

export const LOG_SEGMENT_RECORDS = 1_000_000;
const GENESIS_PREV = "0".repeat(64);
const SEGMENT_PATTERN = /^seg-(\d{6})\.log$/;

export class RecordLogError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "RecordLogError";
    this.code = code;
  }
}

// A line that is not valid JSON is most often a write cut short by a power loss. Refuse it with a clear reason.
function parseLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    throw new RecordLogError("LOG_CORRUPT", "سطر غير مكتمل أو تالف في السجل (ربما انقطاع أثناء الكتابة).");
  }
}

const hashOf = (seq, prev, record) =>
  createHash("sha256").update(canonicalJson({ seq, prev, record })).digest("hex");

const segmentName = (index) => `seg-${String(index).padStart(6, "0")}.log`;
function syncDirectory(path) {
  if (process.platform === "win32") return;
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

// Open only regular files. O_NOFOLLOW closes the symlink race on platforms that expose it.
function openRegularFile(path, flags) {
  let fd;
  try {
    const before = lstatSync(path);
    if (!before.isFile() || before.isSymbolicLink()) throw new RecordLogError("LOG_CORRUPT", "مقطع السجل ليس ملفاً عادياً.");
    fd = openSync(path, flags | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) {
      throw new RecordLogError("LOG_CORRUPT", "تغير ملف مقطع السجل أثناء فتحه.");
    }
    return fd;
  } catch (err) {
    if (fd !== undefined) closeSync(fd);
    if (err instanceof RecordLogError) throw err;
    if (err.code === "ELOOP" || err.code === "EMLINK") {
      throw new RecordLogError("LOG_CORRUPT", "روابط رمزية غير مسموحة في ملفات السجل.");
    }
    throw err;
  }
}

function openSegmentForAppend(path) {
  try {
    // A new segment is created exclusively with restrictive permissions.
    return openSync(path, "wx", 0o600);
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
  }
  return openRegularFile(path, constants.O_WRONLY | constants.O_APPEND);
}


export class RecordLog {
  #dir;
  #segmentRecords;
  #count = 0;
  #lastHash = GENESIS_PREV;
  #fault = null; // An uncertain write requires reopening and verification before further appends.

  // Opens the log and verifies every existing entry. Throws LOG_CORRUPT on any mismatch.
  constructor(dir, { segmentRecords = LOG_SEGMENT_RECORDS } = {}) {
    if (!Number.isSafeInteger(segmentRecords) || segmentRecords <= 0) {
      throw new RecordLogError("BAD_OPTIONS", "حجم المقطع يجب أن يكون عدداً صحيحاً موجباً.");
    }
    this.#dir = dir;
    this.#segmentRecords = segmentRecords;
    const existed = existsSync(dir);
    mkdirSync(dir, { recursive: true });
    const dirStat = lstatSync(dir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      throw new RecordLogError("LOG_CORRUPT", "مجلد السجل يجب أن يكون مجلداً حقيقياً وليس رابطاً رمزياً.");
    }
    // Make a newly-created log directory durable in its parent directory.
    if (!existed) syncDirectory(dirname(dir));
    this.#verifyExisting();
  }

  get length() {
    return this.#count;
  }

  #segments() {
    return readdirSync(this.#dir)
      .filter((name) => SEGMENT_PATTERN.test(name))
      .sort();
  }

  #verifyExisting() {
    const names = this.#segments();
    names.forEach((name, i) => {
      if (name !== segmentName(i + 1)) throw new RecordLogError("LOG_CORRUPT", "أرقام المقاطع غير متسلسلة.");
    });
    for (let segmentIndex = 0; segmentIndex < names.length; segmentIndex++) {
      const name = names[segmentIndex];
      const path = join(this.#dir, name);
      const readFd = openRegularFile(path, constants.O_RDONLY);
      let bytes;
      try { bytes = readFileSync(readFd); } finally { closeSync(readFd); }
      // A final line without its newline was not committed by append(); discard only that tail.
      if (bytes.length > 0 && bytes[bytes.length - 1] !== 0x0a) {
        if (segmentIndex !== names.length - 1) throw new RecordLogError("LOG_CORRUPT", "مقطع غير نهائي ينتهي بسطر غير مكتمل.");
        const committedLength = bytes.lastIndexOf(0x0a) + 1;
        const fd = openRegularFile(path, constants.O_RDWR);
        try {
          ftruncateSync(fd, committedLength);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        bytes = bytes.subarray(0, committedLength);
      }
      const lines = bytes.toString("utf8").split("\n");
      if (lines[lines.length - 1] === "") lines.pop();
      if (lines.some((line) => line.length === 0)) {
        throw new RecordLogError("LOG_CORRUPT", "يحتوي السجل على سطر فارغ غير صالح.");
      }
      if (lines.length > this.#segmentRecords || (segmentIndex < names.length - 1 && lines.length !== this.#segmentRecords)) {
        throw new RecordLogError("LOG_CORRUPT", "حجم مقاطع السجل لا يطابق حدود التقسيم.");
      }
      for (const line of lines) this.#checkEntry(parseLine(line));
    }
  }

  #checkEntry(entry) {
    const seq = this.#count + 1;
    if (entry.seq !== seq) throw new RecordLogError("LOG_CORRUPT", `ترقيم السجل غير متسلسل عند ${seq}.`);
    if (entry.prev !== this.#lastHash) throw new RecordLogError("LOG_CORRUPT", `سلسلة التجزئة مكسورة عند ${seq}.`);
    if (entry.hash !== hashOf(entry.seq, entry.prev, entry.record)) {
      throw new RecordLogError("LOG_CORRUPT", `بصمة السجل لا تطابق محتواه عند ${seq}.`);
    }
    this.#count = seq;
    this.#lastHash = entry.hash;
  }

  // Appends one record and flushes it to disk before returning its sequence number.
  append(record) {
    if (this.#fault !== null) {
      throw new RecordLogError("LOG_WRITE_FAILED", "السجل في حالة كتابة غير مؤكدة؛ أعد فتحه للتحقق والاسترداد قبل المتابعة.");
    }
    const seq = this.#count + 1;
    const hash = hashOf(seq, this.#lastHash, record);
    const entry = { seq, prev: this.#lastHash, record, hash };
    const index = Math.floor((seq - 1) / this.#segmentRecords) + 1;
    const path = join(this.#dir, segmentName(index));
    const newSegment = !existsSync(path);
    let fd;
    try {
      fd = openSegmentForAppend(path);
      const data = Buffer.from(JSON.stringify(entry) + "\n", "utf8");
      let offset = 0;
      while (offset < data.length) {
        const written = writeSync(fd, data, offset, data.length - offset);
        if (written <= 0) throw new Error("تعذرت كتابة سجل كامل.");
        offset += written;
      }
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      // fsync the directory entry when a segment is first created, after its contents are flushed.
      if (newSegment) syncDirectory(this.#dir);
    } catch (err) {
      this.#fault = err;
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* Keep the original write failure. */ }
      }
      throw new RecordLogError("LOG_WRITE_FAILED", "فشلت كتابة السجل أو مزامنته؛ أعد فتحه للتحقق والاسترداد قبل المتابعة.");
    }
    this.#count = seq;
    this.#lastHash = hash;
    return seq;
  }

  // Read all records in one pass; calling get() in a loop rereads the entire segment each time.
  readAll() {
    const records = [];
    let expectedSeq = 1;
    let previousHash = GENESIS_PREV;
    const names = this.#segments();
    for (let segmentIndex = 0; segmentIndex < names.length; segmentIndex++) {
      const path = join(this.#dir, names[segmentIndex]);
      const fd = openRegularFile(path, constants.O_RDONLY);
      let content;
      try { content = readFileSync(fd, "utf8"); } finally { closeSync(fd); }
      if (content.length > 0 && !content.endsWith("\n")) {
        throw new RecordLogError("LOG_CORRUPT", "مقطع السجل تغير وأصبح ينتهي بسطر غير مكتمل.");
      }
      const lines = content.split("\n");
      if (lines[lines.length - 1] === "") lines.pop();
      if (lines.some((line) => line.length === 0)) {
        throw new RecordLogError("LOG_CORRUPT", "يحتوي السجل على سطر فارغ غير صالح.");
      }
      if (lines.length > this.#segmentRecords || (segmentIndex < names.length - 1 && lines.length !== this.#segmentRecords)) {
        throw new RecordLogError("LOG_CORRUPT", "حجم مقاطع السجل لا يطابق حدود التقسيم.");
      }
      for (const line of lines) {
        const entry = parseLine(line);
        if (entry.seq !== expectedSeq || entry.prev !== previousHash || entry.hash !== hashOf(entry.seq, entry.prev, entry.record)) {
          throw new RecordLogError("LOG_CORRUPT", `سلسلة السجل غير صالحة عند ${expectedSeq}.`);
        }
        records.push(entry.record);
        previousHash = entry.hash;
        expectedSeq++;
      }
    }
    if (records.length !== this.#count) {
      throw new RecordLogError("LOG_CORRUPT", "تغير عدد سجلات الملف بعد فتحه.");
    }
    return records;
  }

  // Reads one record by sequence number, after re-checking its entry hash.
  get(seq) {
    if (!Number.isSafeInteger(seq) || seq < 1 || seq > this.#count) {
      throw new RecordLogError("OUT_OF_RANGE", "رقم السجل خارج النطاق.");
    }
    const index = Math.floor((seq - 1) / this.#segmentRecords) + 1;
    const path = join(this.#dir, segmentName(index));
    const fd = openRegularFile(path, constants.O_RDONLY);
    let content;
    try { content = readFileSync(fd, "utf8"); } finally { closeSync(fd); }
    const lines = content.split("\n").filter((l) => l.length > 0);
    const entry = parseLine(lines[(seq - 1) % this.#segmentRecords]);
    if (entry.seq !== seq || entry.hash !== hashOf(entry.seq, entry.prev, entry.record)) {
      throw new RecordLogError("LOG_CORRUPT", `السجل ${seq} تالف.`);
    }
    return entry.record;
  }
}
