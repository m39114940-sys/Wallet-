import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, closeSync, fstatSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readBoundedFileDescriptor } from "../node/bounded-file.js";

test("bounded descriptor read detects file growth after the initial size check", () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-bounded-read-"));
  const path = join(dir, "startup.json");
  writeFileSync(path, "{}");
  const fd = openSync(path, "r");
  try {
    const checkedSize = fstatSync(fd).size;
    assert.equal(checkedSize, 2);
    appendFileSync(path, " ".repeat(32));
    assert.throws(
      () => readBoundedFileDescriptor(fd, 1024, "startup file", checkedSize),
      /startup file changed size during read/,
    );
  } finally {
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bounded descriptor read accepts content exactly at the configured limit", () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-bounded-read-"));
  const path = join(dir, "startup.json");
  writeFileSync(path, '{"ok":true}');
  const fd = openSync(path, "r");
  try {
    assert.equal(readBoundedFileDescriptor(fd, 11, "startup file", 11), '{"ok":true}');
  } finally {
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bounded descriptor read detects truncation after the initial size check", () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-bounded-read-"));
  const path = join(dir, "startup.json");
  writeFileSync(path, '{"configuration":"original"}');
  const fd = openSync(path, "r");
  try {
    const checkedSize = fstatSync(fd).size;
    writeFileSync(path, "{}");
    assert.throws(
      () => readBoundedFileDescriptor(fd, 1024, "startup file", checkedSize),
      /startup file changed size during read/,
    );
  } finally {
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bounded descriptor read rejects an expected size above the configured ceiling", () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-bounded-read-"));
  const path = join(dir, "startup.json");
  writeFileSync(path, "{}");
  const fd = openSync(path, "r");
  try {
    assert.throws(
      () => readBoundedFileDescriptor(fd, 1, "startup file", 2),
      { name: "TypeError", message: "BOUNDED_FILE_READ_ARGUMENT_INVALID" },
    );
  } finally {
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
});
