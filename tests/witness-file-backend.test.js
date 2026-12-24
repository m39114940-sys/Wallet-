import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync, chownSync, linkSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync,
  symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWitnessFileBackend } from "../node/witness-file-backend.js";

const KEY = "a".repeat(64);

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "snn-witness-store-"));
  return { directory, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

test("a committed record survives a backend restart", { skip: process.platform === "win32" }, async () => {
  const { directory, cleanup } = fixture();
  try {
    const first = createWitnessFileBackend({ directory });
    const result = await first.transact(KEY, () => ({
      nextState: { generation: 1, journalDigest: "b".repeat(64) },
      result: { committed: true },
    }));
    assert.deepEqual(result, { committed: true });
    first.close();

    const second = createWitnessFileBackend({ directory });
    try {
      assert.deepEqual(await second.read(KEY), { generation: 1, journalDigest: "b".repeat(64) });
    } finally {
      second.close();
    }
  } finally {
    cleanup();
  }
});

test("concurrent transactions on one key are serialized", { skip: process.platform === "win32" }, async () => {
  const { directory, cleanup } = fixture();
  const backend = createWitnessFileBackend({ directory });
  try {
    await Promise.all(Array.from({ length: 20 }, () => backend.transact(KEY, (current) => ({
      nextState: { generation: (current?.generation ?? 0) + 1 },
      result: null,
    }))));
    assert.deepEqual(await backend.read(KEY), { generation: 20 });
  } finally {
    backend.close();
    cleanup();
  }
});

test("an absent key reads as null and stray temporary files are ignored", { skip: process.platform === "win32" }, async () => {
  const { directory, cleanup } = fixture();
  const backend = createWitnessFileBackend({ directory });
  try {
    writeFileSync(join(directory, ".tmp-crash-partial"), "{truncated");
    assert.equal(await backend.read(KEY), null);
    const removed = await backend.transact(KEY, () => ({ nextState: null, result: { absent: true } }));
    assert.deepEqual(removed, { absent: true });
    assert.equal(await backend.read(KEY), null);
  } finally {
    backend.close();
    cleanup();
  }
});

test("an unreadable record fails closed instead of reading as absent", { skip: process.platform === "win32" }, async () => {
  const { directory, cleanup } = fixture();
  const backend = createWitnessFileBackend({ directory });
  try {
    writeFileSync(join(directory, KEY + ".json"), "{not json");
    await assert.rejects(() => backend.read(KEY), /WITNESS_BACKEND_STATE_INVALID/);
    await assert.rejects(
      () => backend.transact(KEY, () => ({ nextState: { generation: 1 }, result: null })),
      /WITNESS_BACKEND_STATE_INVALID/,
    );
  } finally {
    backend.close();
    cleanup();
  }
});

test("a record whose envelope digest does not match fails closed", { skip: process.platform === "win32" }, async () => {
  const { directory, cleanup } = fixture();
  const backend = createWitnessFileBackend({ directory });
  try {
    writeFileSync(join(directory, KEY + ".json"), JSON.stringify({
      version: 1, key: KEY, record: { generation: 9 }, digest: "0".repeat(64),
    }));
    await assert.rejects(() => backend.read(KEY), /WITNESS_BACKEND_STATE_INVALID/);
  } finally {
    backend.close();
    cleanup();
  }
});

test("a failing transaction leaves the previous record untouched", { skip: process.platform === "win32" }, async () => {
  const { directory, cleanup } = fixture();
  const backend = createWitnessFileBackend({ directory });
  try {
    await backend.transact(KEY, () => ({ nextState: { generation: 1 }, result: null }));
    await assert.rejects(() => backend.transact(KEY, () => {
      const error = new Error("WITNESS_CAS_CONFLICT");
      error.code = "WITNESS_CAS_CONFLICT";
      throw error;
    }), /WITNESS_CAS_CONFLICT/);
    assert.deepEqual(await backend.read(KEY), { generation: 1 });
  } finally {
    backend.close();
    cleanup();
  }
});

test("one process owns the directory and a stale lock keeps the next start out", { skip: process.platform === "win32" }, async () => {
  const { directory, cleanup } = fixture();
  try {
    const first = createWitnessFileBackend({ directory });
    assert.throws(() => createWitnessFileBackend({ directory }), /WITNESS_BACKEND_LOCKED/);
    first.close();
    const second = createWitnessFileBackend({ directory });
    second.close();
    writeFileSync(join(directory, ".witness.lock"), "4242\n");
    assert.throws(() => createWitnessFileBackend({ directory }), /WITNESS_BACKEND_LOCKED/);
  } finally {
    cleanup();
  }
});

test("close refuses to release the directory lock while a transaction is active", { skip: process.platform === "win32" }, async () => {
  const { directory, cleanup } = fixture();
  const backend = createWitnessFileBackend({ directory });
  let release;
  let markEntered;
  const entered = new Promise((resolve) => { markEntered = resolve; });
  try {
    const pending = backend.transact(KEY, async () => {
      const gate = new Promise((resolve) => { release = resolve; });
      markEntered();
      await gate;
      return { nextState: { generation: 1 }, result: null };
    });
    // Wait for the transaction callback itself, not an assumed number of microtasks.
    await entered;
    assert.throws(() => backend.close(), /WITNESS_BACKEND_BUSY/);
    assert.throws(() => createWitnessFileBackend({ directory }), /WITNESS_BACKEND_LOCKED/);
    release();
    await pending;
    backend.close();
    const reopened = createWitnessFileBackend({ directory });
    reopened.close();
  } finally {
    if (release) release();
    try { backend.close(); } catch { /* transaction cleanup owns the lock until settled */ }
    cleanup();
  }
});

test("configuration, keys, and closed backends are rejected explicitly", { skip: process.platform === "win32" }, async () => {
  const { directory, cleanup } = fixture();
  try {
    assert.throws(() => createWitnessFileBackend({ directory: "relative/path" }), /WITNESS_BACKEND_CONFIGURATION_INVALID/);
    assert.throws(() => createWitnessFileBackend({ directory: join(directory, "missing") }), /WITNESS_BACKEND_CONFIGURATION_INVALID/);
    mkdirSync(join(directory, "nested"));
    const backend = createWitnessFileBackend({ directory });
    await assert.rejects(() => backend.read("not-a-key"), /WITNESS_BACKEND_KEY_INVALID/);
    backend.close();
    await assert.rejects(() => backend.read(KEY), /WITNESS_BACKEND_CLOSED/);
  } finally {
    cleanup();
  }
});

test("a symlinked state directory is rejected", { skip: process.platform === "win32" }, () => {
  const { directory, cleanup } = fixture();
  const realDirectory = join(directory, "real");
  const linkedDirectory = join(directory, "linked");
  try {
    mkdirSync(realDirectory, { mode: 0o700 });
    symlinkSync(realDirectory, linkedDirectory, "dir");
    assert.throws(
      () => createWitnessFileBackend({ directory: linkedDirectory }),
      /WITNESS_BACKEND_CONFIGURATION_INVALID/,
    );
  } finally {
    cleanup();
  }
});

test("a state directory with group or other permissions is rejected", { skip: process.platform === "win32" }, () => {
  const { directory, cleanup } = fixture();
  try {
    chmodSync(directory, 0o755);
    assert.throws(
      () => createWitnessFileBackend({ directory }),
      /WITNESS_BACKEND_CONFIGURATION_INVALID/,
    );
  } finally {
    chmodSync(directory, 0o700);
    cleanup();
  }
});

test("a state directory owned by another user is rejected when chown is available", {
  skip: typeof process.getuid !== "function" || process.getuid() !== 0 ||
    typeof chownSync !== "function" || typeof process.getgid !== "function",
}, () => {
  const { directory, cleanup } = fixture();
  const foreignDirectory = join(directory, "foreign");
  try {
    mkdirSync(foreignDirectory, { mode: 0o700 });
    chownSync(foreignDirectory, process.getuid() + 1, process.getgid());
    assert.notEqual(lstatSync(foreignDirectory).uid, process.getuid());
    assert.throws(
      () => createWitnessFileBackend({ directory: foreignDirectory }),
      /WITNESS_BACKEND_CONFIGURATION_INVALID/,
    );
  } finally {
    cleanup();
  }
});

test("a symlinked record fails closed for reads and transactions", { skip: process.platform === "win32" }, async () => {
  const { directory, cleanup } = fixture();
  const backend = createWitnessFileBackend({ directory });
  try {
    const target = join(directory, "outside-record");
    writeFileSync(target, "not a witness record", { mode: 0o600 });
    symlinkSync(target, join(directory, KEY + ".json"));
    await assert.rejects(() => backend.read(KEY), /WITNESS_BACKEND_STATE_INVALID/);
    await assert.rejects(
      () => backend.transact(KEY, () => ({ nextState: { generation: 1 }, result: null })),
      /WITNESS_BACKEND_STATE_INVALID/,
    );
  } finally {
    backend.close();
    cleanup();
  }
});

test("a hard-linked record fails closed", { skip: process.platform === "win32" }, async () => {
  const { directory, cleanup } = fixture();
  const backend = createWitnessFileBackend({ directory });
  try {
    const record = join(directory, KEY + ".json");
    const alias = join(directory, "record-alias");
    writeFileSync(record, "not a witness record", { mode: 0o600 });
    linkSync(record, alias);
    await assert.rejects(() => backend.read(KEY), /WITNESS_BACKEND_STATE_INVALID/);
  } finally {
    backend.close();
    cleanup();
  }
});

test("replacing the state directory path fails closed and never unlinks a replacement lock", { skip: process.platform === "win32" }, async () => {
  const { directory, cleanup } = fixture();
  const movedDirectory = directory + "-moved";
  const backend = createWitnessFileBackend({ directory });
  try {
    renameSync(directory, movedDirectory);
    mkdirSync(directory, { mode: 0o700 });
    await assert.rejects(() => backend.read(KEY), /WITNESS_BACKEND_DIRECTORY_CHANGED/);
    assert.throws(() => backend.close(), /WITNESS_BACKEND_DIRECTORY_CHANGED/);
    assert.equal(lstatSync(join(movedDirectory, ".witness.lock")).isFile(), true);
    assert.equal(await import("node:fs/promises").then(({ access }) => access(join(directory, ".witness.lock")).then(
      () => true,
      () => false,
    )), false);
  } finally {
    cleanup();
    rmSync(movedDirectory, { recursive: true, force: true });
  }
});
