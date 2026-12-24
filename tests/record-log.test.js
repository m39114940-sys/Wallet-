import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, symlinkSync, lstatSync, constants } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RecordLog, RecordLogError } from "../js/record-log.js";

function tempDir() {
  return mkdtempSync(join(tmpdir(), "snn-log-"));
}

test("records survive reopen, split across segments, and are read back by sequence", () => {
  const dir = tempDir();
  try {
    const log = new RecordLog(dir, { segmentRecords: 2 });
    for (let i = 1; i <= 5; i++) assert.equal(log.append({ n: i }), i);
    const reopened = new RecordLog(dir, { segmentRecords: 2 });
    assert.equal(reopened.length, 5);
    assert.deepEqual(reopened.get(4), { n: 4 });
    assert.equal(reopened.append({ n: 6 }), 6);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("record log refuses a pre-planted segment symlink when appending", { skip: process.platform === "win32" }, () => {
  if (constants.O_NOFOLLOW === undefined) return;
  const dir = tempDir();
  try {
    const log = new RecordLog(dir, { segmentRecords: 10 });
    const victim = join(dir, "victim.txt");
    const segment = join(dir, "seg-000001.log");
    writeFileSync(victim, "preserve-this-file");
    symlinkSync(victim, segment);
    assert.throws(() => log.append({ attacker: true }));
    assert.equal(readFileSync(victim, "utf8"), "preserve-this-file");
    assert.equal(lstatSync(segment).isSymbolicLink(), true);
    // Even after the hostile path is removed, this instance must not append after an uncertain failure.
    rmSync(segment);
    assert.throws(() => log.append({ n: 1 }), { code: "LOG_WRITE_FAILED" });
    const recovered = new RecordLog(dir, { segmentRecords: 10 });
    assert.equal(recovered.append({ n: 1 }), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("record log refuses symlinked existing segments during verification", { skip: process.platform === "win32" }, () => {
  if (constants.O_NOFOLLOW === undefined) return;
  const dir = tempDir();
  try {
    const victim = join(dir, "victim.txt");
    const segment = join(dir, "seg-000001.log");
    writeFileSync(victim, "not-a-record");
    symlinkSync(victim, segment);
    assert.throws(() => new RecordLog(dir), { code: "LOG_CORRUPT" });
    assert.equal(readFileSync(victim, "utf8"), "not-a-record");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an edited record is detected on open", () => {
  const dir = tempDir();
  try {
    const log = new RecordLog(dir, { segmentRecords: 10 });
    log.append({ amount: "100" });
    log.append({ amount: "200" });
    const path = join(dir, "seg-000001.log");
    writeFileSync(path, readFileSync(path, "utf8").replace('"100"', '"999"'));
    assert.throws(() => new RecordLog(dir, { segmentRecords: 10 }), { code: "LOG_CORRUPT" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a removed or reordered line breaks the hash chain", () => {
  const dir = tempDir();
  try {
    const log = new RecordLog(dir, { segmentRecords: 10 });
    for (let i = 1; i <= 3; i++) log.append({ n: i });
    const path = join(dir, "seg-000001.log");
    const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
    writeFileSync(path, [lines[0], lines[2]].join("\n") + "\n");
    assert.throws(() => new RecordLog(dir, { segmentRecords: 10 }), { code: "LOG_CORRUPT" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readAll reads every segment and rechecks the complete hash chain", () => {
  const dir = tempDir();
  try {
    const log = new RecordLog(dir, { segmentRecords: 2 });
    for (let i = 1; i <= 5; i++) log.append({ n: i });
    assert.deepEqual(log.readAll(), [{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }, { n: 5 }]);
    const path = join(dir, "seg-000002.log");
    writeFileSync(path, readFileSync(path, "utf8").replace('"n":3', '"n":99'));
    assert.throws(() => log.readAll(), { code: "LOG_CORRUPT" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reading outside the log is refused", () => {
  const dir = tempDir();
  try {
    const log = new RecordLog(dir, { segmentRecords: 10 });
    log.append({ n: 1 });
    assert.throws(() => log.get(2), (e) => e instanceof RecordLogError && e.code === "OUT_OF_RANGE");
    assert.throws(() => log.get(0), { code: "OUT_OF_RANGE" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an incomplete final append is discarded on recovery without losing committed records", () => {
  const dir = tempDir();
  try {
    const log = new RecordLog(dir, { segmentRecords: 10 });
    log.append({ n: 1 });
    const path = join(dir, "seg-000001.log");
    writeFileSync(path, readFileSync(path, "utf8") + '{"seq":2,"prev":"ab');
    const recovered = new RecordLog(dir, { segmentRecords: 10 });
    assert.equal(recovered.length, 1);
    assert.deepEqual(recovered.get(1), { n: 1 });
    assert.equal(recovered.append({ n: 2 }), 2);
    assert.equal(new RecordLog(dir, { segmentRecords: 10 }).length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a complete JSON record without its terminating newline is treated as an uncommitted tail", () => {
  const dir = tempDir();
  try {
    const log = new RecordLog(dir, { segmentRecords: 10 });
    log.append({ n: 1 });
    const path = join(dir, "seg-000001.log");
    const committed = readFileSync(path, "utf8");
    const entry = JSON.parse(committed.trim());
    writeFileSync(path, committed + JSON.stringify({ ...entry, seq: 2, record: { n: 2 } }));
    const recovered = new RecordLog(dir, { segmentRecords: 10 });
    assert.equal(recovered.length, 1);
    assert.equal(recovered.append({ n: 2 }), 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an incomplete non-final segment is rejected instead of being truncated", () => {
  const dir = tempDir();
  try {
    const log = new RecordLog(dir, { segmentRecords: 1 });
    log.append({ n: 1 });
    log.append({ n: 2 });
    const path = join(dir, "seg-000001.log");
    writeFileSync(path, readFileSync(path, "utf8").trimEnd());
    assert.throws(() => new RecordLog(dir, { segmentRecords: 1 }), { code: "LOG_CORRUPT" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an interior blank line is rejected as log corruption", () => {
  const dir = tempDir();
  try {
    const log = new RecordLog(dir, { segmentRecords: 10 });
    log.append({ n: 1 });
    log.append({ n: 2 });
    const path = join(dir, "seg-000001.log");
    writeFileSync(path, readFileSync(path, "utf8").replace("\n", "\n\n"));
    assert.throws(() => new RecordLog(dir, { segmentRecords: 10 }), { code: "LOG_CORRUPT" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
