import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, openSync, writeSync, fsyncSync, closeSync, renameSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConsensusSafetyStore } from "../node/consensus-safety.js";

async function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "snn-consensus-io-"));
  try { await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

function store(dir, io = null) {
  return new ConsensusSafetyStore({
    dataDir: dir,
    chainId: "consensus-io-test",
    validator: "validator-key",
    ...(io ? { io } : {}),
  });
}

test("consensus safety journal completes valid short writes", async () => {
  await withDir(async (dir) => {
    store(dir).load({ chainHeight: 0, blocks: [], allowInitialize: true });
    const io = {
      openSync,
      fsyncSync,
      closeSync,
      renameSync,
      writeSync(fd, buffer, offset, length) {
        return writeSync(fd, buffer, offset, Math.min(length, 7));
      },
    };
    const journal = store(dir, io);
    journal.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    journal.recordVote(1, 0, "prevote", "a".repeat(64));

    const reopened = store(dir);
    reopened.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    assert.equal(reopened.getVote(1, 0, "prevote"), "a".repeat(64));
  });
});

test("a zero-byte journal write preserves the prior record and removes its temp file", async () => {
  await withDir(async (dir) => {
    store(dir).load({ chainHeight: 0, blocks: [], allowInitialize: true });
    const io = {
      openSync,
      fsyncSync,
      closeSync,
      renameSync() { throw new Error("rename must not run after a zero-byte write"); },
      writeSync() { return 0; },
    };
    const journal = store(dir, io);
    journal.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    assert.throws(
      () => journal.recordVote(1, 0, "prevote", "b".repeat(64)),
      /تعذرت كتابة سجل أمان الإجماع كاملاً/,
    );
    assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith(".tmp")), []);

    const reopened = store(dir);
    reopened.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    assert.equal(reopened.getVote(1, 0, "prevote"), undefined);
  });
});

test("validator fail-stops without signing or gossiping when vote intent persistence fails", async () => {
  const { Consensus } = await import("../chain/consensus.js");
  const { createAccount, toHex } = await import("../js/signing.js");
  const account = await createAccount();
  let stopped = false;
  let gossiped = false;
  const diskError = new Error("simulated durable journal failure");
  const node = {
    genesis: { chainId: "consensus-vote-fail-stop" },
    consensusSafety: {
      getVote() { return undefined; },
      recordVote() { throw diskError; },
    },
    stop() { stopped = true; },
    gossip() { gossiped = true; },
  };
  const consensus = new Consensus({
    node,
    keys: { publicKey: toHex(account.publicKey), privateKeyDer: toHex(account.privateKeyDer) },
    roundMs: 100,
  });
  consensus.height = 1;
  consensus.sent = new Set();

  await assert.rejects(consensus.vote("prevote", 0, "c".repeat(64)), { code: "STORAGE_FAULT" });
  assert.equal(node.storageFault, diskError);
  assert.equal(stopped, true);
  assert.equal(gossiped, false);
  assert.equal(consensus.sent.has("0|prevote"), false);
});


test("SIGKILL during journal write leaves the previous canonical record recoverable", { skip: process.platform === "win32" }, async () => {
  const { spawnSync } = await import("node:child_process");
  await withDir(async (dir) => {
    store(dir).load({ chainHeight: 0, blocks: [], allowInitialize: true });
    const child = `
      import { openSync, writeSync, fsyncSync, closeSync, renameSync } from "node:fs";
      import { ConsensusSafetyStore } from "./node/consensus-safety.js";
      const journal = new ConsensusSafetyStore({
        dataDir: ${JSON.stringify(dir)},
        chainId: "consensus-io-test",
        validator: "validator-key",
        io: {
          openSync, fsyncSync, closeSync, renameSync,
          writeSync(fd, buffer, offset, length) {
            const count = writeSync(fd, buffer, offset, length);
            process.kill(process.pid, "SIGKILL");
            return count;
          },
        },
      });
      journal.load({ chainHeight: 0, blocks: [], allowInitialize: true });
      journal.recordVote(1, 0, "prevote", "${"d".repeat(64)}");
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", child], {
      cwd: process.cwd(), encoding: "utf8",
    });
    assert.equal(result.signal, "SIGKILL");
    const reopened = store(dir);
    reopened.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    assert.equal(reopened.getVote(1, 0, "prevote"), undefined);
  });
});

test("SIGKILL immediately after journal rename recovers the durable vote intent", { skip: process.platform === "win32" }, async () => {
  const { spawnSync } = await import("node:child_process");
  await withDir(async (dir) => {
    store(dir).load({ chainHeight: 0, blocks: [], allowInitialize: true });
    const child = `
      import { openSync, writeSync, fsyncSync, closeSync, renameSync } from "node:fs";
      import { ConsensusSafetyStore } from "./node/consensus-safety.js";
      const journal = new ConsensusSafetyStore({
        dataDir: ${JSON.stringify(dir)},
        chainId: "consensus-io-test",
        validator: "validator-key",
        io: {
          openSync, writeSync, fsyncSync, closeSync,
          renameSync(from, to) {
            renameSync(from, to);
            process.kill(process.pid, "SIGKILL");
          },
        },
      });
      journal.load({ chainHeight: 0, blocks: [], allowInitialize: true });
      journal.recordVote(1, 0, "prevote", "${"e".repeat(64)}");
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", child], {
      cwd: process.cwd(), encoding: "utf8",
    });
    assert.equal(result.signal, "SIGKILL");
    const reopened = store(dir);
    reopened.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    assert.equal(reopened.getVote(1, 0, "prevote"), "e".repeat(64));
  });
});
