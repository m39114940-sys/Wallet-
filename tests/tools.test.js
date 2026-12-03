// Network initialization must never overwrite an existing Genesis or validator key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initNetwork } from "../node/tools.js";

function tempDir() {
  return mkdtempSync(join(tmpdir(), "snn-tools-"));
}

test("initNetwork refuses to overwrite an existing Genesis file", async () => {
  const dir = tempDir();
  try {
    const path = join(dir, "genesis.json");
    writeFileSync(path, '{"existing":true}');
    await assert.rejects(initNetwork(dir, "replacement-chain", [], { count: 1 }), /Refusing to overwrite existing network file/);
    assert.equal(readFileSync(path, "utf8"), '{"existing":true}');
    assert.equal(readFileSync(join(dir, "genesis.json"), "utf8"), '{"existing":true}');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("initNetwork refuses a pre-existing validator key and does not follow its symlink", async () => {
  const dir = tempDir();
  const outside = join(dir, "..", `snn-tools-outside-${process.pid}`);
  try {
    writeFileSync(outside, "do not modify");
    symlinkSync(outside, join(dir, "validator-1.json"));
    await assert.rejects(initNetwork(dir, "replacement-chain", [], { count: 1 }), /Refusing to overwrite existing network file/);
    assert.equal(readFileSync(outside, "utf8"), "do not modify");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { force: true });
  }
});
