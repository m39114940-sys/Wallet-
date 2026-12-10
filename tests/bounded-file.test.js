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
      () => readBoundedFileDescriptor(fd, checkedSize, "startup file"),
      /startup file exceeds the size limit/,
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
    assert.equal(readBoundedFileDescriptor(fd, 11, "startup file"), '{"ok":true}');
  } finally {
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
});
