// Node block storage in "log" mode. Opt-in: the default "json" mode is covered by the existing node tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, renameSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode, createHttpServer } from "../node/node.js";
import { StorageLock } from "../node/storage-lock.js";
import { StorageLock } from "../node/storage-lock.js";
import { ChainError, voteMessage } from "../chain/core.js";
import { signText } from "../chain/crypto.js";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";
import { createGenesisConfig } from "../chain/core.js";
import { RecordLog } from "../js/record-log.js";

async function genesis() {
  const keys = [];
  for (let i = 0; i < 4; i++) keys.push(await generateValidatorKey());
  return createGenesisConfig({
    chainId: "snn-block-log-test",
    timestamp: Date.now() - 60_000,
    allocations: [],
    validators: keys.map((k) => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE })),
    maxShareBps: 4000,
    rules: "hybrid-v1",
    powTarget: "0000" + "f".repeat(60),
  });
}

async function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "snn-block-log-"));
  try {
    await fn(dir, await genesis());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a fresh log-mode node writes genesis to blocks-log and reopens to the same tip", async () => {
  await withDir(async (dir, g) => {
    const first = new ChainNode({ dataDir: dir, genesis: g, storage: "log" });
    await first.init();
    const competing = new ChainNode({ dataDir: dir, genesis: g, storage: "log" });
    await assert.rejects(() => competing.init(), /قفل تخزين/);
    assert.equal(existsSync(join(dir, "blocks-log")), true);
    assert.equal(new RecordLog(join(dir, "blocks-log")).length, 1);
    await first.close();
    const second = new ChainNode({ dataDir: dir, genesis: g, storage: "log" });
    await second.init();
    assert.equal(second.tip.hash, first.tip.hash);
    assert.equal(second.blocks.length, 1);
    await second.close();
  });
});

test("the default json mode writes chain.json and no block log", async () => {
  await withDir(async (dir, g) => {
    const node = new ChainNode({ dataDir: dir, genesis: g });
    await node.init();
    assert.equal(existsSync(join(dir, "chain.json")), true);
    assert.equal(existsSync(join(dir, "blocks-log")), false);
    await node.close();
    const reopened = new ChainNode({ dataDir: dir, genesis: g });
    await reopened.init();
    assert.equal(reopened.tip.hash, node.tip.hash);
    assert.equal(reopened.blocks.length, node.blocks.length);
  });
});

test("closing a node waits for active peer sync before releasing the storage lock", async () => {
  await withDir(async (dir, g) => {
    const node = new ChainNode({ dataDir: dir, genesis: g });
    await node.init();
    let finishSync;
    let syncFinished = false;
    node.syncInternal = () => new Promise((resolve) => {
      finishSync = () => {
        syncFinished = true;
        resolve({ adopted: false });
      };
    });
    const sync = node.sync("https://peer.invalid");
    await new Promise((resolve) => setImmediate(resolve));
    const closing = node.close();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(existsSync(join(dir, ".snn-node-lock")), true);
    assert.equal(syncFinished, false);
    finishSync();
    await sync;
    await closing;
    assert.equal(syncFinished, true);
    assert.equal(existsSync(join(dir, ".snn-node-lock")), false);
  });
});

test("closing a node drains queued work, releases its lock, and rejects later operations", async () => {
  await withDir(async (dir, g) => {
    const node = new ChainNode({ dataDir: dir, genesis: g });
    await node.init();
    let completed = false;
    const queued = node.run(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      completed = true;
      return "finished";
    });
    await node.close();
    assert.equal(await queued, "finished");
    assert.equal(completed, true);
    assert.equal(existsSync(join(dir, ".snn-node-lock")), false);
    await assert.rejects(() => node.run(async () => "must not run"), /عقدة قيد الإغلاق أو مغلقة/);
    assert.throws(() => node.start(), /عقدة قيد الإغلاق أو مغلقة/);
    await assert.rejects(() => node.init(), /عقدة قيد الإغلاق أو مغلقة/);
    await node.close();
  });
});

test("a failed node initialization releases only its own storage lock", async () => {
  await withDir(async (dir, g) => {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(dir, "chain.json"), "{invalid-json");
    const failed = new ChainNode({ dataDir: dir, genesis: g });
    await assert.rejects(() => failed.init());
    assert.equal(existsSync(join(dir, ".snn-node-lock")), false);
    const retry = new ChainNode({ dataDir: dir, genesis: g });
    await assert.rejects(() => retry.init());
    assert.equal(existsSync(join(dir, ".snn-node-lock")), false);
  });
});

test("default JSON startup refuses a symlinked chain.json", async () => {
  await withDir(async (dir, g) => {
    const node = new ChainNode({ dataDir: dir, genesis: g });
    await node.init();
    await node.close();
    const { renameSync, symlinkSync, readFileSync, lstatSync } = await import("node:fs");
    const chainPath = join(dir, "chain.json");
    const victim = join(dir, "preserved-chain.json");
    renameSync(chainPath, victim);
    symlinkSync(victim, chainPath);
    const before = readFileSync(victim, "utf8");
    const reopened = new ChainNode({ dataDir: dir, genesis: g });
    await assert.rejects(() => reopened.init(), /ملف السلسلة/);
    assert.equal(readFileSync(victim, "utf8"), before);
    assert.equal(lstatSync(chainPath).isSymbolicLink(), true);
  });
});

test("default JSON persistence does not follow a pre-planted predictable temp symlink", async () => {
  await withDir(async (dir, g) => {
    const node = new ChainNode({ dataDir: dir, genesis: g });
    await node.init();
    const { symlinkSync, writeFileSync, readFileSync, lstatSync } = await import("node:fs");
    const victim = join(dir, "unrelated.txt");
    const planted = join(dir, "chain.json.tmp");
    writeFileSync(victim, "preserve-this-file");
    symlinkSync(victim, planted);
    node.persist();
    await node.close();
    assert.equal(readFileSync(victim, "utf8"), "preserve-this-file");
    assert.equal(lstatSync(planted).isSymbolicLink(), true);
    const reopened = new ChainNode({ dataDir: dir, genesis: g });
    await reopened.init();
    assert.equal(reopened.tip.hash, node.tip.hash);
  });
});

test("an existing json chain migrates to the log on the next persist", async () => {
  await withDir(async (dir, g) => {
    const legacy = new ChainNode({ dataDir: dir, genesis: g });
    await legacy.init();
    await legacy.close();
    const migrating = new ChainNode({ dataDir: dir, genesis: g, storage: "log" });
    await migrating.init();
    migrating.persist();
    assert.equal(new RecordLog(join(dir, "blocks-log")).length, migrating.blocks.length);
    assert.equal(migrating.tip.hash, legacy.tip.hash);
  });
});

test("an unknown storage mode is refused", async () => {
  await withDir(async (dir, g) => {
    assert.throws(() => new ChainNode({ dataDir: dir, genesis: g, storage: "sqlite" }), /نوع التخزين/);
  });
});


test("a reorg rewrite refuses to overwrite an existing backup", async () => {
  await withDir(async (dir, g) => {
    const node = new ChainNode({ dataDir: dir, genesis: g, storage: "log" });
    await node.init();
    const logDir = join(dir, "blocks-log");
    const oldDir = `${logDir}.old`;
    const { mkdirSync, writeFileSync, readFileSync } = await import("node:fs");
    mkdirSync(oldDir);
    writeFileSync(join(oldDir, "preserve.txt"), "do-not-delete");
    node.loggedHash = "force-reorg-path";
    assert.throws(() => node.persistLog(), /نسخة احتياطية سابقة/);
    assert.equal(readFileSync(join(oldDir, "preserve.txt"), "utf8"), "do-not-delete");
    assert.equal(new RecordLog(logDir).length, 1);
  });
});

test("recovery keeps a fully verified replacement and removes the obsolete backup", async () => {
  await withDir(async (dir, g) => {
    const node = new ChainNode({ dataDir: dir, genesis: g, storage: "log" });
    await node.init();
    const logDir = join(dir, "blocks-log");
    const oldDir = `${logDir}.old`;
    const { renameSync } = await import("node:fs");
    renameSync(logDir, oldDir);
    // Model a crash after the replacement was installed but before the old backup was removed.
    const replacement = new RecordLog(logDir);
    replacement.append(node.blocks[0]);
    await node.recoverBlockLog();
    assert.equal(new RecordLog(logDir).length, 1);
    assert.equal(existsSync(oldDir), false);
    await node.close();
  });
});

test("recovery restores a verified old log and preserves a corrupt replacement", async () => {
  await withDir(async (dir, g) => {
    const node = new ChainNode({ dataDir: dir, genesis: g, storage: "log" });
    await node.init();
    const logDir = join(dir, "blocks-log");
    const oldDir = `${logDir}.old`;
    const { renameSync, writeFileSync, mkdirSync } = await import("node:fs");
    renameSync(logDir, oldDir);
    mkdirSync(logDir);
    writeFileSync(join(logDir, "seg-000001.log"), "{corrupt}\\n");
    await node.recoverBlockLog();
    assert.equal(new RecordLog(logDir).length, 1);
    assert.equal(existsSync(oldDir), false);
    assert.equal(existsSync(`${logDir}.corrupt`), true);
  });
});

test("recovery refuses to discard either copy when both block logs are corrupt", async () => {
  await withDir(async (dir, g) => {
    const node = new ChainNode({ dataDir: dir, genesis: g, storage: "log" });
    await node.init();
    const logDir = join(dir, "blocks-log");
    const oldDir = `${logDir}.old`;
    const { renameSync, writeFileSync, mkdirSync } = await import("node:fs");
    renameSync(logDir, oldDir);
    mkdirSync(logDir);
    writeFileSync(join(logDir, "seg-000001.log"), "{bad-new}\\n");
    writeFileSync(join(oldDir, "seg-000001.log"), "{bad-old}\\n");
    await assert.rejects(() => node.recoverBlockLog(), /النسختان غير صالحتين/);
    assert.equal(existsSync(logDir), true);
    assert.equal(existsSync(oldDir), true);
  });
});


test("recovery refuses an empty old log instead of treating it as a valid backup", async () => {
  await withDir(async (dir, g) => {
    const node = new ChainNode({ dataDir: dir, genesis: g, storage: "log" });
    await node.init();
    const logDir = join(dir, "blocks-log");
    const oldDir = `${logDir}.old`;
    const { renameSync, rmSync } = await import("node:fs");
    renameSync(logDir, oldDir);
    // Keep the backup directory but remove its genesis segment to model an empty backup.
    rmSync(join(oldDir, "seg-000001.log"));
    await assert.rejects(() => node.recoverBlockLog(), /النسخة القديمة تالفة/);
    assert.equal(existsSync(oldDir), true);
    assert.equal(existsSync(logDir), false);
  });
});

test("recovery validates a lone old log before restoring it", async () => {
  await withDir(async (dir, g) => {
    const node = new ChainNode({ dataDir: dir, genesis: g, storage: "log" });
    await node.init();
    const logDir = join(dir, "blocks-log");
    const oldDir = `${logDir}.old`;
    const { renameSync, writeFileSync } = await import("node:fs");
    renameSync(logDir, oldDir);
    writeFileSync(join(oldDir, "seg-000001.log"), "{bad-old}\\n");
    await assert.rejects(() => node.recoverBlockLog(), /النسخة القديمة تالفة/);
    assert.equal(existsSync(oldDir), true);
    assert.equal(existsSync(logDir), false);
  });
});

test("an interrupted reorg rewrite is recovered: a moved-aside copy comes back, a stray tmp copy is dropped", async () => {
  await withDir(async (dir, g) => {
    const node = new ChainNode({ dataDir: dir, genesis: g, storage: "log" });
    await node.init();
    const logDir = join(dir, "blocks-log");
    // Crash after the old copy was moved aside, before the new one was moved in.
    const { renameSync, mkdirSync } = await import("node:fs");
    renameSync(logDir, `${logDir}.old`);
    mkdirSync(`${logDir}.tmp`);
    await node.recoverBlockLog();
    assert.equal(existsSync(logDir), true);
    assert.equal(existsSync(`${logDir}.old`), false);
    assert.equal(existsSync(`${logDir}.tmp`), false);
    assert.equal(new RecordLog(logDir).length, 1);
  });
});


test("pending equivocation evidence is bounded to one proof per validator", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-evidence-pool-"));
  try {
    const validator = await generateValidatorKey();
    const g = createGenesisConfig({
      chainId: "snn-evidence-pool-test",
      timestamp: Date.now() - 60_000,
      allocations: [],
      validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }],
      maxShareBps: 10_000,
    });
    const node = new ChainNode({ dataDir: dir, genesis: g });
    await node.init();

    const makeEvidence = async (blockA, blockB) => ({
      type: "precommit",
      validator: validator.publicKey,
      height: 1,
      round: 0,
      blockA,
      signatureA: await signText(validator.privateKeyDer, voteMessage(g.chainId, "precommit", 1, 0, blockA)),
      blockB,
      signatureB: await signText(validator.privateKeyDer, voteMessage(g.chainId, "precommit", 1, 0, blockB)),
    });
    const first = await makeEvidence("a".repeat(64), "b".repeat(64));
    const second = await makeEvidence("c".repeat(64), "d".repeat(64));

    assert.deepEqual(await node.receiveEvidence(first), { status: "accepted" });
    assert.deepEqual(await node.receiveEvidence(second), { status: "known" });
    assert.equal(node.evidence.size, 1);
    assert.equal(node.evidenceValidators.size, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP reports local storage failure as unavailable instead of a bad request", async () => {
  const node = {
    status() { throw new ChainError("STORAGE_FAULT", "simulated disk failure"); },
  };
  const server = createHttpServer(node);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/status`);
    const body = await response.json();
    assert.equal(response.status, 503);
    assert.equal(body.code, "STORAGE_FAULT");
  } finally {
    await new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  }
});

test("storage faults cannot be hidden by peer sync or restarted consensus", async () => {
  await withDir(async (dir, g) => {
    const node = new ChainNode({ dataDir: dir, genesis: g });
    await node.init();
    node.storageFault = new Error("simulated disk failure");
    assert.throws(() => node.start(), { code: "STORAGE_FAULT" });
    node.stop();

    node.storageFault = null;
    node.addPeer("https://peer.invalid");
    node.sync = async () => { throw Object.assign(new Error("disk failure"), { code: "STORAGE_FAULT" }); };
    await assert.rejects(node.syncFromPeers(), { code: "STORAGE_FAULT" });
  });
});

test("proposal and vote handlers propagate storage faults from automatic sync", async () => {
  await withDir(async (dir, g) => {
    const node = new ChainNode({ dataDir: dir, genesis: g });
    await node.init();
    node.consensus.onProposal = async () => "behind";
    node.consensus.onVote = async () => "behind";
    node.syncIfDue = async () => {
      node.storageFault = new Error("simulated disk failure");
      throw Object.assign(new Error("storage fault"), { code: "STORAGE_FAULT" });
    };

    await assert.rejects(node.receiveConsensus("proposal", {}, "https://peer.invalid"), { code: "STORAGE_FAULT" });
    node.storageFault = null;
    await assert.rejects(node.receiveConsensus("vote", {}, "https://peer.invalid"), { code: "STORAGE_FAULT" });
  });
});

test("block handlers propagate storage faults from both full and rate-limited sync", async () => {
  await withDir(async (dir, g) => {
    const node = new ChainNode({ dataDir: dir, genesis: g });
    await node.init();
    node.sync = async () => { throw Object.assign(new Error("storage fault"), { code: "STORAGE_FAULT" }); };
    node.syncIfDue = async () => { throw Object.assign(new Error("storage fault"), { code: "STORAGE_FAULT" }); };

    await assert.rejects(
      node.receiveBlock({ height: 0, hash: "conflicting" }, "https://peer.invalid"),
      { code: "STORAGE_FAULT" },
    );
    await assert.rejects(
      node.receiveBlock({ height: 2, hash: "future" }, "https://peer.invalid"),
      { code: "STORAGE_FAULT" },
    );
  });
});

test("a failed block persistence leaves the published chain unchanged and fail-stops the node", async () => {
  for (const storage of ["json", "log"]) {
    await withDir(async (dir, g) => {
      const node = new ChainNode({ dataDir: dir, genesis: g, storage });
      await node.init();
      const originalTip = node.tip;
      const originalState = node.state;
      const originalBlocks = node.blocks;
      let persistedCandidate;
      node.persist = (candidate) => {
        persistedCandidate = candidate;
        throw new Error("simulated disk failure");
      };

      await assert.rejects(
        () => node.commitBlock({ height: originalTip.height + 1, prevHash: originalTip.hash, hash: "test-next-block", txs: [], evmTxs: [], evidence: [] }, { ...originalState }),
        { code: "STORAGE_FAULT" },
      );
      assert.equal(persistedCandidate.length, originalBlocks.length + 1, "the candidate is prepared separately");
      assert.equal(node.blocks, originalBlocks, "candidate blocks are not published on disk failure");
      assert.equal(node.tip, originalTip, "the visible tip remains unchanged");
      assert.equal(node.state, originalState, "the visible ledger state remains unchanged");
      assert.throws(() => node.status(), { code: "STORAGE_FAULT" });
      await assert.rejects(() => node.run(async () => "must not run"), { code: "STORAGE_FAULT" });
    });
  }
});


for (const crashPoint of ["after-old-rename", "after-new-rename"]) {
  test(`a SIGKILL during block-log rewrite recovers safely (${crashPoint})`, async () => {
    await withDir(async (dir, g) => {
      const { writeFileSync, rmSync: removeSync } = await import("node:fs");
      const { spawnSync } = await import("node:child_process");
      const node = new ChainNode({ dataDir: dir, genesis: g, storage: "log" });
      await node.init();
      const expectedTip = node.tip.hash;
      await node.close();

      const genesisPath = join(dir, "test-genesis.json");
      writeFileSync(genesisPath, JSON.stringify(g));
      const nodeModuleUrl = new URL("../node/node.js", import.meta.url).href;
      const childScript = `
        import fs from "node:fs";
        import { syncBuiltinESMExports } from "node:module";
        import { join } from "node:path";
        const dataDir = process.argv[1];
        const genesisPath = process.argv[2];
        const crashPoint = process.argv[3];
        const originalRename = fs.renameSync;
        fs.renameSync = (from, to, ...args) => {
          const result = originalRename(from, to, ...args);
          const oldMoved = from === join(dataDir, "blocks-log") && to === join(dataDir, "blocks-log.old");
          const newInstalled = from === join(dataDir, "blocks-log.tmp") && to === join(dataDir, "blocks-log");
          if ((crashPoint === "after-old-rename" && oldMoved) ||
              (crashPoint === "after-new-rename" && newInstalled)) {
            process.kill(process.pid, "SIGKILL");
          }
          return result;
        };
        syncBuiltinESMExports();
        const { ChainNode } = await import(${JSON.stringify(nodeModuleUrl)});
        const genesis = JSON.parse(fs.readFileSync(genesisPath, "utf8"));
        const node = new ChainNode({ dataDir, genesis, storage: "log" });
        await node.init();
        node.loggedHash = "force-rewrite-for-crash-test";
        node.persistLog(node.blocks);
        process.exit(23);
      `;
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", childScript, dir, genesisPath, crashPoint], {
        cwd: process.cwd(),
        encoding: "utf8",
        stdio: "ignore",
      });
      assert.equal(child.signal, "SIGKILL", `child did not stop at the requested crash point (status=${child.status})`);

      // The child is confirmed dead. Remove only this test's orphaned lock so recovery can run.
      removeSync(join(dir, ".snn-node-lock"), { recursive: true, force: true });
      const recovered = new ChainNode({ dataDir: dir, genesis: g, storage: "log" });
      await recovered.init();
      assert.equal(recovered.tip.hash, expectedTip);
      assert.equal(recovered.blocks.length, 1);
      assert.equal(existsSync(join(dir, "blocks-log.old")), false);
      assert.equal(existsSync(join(dir, "blocks-log.tmp")), false);
      assert.equal(existsSync(join(dir, "blocks-log.corrupt")), false);
      await recovered.close();
    });
  });
}


test("a committed block is not published when the consensus journal update fails", async () => {
  await withDir(async (dir, g) => {
    const node = new ChainNode({ dataDir: dir, genesis: g, storage: "log" });
    await node.init();
    const originalBlocks = node.blocks;
    const originalState = node.state;
    const originalTip = node.tip;
    const diskError = new Error("simulated consensus journal failure");
    let chainPersisted = false;
    node.persist = () => { chainPersisted = true; };
    // Exercise the real persistConsensusTip() error handling, not a stub of that method.
    node.consensusSafety = {
      assertCanCommitChain() {},
      markCommitted() { throw diskError; },
    };

    await assert.rejects(
      () => node.commitBlock({ height: originalTip.height + 1, prevHash: originalTip.hash, hash: "test-next-block", txs: [], evmTxs: [], evidence: [] }, { ...originalState }),
      { code: "STORAGE_FAULT" },
    );
    assert.equal(chainPersisted, true, "the candidate chain was persisted before journal reconciliation");
    assert.equal(node.blocks, originalBlocks, "the candidate chain must not be published");
    assert.equal(node.state, originalState, "the candidate state must not be published");
    assert.equal(node.tip, originalTip, "the visible tip must remain unchanged");
    assert.equal(node.storageFault, diskError, "the original journal I/O error remains available for diagnostics");
    assert.throws(() => node.status(), { code: "STORAGE_FAULT" });
    await node.close();
  });
});


test("a node cannot start after initialization fails because its validator safety journal is missing", async () => {
  await withDir(async (dir, g) => {
    const existing = new ChainNode({ dataDir: dir, genesis: g });
    await existing.init();
    await existing.close();

    const validator = await generateValidatorKey();
    const node = new ChainNode({ dataDir: dir, genesis: g, validator });
    await assert.rejects(() => node.init(), { code: "CONSENSUS_SAFETY_MIGRATION_REQUIRED" });
    assert.equal(node.initialized, false);
    assert.throws(() => node.start(), /قبل اكتمال التهيئة بنجاح/);
    await node.close();
  });
});

 
test("node refuses durable chain writes after its live storage lock is replaced", async () => {
  await withDir(async (dir, g) => {
    const node = new ChainNode({ dataDir: dir, genesis: g });
    await node.init();
    const committedChain = readFileSync(join(dir, "chain.json"), "utf8");
    renameSync(join(dir, ".snn-node-lock"), join(dir, "displaced-node-lock"));
    const replacementLock = new StorageLock(dir);
    replacementLock.acquire();
    try {
      assert.throws(() => node.persist(), /تغير مجلد قفل التخزين/);
      assert.equal(readFileSync(join(dir, "chain.json"), "utf8"), committedChain);
    } finally {
      replacementLock.release();
    }
  });
});

 
test("node refuses durable chain and consensus-safety writes after lock replacement", async () => {
  await withDir(async (dir, g) => {
    const node = new ChainNode({ dataDir: dir, genesis: g });
    await node.init();
    const committedChain = readFileSync(join(dir, "chain.json"), "utf8");
    renameSync(join(dir, ".snn-node-lock"), join(dir, "displaced-node-lock"));
    const replacementLock = new StorageLock(dir);
    replacementLock.acquire();
    try {
      assert.throws(() => node.persist(), /تغير مجلد قفل التخزين/);
      assert.throws(() => node.persistLog(), /تغير مجلد قفل التخزين/);
      node.consensusSafety = { markCommitted() { assert.fail("stale node must not update consensus safety state"); } };
      assert.throws(() => node.persistConsensusTip(node.blocks), /تغير مجلد قفل التخزين/);
      assert.equal(readFileSync(join(dir, "chain.json"), "utf8"), committedChain);
    } finally {
      replacementLock.release();
    }
  });
});
