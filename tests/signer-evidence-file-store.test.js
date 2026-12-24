// The file-backed evidence store must honour the gate's contract across restarts and races.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmod, link, lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm, symlink, writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSigningOnDurableEvidence, startupEvidenceDigest } from "../node/signer-startup-evidence-gate.js";
import { FileEvidenceStore } from "../node/signer-evidence-file-store.js";

const hex = (c) => c.repeat(64);
const scopeOf = (r) => r.chainId + "|" + r.validator + "|" + r.signerInstanceId;

function reconciliation(overrides = {}) {
  return {
    status: "reconciled",
    signingAllowed: true,
    chainId: "snn-test",
    validator: hex("a"),
    signerInstanceId: "signer-1",
    reconciliationDigest: hex("b"),
    signerDigest: hex("c"),
    signerGeneration: 7,
    signerRecordCount: 7,
    witnessHeight: 42,
    ...overrides,
  };
}

function recordFrom(overrides = {}, openedAt = 1_000) {
  const r = reconciliation(overrides);
  return {
    version: 1,
    chainId: r.chainId,
    validator: r.validator,
    signerInstanceId: r.signerInstanceId,
    reconciliationDigest: r.reconciliationDigest,
    signerGeneration: r.signerGeneration,
    signerRecordCount: r.signerRecordCount,
    signerDigest: r.signerDigest,
    witnessHeight: r.witnessHeight,
    openedAt,
  };
}

async function withDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "snn-evidence-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("an empty store has no latest record and accepts the first append", { skip: process.platform === "win32" }, async () => {
  await withDir(async (dir) => {
    const store = new FileEvidenceStore(dir);
    const rec = recordFrom();
    assert.equal(await store.latest(scopeOf(rec)), null);
    await store.appendIfPrior(null, rec);
    assert.deepEqual(await store.latest(scopeOf(rec)), rec);
  });
});

test("appendIfPrior refuses a stale expectation and leaves the file unchanged", { skip: process.platform === "win32" }, async () => {
  await withDir(async (dir) => {
    const store = new FileEvidenceStore(dir);
    const first = recordFrom({}, 1_000);
    await store.appendIfPrior(null, first);
    const second = recordFrom({ signerGeneration: 8, signerRecordCount: 8 }, 2_000);
    await assert.rejects(() => store.appendIfPrior(null, second), (e) => e.code === "PRIOR_MISMATCH");
    assert.deepEqual(await store.latest(scopeOf(first)), first);
    await store.appendIfPrior(startupEvidenceDigest(first), second);
    assert.deepEqual(await store.latest(scopeOf(first)), second);
  });
});

test("records are only appended, and the file keeps every record in order", { skip: process.platform === "win32" }, async () => {
  await withDir(async (dir) => {
    const store = new FileEvidenceStore(dir);
    const first = recordFrom({}, 1_000);
    const second = recordFrom({ signerGeneration: 8, signerRecordCount: 8 }, 2_000);
    await store.appendIfPrior(null, first);
    await store.appendIfPrior(startupEvidenceDigest(first), second);
    const [file] = (await readdir(dir)).filter((f) => f.endsWith(".jsonl"));
    const lines = (await readFile(join(dir, file), "utf8")).trim().split("\n");
    assert.equal(lines.length, 2);
    assert.deepEqual(JSON.parse(lines[0]), first);
    assert.deepEqual(JSON.parse(lines[1]), second);
  });
});

test("a restart on the same verdict resumes without a second record", { skip: process.platform === "win32" }, async () => {
  await withDir(async (dir) => {
    const opened = await openSigningOnDurableEvidence({
      reconciliation: reconciliation(), store: new FileEvidenceStore(dir), now: 1_000,
    });
    assert.equal(opened.resumed, false);
    // A fresh store instance stands in for a restarted process.
    const again = await openSigningOnDurableEvidence({
      reconciliation: reconciliation(), store: new FileEvidenceStore(dir), now: 9_000,
    });
    assert.equal(again.resumed, true);
    assert.equal(again.evidenceDigest, opened.evidenceDigest);
    const [file] = (await readdir(dir)).filter((f) => f.endsWith(".jsonl"));
    assert.equal((await readFile(join(dir, file), "utf8")).trim().split("\n").length, 1);
  });
});

test("a restart with a rolled-back generation is refused against the durable file", { skip: process.platform === "win32" }, async () => {
  await withDir(async (dir) => {
    await openSigningOnDurableEvidence({
      reconciliation: reconciliation({ signerGeneration: 9, signerRecordCount: 9 }),
      store: new FileEvidenceStore(dir),
      now: 1_000,
    });
    await assert.rejects(
      () => openSigningOnDurableEvidence({ reconciliation: reconciliation(), store: new FileEvidenceStore(dir), now: 2_000 }),
      (e) => e.code === "STARTUP_EVIDENCE_ROLLBACK",
    );
  });
});

test("two stores racing on an empty directory: one record, and every loser fails closed", { skip: process.platform === "win32" }, async () => {
  await withDir(async (dir) => {
    const results = await Promise.allSettled([
      openSigningOnDurableEvidence({ reconciliation: reconciliation(), store: new FileEvidenceStore(dir), now: 1_000 }),
      openSigningOnDurableEvidence({ reconciliation: reconciliation(), store: new FileEvidenceStore(dir), now: 1_000 }),
    ]);
    for (const result of results) {
      if (result.status === "rejected") assert.equal(result.reason.code, "STARTUP_EVIDENCE_CONCURRENT_WRITE");
    }
    assert.ok(results.some((r) => r.status === "fulfilled"));
    const [file] = (await readdir(dir)).filter((f) => f.endsWith(".jsonl"));
    assert.equal((await readFile(join(dir, file), "utf8")).trim().split("\n").length, 1);
  });
});

test("a corrupt record in the file fails the read closed", { skip: process.platform === "win32" }, async () => {
  await withDir(async (dir) => {
    const store = new FileEvidenceStore(dir);
    const rec = recordFrom();
    await store.appendIfPrior(null, rec);
    const [file] = (await readdir(dir)).filter((f) => f.endsWith(".jsonl"));
    await writeFile(join(dir, file), "{not json\n");
    await assert.rejects(() => store.latest(scopeOf(rec)), (e) => e.code === "EVIDENCE_STORE_CORRUPT");
    await assert.rejects(
      () => openSigningOnDurableEvidence({ reconciliation: reconciliation(), store: new FileEvidenceStore(dir) }),
      (e) => e.code === "STARTUP_EVIDENCE_READ_FAILED",
    );
  });
});

test("a stale lock file keeps signing closed until an operator clears it", { skip: process.platform === "win32" }, async () => {
  await withDir(async (dir) => {
    const store = new FileEvidenceStore(dir, { lockAttempts: 3, lockDelayMs: 1 });
    const rec = recordFrom();
    const file = join(dir, (await import("node:crypto")).createHash("sha256").update(scopeOf(rec), "utf8").digest("hex") + ".jsonl");
    const lock = await open(file + ".lock", "wx");
    await lock.close();
    await assert.rejects(() => store.appendIfPrior(null, rec), (e) => e.code === "EVIDENCE_STORE_LOCK_BUSY");
    await assert.rejects(
      () => openSigningOnDurableEvidence({ reconciliation: reconciliation(), store }),
      (e) => e.code === "STARTUP_EVIDENCE_WRITE_FAILED",
    );
    await rm(file + ".lock");
    await store.appendIfPrior(null, rec);
    assert.deepEqual(await store.latest(scopeOf(rec)), rec);
  });
});

test("a constructor without a directory is refused", { skip: process.platform === "win32" }, () => {
  assert.throws(() => new FileEvidenceStore(""), (e) => e.code === "EVIDENCE_STORE_DIR_INVALID");
  assert.throws(() => new FileEvidenceStore("relative/path"), (e) => e.code === "EVIDENCE_STORE_DIR_INVALID");
});

async function scopePath(dir, rec) {
  const { createHash } = await import("node:crypto");
  return join(dir, createHash("sha256").update(scopeOf(rec), "utf8").digest("hex") + ".jsonl");
}

test("a symlinked state directory is rejected", { skip: process.platform === "win32" }, async () => {
  await withDir(async (dir) => {
    const real = join(dir, "real");
    await mkdir(real, { mode: 0o700 });
    const alias = join(dir, "alias");
    await symlink(real, alias);
    assert.throws(() => new FileEvidenceStore(alias), (e) => e.code === "EVIDENCE_STORE_DIR_INVALID");
  });
});

test("a state directory with group or other permissions is rejected", { skip: process.platform === "win32" }, async () => {
  await withDir(async (dir) => {
    const state = join(dir, "state");
    await mkdir(state, { mode: 0o755 });
    await chmod(state, 0o755);
    assert.throws(() => new FileEvidenceStore(state), (e) => e.code === "EVIDENCE_STORE_DIR_INVALID");
    await chmod(state, 0o700);
    const store = new FileEvidenceStore(state);
    assert.equal(await store.latest(scopeOf(recordFrom())), null);
  });
});

test("a symlinked record file fails closed for reads and appends", { skip: process.platform === "win32" }, async () => {
  await withDir(async (dir) => {
    const store = new FileEvidenceStore(dir);
    const rec = recordFrom();
    const path = await scopePath(dir, rec);
    const target = join(dir, "outside-record");
    await writeFile(target, "outside\n", { mode: 0o600 });
    await symlink(target, path);
    await assert.rejects(() => store.latest(scopeOf(rec)), (e) => e.code === "EVIDENCE_STORE_STATE_INVALID");
    await assert.rejects(
      () => store.appendIfPrior(null, rec),
      (e) => e.code === "EVIDENCE_STORE_STATE_INVALID",
    );
    assert.equal(await readFile(target, "utf8"), "outside\n");
  });
});

test("a record file with group or other permissions fails closed", { skip: process.platform === "win32" }, async () => {
  await withDir(async (dir) => {
    const store = new FileEvidenceStore(dir);
    const rec = recordFrom();
    await store.appendIfPrior(null, rec);
    const path = await scopePath(dir, rec);
    await chmod(path, 0o644);
    await assert.rejects(() => store.latest(scopeOf(rec)), (e) => e.code === "EVIDENCE_STORE_STATE_INVALID");
    await chmod(path, 0o600);
    assert.deepEqual(await store.latest(scopeOf(rec)), rec);
  });
});

test("a hard-linked record file fails closed", { skip: process.platform === "win32" }, async () => {
  await withDir(async (dir) => {
    const store = new FileEvidenceStore(dir);
    const rec = recordFrom();
    await store.appendIfPrior(null, rec);
    const path = await scopePath(dir, rec);
    await link(path, join(dir, "record-alias"));
    await assert.rejects(() => store.latest(scopeOf(rec)), (e) => e.code === "EVIDENCE_STORE_STATE_INVALID");
  });
});

test("replacing the state directory path fails closed", { skip: process.platform === "win32" }, async () => {
  await withDir(async (dir) => {
    const store = new FileEvidenceStore(dir);
    const moved = dir + "-moved";
    try {
      await rename(dir, moved);
      await mkdir(dir, { mode: 0o700 });
      const rec = recordFrom();
      await assert.rejects(
        () => store.latest(scopeOf(rec)),
        (e) => e.code === "EVIDENCE_STORE_DIRECTORY_CHANGED",
      );
      await assert.rejects(
        () => store.appendIfPrior(null, rec),
        (e) => e.code === "EVIDENCE_STORE_DIRECTORY_CHANGED",
      );
      assert.deepEqual(await readdir(dir), []);
      assert.equal((await lstat(moved)).isDirectory(), true);
    } finally {
      await rm(moved, { recursive: true, force: true });
    }
  });
});
