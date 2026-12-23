import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recoverChainStorage } from "../node/chain-recovery.js";
import { StorageLock } from "../node/storage-lock.js";
import { RecordLog } from "../js/record-log.js";

function tempDir() {
  return mkdtempSync(join(tmpdir(), "snn-rec-"));
}

test("corrupt chain.json with valid .bak restores", () => {
  const dir = tempDir();
  try {
    const lock = new StorageLock(dir);
    lock.acquire();
    const good = JSON.stringify({ blocks: [{ height: 0, hash: "g" }] });
    writeFileSync(join(dir, "chain.json.bak"), good, "utf8");
    writeFileSync(join(dir, "chain.json"), "{ not json", "utf8");
    recoverChainStorage(dir, { storageLock: lock, log: () => {} });
    const restored = readFileSync(join(dir, "chain.json"), "utf8");
    assert.equal(restored, good);
    lock.token = null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("corrupt chain.json without .bak throws CHAIN_STORAGE_CORRUPT", () => {
  const dir = tempDir();
  try {
    const lock = new StorageLock(dir);
    lock.acquire();
    writeFileSync(join(dir, "chain.json"), "{ not json", "utf8");
    assert.throws(() => recoverChainStorage(dir, { storageLock: lock, log: () => {} }), (err) => err && err.code === "CHAIN_STORAGE_CORRUPT");
    lock.token = null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("truncated final line in RecordLog leaves prior records intact", () => {
  const dir = tempDir();
  try {
    const logDir = join(dir, "blocks-log");
    mkdirSync(logDir, { recursive: true });
    const rl = new RecordLog(logDir, { segmentRecords: 10 });
    rl.append({ height: 1 });
    rl.append({ height: 2 });
    // append torn tail
    appendFileSync(join(logDir, "seg-000001.log"), '{"seq":3,"prev":"x","record":{"height":3},"hash":"y"\n'.slice(0, 20));
    recoverChainStorage(dir, { storageLock: new StorageLock(dir), log: () => {} });
    const reopened = new RecordLog(logDir);
    assert.equal(reopened.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("idempotent: double recovery same result", () => {
  const dir = tempDir();
  try {
    const lock = new StorageLock(dir);
    lock.acquire();
    const good = JSON.stringify({ blocks: [{ height: 0, hash: "g" }] });
    writeFileSync(join(dir, "chain.json.bak"), good, "utf8");
    writeFileSync(join(dir, "chain.json"), "{ bad", "utf8");
    recoverChainStorage(dir, { storageLock: lock, log: () => {} });
    const first = readFileSync(join(dir, "chain.json"), "utf8");
    recoverChainStorage(dir, { storageLock: lock, log: () => {} });
    const second = readFileSync(join(dir, "chain.json"), "utf8");
    assert.equal(first, second);
    lock.token = null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("valid chain.json untouched", () => {
  const dir = tempDir();
  try {
    const lock = new StorageLock(dir);
    lock.acquire();
    const good = JSON.stringify({ blocks: [{ height: 0, hash: "g" }] });
    writeFileSync(join(dir, "chain.json"), good, "utf8");
    recoverChainStorage(dir, { storageLock: lock, log: () => {} });
    assert.equal(readFileSync(join(dir, "chain.json"), "utf8"), good);
    lock.token = null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
