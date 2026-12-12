import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, openSync, writeSync, closeSync, fsyncSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConsensusSafetyStore, MAX_CONSENSUS_SAFETY_JOURNAL_BYTES } from "../node/consensus-safety.js";
import { proposalMessage } from "../chain/core.js";

async function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "snn-consensus-safety-"));
  try { await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("validator vote intent survives restart and permits only an identical re-sign", async () => {
  await withDir(async (dir) => {
    const first = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-test", validator: "validator-key" });
    first.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    first.beginHeight(1);
    first.recordVote(1, 0, "prevote", "a".repeat(64));

    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-test", validator: "validator-key" });
    reopened.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    const state = reopened.beginHeight(1);
    assert.equal(state.votes["0|prevote"], "a".repeat(64));
    assert.doesNotThrow(() => reopened.recordVote(1, 0, "prevote", "a".repeat(64)));
    assert.throws(
      () => reopened.recordVote(1, 0, "prevote", "b".repeat(64)),
      { code: "CONSENSUS_DOUBLE_SIGN_BLOCKED" },
    );
  });
});

test("consensus lock survives restart", async () => {
  await withDir(async (dir) => {
    const first = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-lock", validator: "validator-key" });
    first.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    first.beginHeight(1);
    const block = { height: 1, hash: "c".repeat(64), txs: [] };
    const polka = [{ validator: "validator-key", signature: "signed-polka" }];
    first.setLock(1, 2, block, polka);

    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-lock", validator: "validator-key" });
    reopened.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    assert.deepEqual(reopened.beginHeight(1).lock, {
      round: 2, hash: "c".repeat(64), block, polka,
    });
  });
});

test("durable lock snapshots are isolated from caller-owned nested mutations", async () => {
  await withDir(async (dir) => {
    const store = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-lock-aliases", validator: "validator-key" });
    store.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    const block = { height: 1, hash: "a".repeat(64), txs: [{ from: "alice", to: "bob", amount: "5" }] };
    const polka = [{ validator: "validator-key", signature: "verified-polka" }];
    store.setLock(1, 0, block, polka);

    block.txs[0].amount = "999";
    block.txs.push({ from: "mallory", to: "eve", amount: "1" });
    polka[0].signature = "forged";
    polka.push({ validator: "attacker", signature: "forged" });

    assert.equal(store.state.lock.block.txs[0].amount, "5");
    assert.equal(store.state.lock.block.txs.length, 1);
    assert.equal(store.state.lock.polka[0].signature, "verified-polka");
    assert.equal(store.state.lock.polka.length, 1);

    const snapshot = store.snapshot();
    snapshot.lock.block.txs[0].amount = "snapshot-tamper";
    snapshot.lock.polka[0].signature = "snapshot-forgery";
    snapshot.lock.block.txs.push({ from: "mallory", to: "eve", amount: "2" });
    snapshot.lock.polka.push({ validator: "attacker", signature: "forged" });

    assert.equal(store.state.lock.block.txs[0].amount, "5");
    assert.equal(store.state.lock.block.txs.length, 1);
    assert.equal(store.state.lock.polka[0].signature, "verified-polka");
    assert.equal(store.state.lock.polka.length, 1);

    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-lock-aliases", validator: "validator-key" });
    reopened.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    assert.equal(reopened.state.lock.block.txs[0].amount, "5");
    assert.equal(reopened.state.lock.polka[0].signature, "verified-polka");
  });
});

test("a synced commit cannot overwrite a conflicting durable lock at the same height", async () => {
  await withDir(async (dir) => {
    const store = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-sync-lock", validator: "validator-key" });
    store.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    store.beginHeight(1);
    const locked = { height: 1, hash: "a".repeat(64), txs: [] };
    store.setLock(1, 0, locked, [{ validator: "validator-key", signature: "verified-polka" }]);

    const conflicting = [{ hash: "genesis" }, { height: 1, hash: "b".repeat(64) }];
    assert.throws(() => store.assertCanCommitChain(conflicting), { code: "CONSENSUS_LOCK_CONFLICT" });
    assert.throws(() => store.markCommitted(1, locked.hash), { code: "CONSENSUS_LOCK_CONFLICT" });
    assert.throws(() => store.markCommitted(1, locked.hash, []), { code: "CONSENSUS_LOCK_CONFLICT" });
    assert.throws(() => store.markCommitted(1, locked.hash, [{ hash: "genesis" }]), { code: "CONSENSUS_LOCK_CONFLICT" });
    assert.throws(() => store.markCommitted(1, conflicting[1].hash, conflicting), { code: "CONSENSUS_LOCK_CONFLICT" });
    assert.equal(store.state.committedHeight, 0);
    assert.equal(store.state.lock.hash, locked.hash);

    const matching = [{ hash: "genesis" }, locked];
    store.assertCanCommitChain(matching);
    store.markCommitted(1, locked.hash, matching);
    assert.equal(store.state.committedHeight, 1);
    assert.equal(store.state.committedHash, locked.hash);
  });
});

test("a longer synced chain is checked against the lock height before advancing the journal", async () => {
  await withDir(async (dir) => {
    const store = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-sync-lock-ahead", validator: "validator-key" });
    store.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    store.beginHeight(1);
    store.setLock(1, 0, { height: 1, hash: "a".repeat(64), txs: [] }, [{ validator: "validator-key", signature: "verified-polka" }]);

    const conflictingLongerChain = [
      { hash: "genesis" },
      { height: 1, hash: "b".repeat(64) },
      { height: 2, hash: "c".repeat(64) },
    ];
    assert.throws(() => store.markCommitted(2, conflictingLongerChain[2].hash, conflictingLongerChain), {
      code: "CONSENSUS_LOCK_CONFLICT",
    });
    assert.equal(store.state.height, 1);
    assert.equal(store.state.lock.hash, "a".repeat(64));
    assert.equal(store.state.committedHeight, 0);
  });
});

test("startup rejects a replayed chain that conflicts with a durable lock", async () => {
  await withDir(async (dir) => {
    const first = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-startup-lock-conflict", validator: "validator-key" });
    first.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    first.beginHeight(1);
    const locked = { height: 1, hash: "a".repeat(64), txs: [] };
    first.setLock(1, 2, locked, [{ validator: "validator-key", signature: "verified-polka" }]);

    const conflicting = [
      { hash: "genesis" },
      { height: 1, hash: "b".repeat(64) },
      { height: 2, hash: "c".repeat(64) },
    ];
    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-startup-lock-conflict", validator: "validator-key" });
    assert.throws(
      () => reopened.load({ chainHeight: 2, blocks: conflicting }),
      { code: "CONSENSUS_LOCK_CONFLICT" },
    );
    assert.equal(reopened.state, null, "a rejected startup journal must not be published to the store");

    const matching = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-startup-lock-conflict", validator: "validator-key" });
    assert.doesNotThrow(() => matching.load({
      chainHeight: 2,
      blocks: [{ hash: "genesis" }, locked, { height: 2, hash: "c".repeat(64) }],
    }));
  });
});

test("a committed height marker detects rollback to an older chain", async () => {
  await withDir(async (dir) => {
    const first = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-rollback", validator: "validator-key" });
    first.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    first.beginHeight(1);
    first.markCommitted(1, "d".repeat(64));

    const validBlocks = [{ hash: "genesis" }, { hash: "d".repeat(64) }];
    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-rollback", validator: "validator-key" });
    reopened.load({ chainHeight: 1, blocks: validBlocks });
    assert.throws(
      () => new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-rollback", validator: "validator-key" }).load({ chainHeight: 0, blocks: [], allowInitialize: true }),
      { code: "CONSENSUS_SAFETY_ROLLBACK" },
    );
    assert.throws(() => reopened.beginHeight(0), { code: "CONSENSUS_SAFETY_ROLLBACK" });
  });
});

test("a replay-verified chain ahead of the journal is safely reconciled after a crash", async () => {
  await withDir(async (dir) => {
    const first = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-reconcile", validator: "validator-key" });
    first.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    first.beginHeight(1);

    const chain = [
      { hash: "genesis" },
      { hash: "a".repeat(64) },
      { hash: "b".repeat(64) },
    ];
    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-reconcile", validator: "validator-key" });
    reopened.load({ chainHeight: 2, blocks: chain });
    reopened.markCommitted(2, chain[2].hash);
    assert.equal(reopened.state.committedHeight, 2);
    assert.equal(reopened.state.committedHash, chain[2].hash);
    assert.equal(reopened.state.height, 2);
  });
});

test("a journal more than one height ahead of the replayed chain is rejected", async () => {
  await withDir(async (dir) => {
    const first = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-ahead", validator: "validator-key" });
    first.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    first.beginHeight(1);
    first.beginHeight(2);
    first.beginHeight(3);
    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-ahead", validator: "validator-key" });
    assert.throws(
      () => reopened.load({ chainHeight: 0, blocks: [], allowInitialize: true }),
      { code: "CONSENSUS_SAFETY_ROLLBACK" },
    );
  });
});

test("a missing journal on an existing genesis data directory is not silently recreated", async () => {
  await withDir(async (dir) => {
    const store = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-missing", validator: "validator-key" });
    assert.throws(
      () => store.load({ chainHeight: 0, blocks: [] }),
      { code: "CONSENSUS_SAFETY_MIGRATION_REQUIRED" },
    );
  });
});

test("an existing validator chain without a journal requires explicit migration", async () => {
  await withDir(async (dir) => {
    const store = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-migration", validator: "validator-key" });
    assert.throws(
      () => store.load({ chainHeight: 8, blocks: [] }),
      { code: "CONSENSUS_SAFETY_MIGRATION_REQUIRED" },
    );
  });
});

test("consensus safety journal rejects duplicate JSON keys and non-canonical encodings", async () => {
  await withDir(async (dir) => {
    const store = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-canonical-json", validator: "validator-key" });
    store.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    const journal = join(dir, "consensus-safety.json");
    const canonical = readFileSync(journal, "utf8");

    writeFileSync(journal, canonical.replace('"version":2,', '"version":2,"version":2,'));
    const duplicate = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-canonical-json", validator: "validator-key" });
    assert.throws(() => duplicate.load({ chainHeight: 0, blocks: [], allowInitialize: true }), {
      code: "CONSENSUS_SAFETY_JOURNAL_CORRUPT",
    });

    writeFileSync(journal, ` ${canonical}`);
    const nonCanonical = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-canonical-json", validator: "validator-key" });
    assert.throws(() => nonCanonical.load({ chainHeight: 0, blocks: [], allowInitialize: true }), {
      code: "CONSENSUS_SAFETY_JOURNAL_CORRUPT",
    });
  });
});

test("consensus safety journal rejects oversized reads before parsing and oversized writes before replacement", async () => {
  await withDir(async (dir) => {
    const store = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-size-bound", validator: "validator-key" });
    store.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    const journal = join(dir, "consensus-safety.json");
    const original = readFileSync(journal, "utf8");

    writeFileSync(journal, " ".repeat(MAX_CONSENSUS_SAFETY_JOURNAL_BYTES + 1));
    const oversized = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-size-bound", validator: "validator-key" });
    assert.throws(() => oversized.load({ chainHeight: 0, blocks: [], allowInitialize: true }), {
      code: "CONSENSUS_SAFETY_JOURNAL_SIZE_LIMIT",
    });
    assert.equal(oversized.state, null, "oversized input must not publish partially trusted state");

    writeFileSync(journal, original);
    const before = readFileSync(journal, "utf8");
    assert.throws(() => store.persist({
      ...store.state,
      lock: {
        round: 0,
        hash: "a".repeat(64),
        block: { payload: "x".repeat(MAX_CONSENSUS_SAFETY_JOURNAL_BYTES) },
        polka: [],
      },
    }), { code: "CONSENSUS_SAFETY_JOURNAL_SIZE_LIMIT" });
    assert.equal(readFileSync(journal, "utf8"), before, "oversized state must not replace the durable journal");
    assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith(".tmp")), []);
  });
});

test("journal identity mismatch and symlink files are rejected", async () => {
  await withDir(async (dir) => {
    const first = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-identity", validator: "validator-key" });
    first.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    const wrong = new ConsensusSafetyStore({ dataDir: dir, chainId: "other-chain", validator: "validator-key" });
    assert.throws(() => wrong.load({ chainHeight: 0, blocks: [], allowInitialize: true }), /غير صالح/);

    const journal = join(dir, "consensus-safety.json");
    const real = join(dir, "real-journal.json");
    renameSync(journal, real);
    symlinkSync(real, journal);
    const linked = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-identity", validator: "validator-key" });
    assert.throws(() => linked.load({ chainHeight: 0, blocks: [], allowInitialize: true }), /ملف أمان الإجماع/);
  });
});


test("persisted polka verification requires valid unique active validator signatures and quorum", async () => {
  const { Consensus } = await import("../chain/consensus.js");
  const { createAccount, toHex } = await import("../js/signing.js");
  const { signText } = await import("../chain/crypto.js");
  const { voteMessage } = await import("../chain/core.js");

  const chainId = "safety-polka";
  const height = 7;
  const round = 2;
  const accounts = await Promise.all([createAccount(), createAccount(), createAccount(), createAccount()]);
  const validators = accounts.map((account) => toHex(account.publicKey));
  const consensus = new Consensus({ node: { genesis: { chainId } }, keys: null, roundMs: 100 });
  consensus.height = height;
  consensus.vset = {
    weights: new Map(validators.slice(0, 3).map((key) => [key, 1n])),
    total: 3n,
  };
  const message = voteMessage(chainId, "prevote", height, round, "a".repeat(64));
  const signatures = await Promise.all(accounts.slice(0, 3).map(async (account, index) => ({
    validator: validators[index],
    signature: await signText(toHex(account.privateKeyDer), message),
  })));

  await assert.doesNotReject(consensus.verifyPolka("a".repeat(64), round, signatures));
  await assert.rejects(consensus.verifyPolka("a".repeat(64), round, signatures.slice(0, 2)), { code: "BAD_POLKA" });
  await assert.rejects(consensus.verifyPolka("a".repeat(64), round, [signatures[0], signatures[0], signatures[2]]), { code: "BAD_POLKA" });
  await assert.rejects(consensus.verifyPolka("a".repeat(64), round, [
    ...signatures.slice(0, 2),
    { validator: validators[3], signature: signatures[2].signature },
  ]), { code: "BAD_POLKA" });
  await assert.rejects(consensus.verifyPolka("a".repeat(64), round, [
    ...signatures.slice(0, 2),
    { validator: validators[2], signature: "00".repeat(64) },
  ]), { code: "BAD_POLKA" });
});

test("a restored lock with a forged polka is rejected before the validator signs or gossips a proposal", async () => {
  const { Consensus } = await import("../chain/consensus.js");
  const { createAccount, toHex } = await import("../js/signing.js");

  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const chainId = "safety-restored-lock";
  let gossiped = false;
  const consensus = new Consensus({
    node: {
      genesis: { chainId },
      gossip: () => { gossiped = true; },
    },
    keys: { publicKey, privateKeyDer: toHex(account.privateKeyDer) },
    roundMs: 100,
  });
  consensus.height = 1;
  consensus.round = 3;
  consensus.vset = { weights: new Map([[publicKey, 1n]]), total: 1n };
  consensus.proposed = new Set();
  consensus.valid = {
    round: 2,
    block: { height: 1, hash: "e".repeat(64), timestamp: 1, txs: [] },
    polka: [{ validator: publicKey, signature: "00".repeat(64) }],
  };

  await assert.rejects(consensus.propose(), { code: "BAD_POLKA" });
  assert.equal(gossiped, false, "an invalid persisted proof must not publish a proposal");
  assert.deepEqual([...consensus.proposed], [3], "the failed round remains marked and cannot repeatedly attempt signing");
});

test("a file-fsync failure never publishes a vote intent and restart remains safe", async () => {
  await withDir(async (dir) => {
    const initial = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-fsync-file", validator: "validator-key" });
    initial.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    const io = {
      openSync, writeSync, closeSync, renameSync,
      fsyncSync() { throw new Error("simulated file fsync failure"); },
    };
    const first = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-fsync-file", validator: "validator-key", io });
    first.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    assert.throws(() => first.recordVote(1, 0, "prevote", "a".repeat(64)), /simulated file fsync failure/);
    assert.equal(first.getVote(1, 0, "prevote"), undefined, "failed file fsync must not publish an in-memory vote intent");

    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-fsync-file", validator: "validator-key" });
    reopened.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    assert.equal(reopened.getVote(1, 0, "prevote"), undefined);
  });
});

test("a directory-fsync failure after rename leaves a replayable vote intent", async () => {
  await withDir(async (dir) => {
    const initial = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-fsync-dir", validator: "validator-key" });
    initial.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    let syncCount = 0;
    const io = {
      openSync, writeSync, closeSync, renameSync,
      fsyncSync(fd) {
        syncCount++;
        if (syncCount === 2) throw new Error("simulated directory fsync failure");
        return fsyncSync(fd);
      },
    };
    const first = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-fsync-dir", validator: "validator-key", io });
    first.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    assert.throws(() => first.recordVote(1, 0, "prevote", "b".repeat(64)), /simulated directory fsync failure/);
    assert.equal(first.getVote(1, 0, "prevote"), undefined, "failed directory fsync must not publish uncertain state in memory");

    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-fsync-dir", validator: "validator-key" });
    reopened.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    assert.equal(reopened.getVote(1, 0, "prevote"), "b".repeat(64));
    assert.throws(
      () => reopened.recordVote(1, 0, "prevote", "c".repeat(64)),
      { code: "CONSENSUS_DOUBLE_SIGN_BLOCKED" },
    );
  });
});

test("a failed durable height advance fail-stops the validator before consensus proceeds", async () => {
  const { Consensus } = await import("../chain/consensus.js");
  const diskError = new Error("simulated journal write failure");
  let stopped = false;
  const node = {
    genesis: { chainId: "safety-height-failure", maxShareBps: 10000 },
    tip: { height: 0 },
    consensusSafety: { beginHeight() { throw diskError; } },
    stop() { stopped = true; },
  };
  const consensus = new Consensus({ node, keys: null, roundMs: 100 });
  assert.throws(() => consensus.ensureHeight(), { code: "STORAGE_FAULT" });
  assert.equal(node.storageFault, diskError);
  assert.equal(stopped, true);
  assert.equal(consensus.height, null, "consensus must not advance after the journal write fails");
});

test("a failed journal rename preserves the prior journal and cleans the temporary file", async () => {
  await withDir(async (dir) => {
    const initial = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-rename-failure", validator: "validator-key" });
    initial.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    const io = {
      openSync, writeSync, closeSync, fsyncSync,
      renameSync() { throw new Error("simulated rename failure"); },
    };
    const failing = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-rename-failure", validator: "validator-key", io });
    failing.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    assert.throws(() => failing.recordVote(1, 0, "prevote", "f".repeat(64)), /simulated rename failure/);
    assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith(".tmp")), []);

    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-rename-failure", validator: "validator-key" });
    reopened.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    assert.equal(reopened.getVote(1, 0, "prevote"), undefined);
  });
});


test("safety journal rejects malformed vote and committed hashes before persistence", async () => {
  await withDir(async (dir) => {
    const store = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-hash-format", validator: "validator-key" });
    store.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    store.beginHeight(1);

    assert.throws(() => store.recordVote(1, 0, "prevote", "not-a-hash"), /نية التصويت غير صالحة/);
    assert.throws(() => store.markCommitted(1, "not-a-hash"), { code: "CONSENSUS_SAFETY_ROLLBACK" });
    assert.equal(store.getVote(1, 0, "prevote"), undefined);
    assert.equal(store.state.committedHeight, 0);

    store.recordVote(1, 0, "prevote", "nil");
    store.recordVote(1, 0, "precommit", "a".repeat(64));
    store.markCommitted(1, "b".repeat(64));

    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-hash-format", validator: "validator-key" });
    reopened.load({ chainHeight: 1, blocks: [{ hash: "genesis" }, { hash: "b".repeat(64) }] });
    assert.equal(reopened.getVote(1, 0, "prevote"), "nil");
    assert.equal(reopened.getVote(1, 0, "precommit"), "a".repeat(64));
  });
});

test("a lock with a malformed block hash is rejected before it is persisted", async () => {
  await withDir(async (dir) => {
    const store = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-lock-hash", validator: "validator-key" });
    store.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    store.beginHeight(1);
    const polka = [{ validator: "validator-key", signature: "signed-polka" }];
    for (const hash of ["not-hex", "C".repeat(64), "a".repeat(63), "a".repeat(65)]) {
      const block = { height: 1, hash, txs: [] };
      assert.throws(() => store.setLock(1, 2, block, polka), /قفل الإجماع/);
    }
    assert.equal(store.state.lock, null);

    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-lock-hash", validator: "validator-key" });
    reopened.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    assert.equal(reopened.beginHeight(1).lock, null);
  });
});


test("a restored valid lock is re-proposed with its verified polka after restart and an empty mempool", async () => {
  const { Consensus } = await import("../chain/consensus.js");
  const { signText } = await import("../chain/crypto.js");
  const { buildBlock, createGenesisConfig, genesisBlock, genesisState, voteMessage } = await import("../chain/core.js");
  const { createAccount, toHex } = await import("../js/signing.js");
  const { proposerFor } = await import("../chain/weights.js");

  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const privateKeyDer = toHex(account.privateKeyDer);
  const chainId = "safety-restored-valid";
  const genesis = createGenesisConfig({
    chainId,
    timestamp: Date.now() - 1000,
    allocations: [],
    validators: [{ publicKey, stake: "1000000" }],
    maxShareBps: 10_000,
  });
  const parent = genesisBlock(genesis);
  const block = buildBlock({
    height: 1,
    timestamp: Date.now(),
    prevHash: parent.hash,
    txs: [],
  });
  const polka = [{
    validator: publicKey,
    signature: await signText(privateKeyDer, voteMessage(chainId, "prevote", 1, 0, block.hash)),
  }];
  let proposed = null;
  const node = {
    genesis,
    tip: parent,
    blocks: [parent],
    state: genesisState(genesis),
    consensusSafety: {
      beginHeight(height) {
        assert.equal(height, 1);
        return { votes: {}, lock: { round: 0, hash: block.hash, block, polka } };
      },
    },
    hasPendingWork: () => false,
    gossip: () => {},
  };
  const consensus = new Consensus({
    node,
    keys: { publicKey, privateKeyDer },
    roundMs: 60_000,
  });
  consensus.onProposal = async (proposal) => {
    proposed = proposal;
    return "new";
  };
  consensus.step = async () => {};

  assert.equal(proposerFor(new Map([[publicKey, 1n]]), 1, 1), publicKey);
  await consensus.tick();

  assert.ok(proposed, "restored locked value should be proposed despite an empty mempool");
  assert.equal(proposed.block.hash, block.hash);
  assert.equal(proposed.polkaRound, 0);
  assert.deepEqual(proposed.polka, polka);
  assert.equal(proposed.round, 1);
});


test("failed journal mutations leave the in-memory snapshot unchanged", async () => {
  const cases = [
    {
      name: "height advance",
      prepare: (store) => store.beginHeight(2),
      setup: (store) => store.beginHeight(1),
    },
    {
      name: "vote intent",
      prepare: (store) => store.recordVote(1, 0, "prevote", "a".repeat(64)),
      setup: (store) => store.beginHeight(1),
    },
    {
      name: "consensus lock",
      prepare: (store) => store.setLock(1, 0, { height: 1, hash: "b".repeat(64), txs: [] }, []),
      setup: (store) => store.beginHeight(1),
    },
    {
      name: "commit marker",
      prepare: (store) => store.markCommitted(1, "c".repeat(64)),
      setup: (store) => store.beginHeight(1),
    },
  ];

  for (const scenario of cases) {
    await withDir(async (dir) => {
      const original = new ConsensusSafetyStore({ dataDir: dir, chainId: `atomic-${scenario.name}`, validator: "validator-key" });
      original.load({ chainHeight: 0, blocks: [], allowInitialize: true });
      scenario.setup(original);

      const io = {
        openSync, writeSync, closeSync, renameSync,
        fsyncSync() { throw new Error("simulated atomic-state fsync failure"); },
      };
      const failing = new ConsensusSafetyStore({
        dataDir: dir,
        chainId: `atomic-${scenario.name}`,
        validator: "validator-key",
        io,
      });
      failing.load({ chainHeight: 0, blocks: [], allowInitialize: true });
      const before = structuredClone(failing.state);

      assert.throws(() => scenario.prepare(failing), /simulated atomic-state fsync failure/, scenario.name);
      assert.deepEqual(failing.state, before, `${scenario.name}: failed persistence must not mutate the live snapshot`);

      const reopened = new ConsensusSafetyStore({
        dataDir: dir,
        chainId: `atomic-${scenario.name}`,
        validator: "validator-key",
      });
      reopened.load({ chainHeight: 0, blocks: [], allowInitialize: true });
      assert.deepEqual(reopened.state, before, `${scenario.name}: failed file fsync must preserve the prior journal`);
    });
  }
});

test("a committed-height hash mismatch rejects a different replayed checkpoint", async () => {
  await withDir(async (dir) => {
    const first = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-checkpoint-hash", validator: "validator-key" });
    first.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    first.beginHeight(1);
    first.markCommitted(1, "a".repeat(64));

    const conflictingBlocks = [{ hash: "genesis" }, { hash: "b".repeat(64) }];
    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-checkpoint-hash", validator: "validator-key" });
    assert.throws(
      () => reopened.load({ chainHeight: 1, blocks: conflictingBlocks }),
      { code: "CONSENSUS_SAFETY_ROLLBACK" },
    );
  });
});

test("a journal whose committed height exceeds its signing height is rejected as corrupt", async () => {
  await withDir(async (dir) => {
    const first = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-corrupt-height", validator: "validator-key" });
    first.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    first.beginHeight(1);
    first.markCommitted(1, "c".repeat(64));

    const journal = join(dir, "consensus-safety.json");
    const parsed = JSON.parse(await import("node:fs").then((fs) => fs.readFileSync(journal, "utf8")));
    parsed.height = 0;
    writeFileSync(journal, JSON.stringify(parsed));

    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-corrupt-height", validator: "validator-key" });
    assert.throws(() => reopened.load({ chainHeight: 1, blocks: [{ hash: "genesis" }, { hash: "c".repeat(64) }] }), /غير صالح/);
  });
});

test("proposal signing intent survives restart and rejects a conflicting preimage", async () => {
  await withDir(async (dir) => {
    const first = new ConsensusSafetyStore({ dataDir: dir, chainId: "proposal-intent-test", validator: "validator-key" });
    first.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    first.beginHeight(1);
    const hash = "a".repeat(64);
    const { proposalMessage } = await import("../chain/core.js");
    const message = proposalMessage("proposal-intent-test", 1, 3, 1, hash);
    assert.equal(first.recordProposal(1, 3, 1, hash, message, { height: 1, hash, txs: [] }, []), true);
    assert.throws(() => first.recordProposal(1, 3, 1, hash, "tampered-preimage", { height: 1, hash, txs: [] }, []), /غير صالحة/);

    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId: "proposal-intent-test", validator: "validator-key" });
    reopened.load({ chainHeight: 0, blocks: [] });
    const snapshot = reopened.beginHeight(1);
    assert.deepEqual(snapshot.proposals["3"], { hash, polkaRound: 1, message, block: { height: 1, hash, txs: [] }, polka: [] });
    assert.equal(reopened.recordProposal(1, 3, 1, hash, message, { height: 1, hash, txs: [] }, []), false);
    assert.throws(
      () => reopened.recordProposal(1, 3, 1, "b".repeat(64), proposalMessage("proposal-intent-test", 1, 3, 1, "b".repeat(64)), { height: 1, hash: "b".repeat(64), txs: [] }, []),
      { code: "CONSENSUS_PROPOSAL_CONFLICT" },
    );
    assert.throws(
      () => reopened.recordProposal(1, 3, 0, hash, proposalMessage("proposal-intent-test", 1, 3, 0, hash), { height: 1, hash, txs: [] }, []),
      { code: "CONSENSUS_PROPOSAL_CONFLICT" },
    );
  });
});

test("legacy v1 safety journals require explicit migration before validator startup", async () => {
  await withDir(async (dir) => {
    const first = new ConsensusSafetyStore({ dataDir: dir, chainId: "proposal-migration-test", validator: "validator-key" });
    first.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    const path = join(dir, "consensus-safety.json");
    const parsed = JSON.parse((await import("node:fs")).readFileSync(path, "utf8"));
    parsed.version = 1;
    delete parsed.proposals;
    writeFileSync(path, JSON.stringify(parsed));

    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId: "proposal-migration-test", validator: "validator-key" });
    assert.throws(
      () => reopened.load({ chainHeight: 0, blocks: [], allowInitialize: true }),
      { code: "CONSENSUS_SAFETY_MIGRATION_REQUIRED" },
    );
  });
});


test("V2 vote journal retains only the highest durable round and rejects regression", async () => {
  await withDir(async (dir) => {
    const store = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-round-compaction-v2", validator: "validator-key" });
    store.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    store.beginHeight(1);

    store.recordVote(1, 0, "prevote", "a".repeat(64));
    store.recordVote(1, 0, "precommit", "nil");
    store.recordVote(1, 4, "prevote", "b".repeat(64));
    store.recordVote(1, 4, "precommit", "nil");

    assert.deepEqual(store.state.votes, {
      "4|prevote": "b".repeat(64),
      "4|precommit": "nil",
    });
    assert.throws(() => store.getVote(1, 0, "prevote"), { code: "CONSENSUS_ROUND_REGRESSION" });
    assert.throws(() => store.recordVote(1, 3, "prevote", "c".repeat(64)), { code: "CONSENSUS_ROUND_REGRESSION" });

    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-round-compaction-v2", validator: "validator-key" });
    reopened.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    assert.deepEqual(reopened.state.votes, store.state.votes);
    assert.throws(() => reopened.recordVote(1, 3, "precommit", "nil"), { code: "CONSENSUS_ROUND_REGRESSION" });
    assert.doesNotThrow(() => reopened.recordVote(1, 4, "prevote", "b".repeat(64)));
  });
});

test("V2 legacy multi-round vote journals compact on the next durable vote write", async () => {
  await withDir(async (dir) => {
    const journal = join(dir, "consensus-safety.json");
    writeFileSync(journal, JSON.stringify({
      version: 2,
      chainId: "legacy-round-compaction-v2",
      validator: "validator-key",
      height: 1,
      committedHeight: 0,
      committedHash: null,
      votes: {
        "0|prevote": "a".repeat(64),
        "0|precommit": "nil",
        "2|prevote": "b".repeat(64),
        "2|precommit": "nil",
      },
      proposals: {},
      lock: null,
    }));

    const store = new ConsensusSafetyStore({ dataDir: dir, chainId: "legacy-round-compaction-v2", validator: "validator-key" });
    store.load({ chainHeight: 0, blocks: [] });
    assert.equal(Object.keys(store.state.votes).length, 4, "loading a legacy V2 journal must not mutate it");
    store.recordVote(1, 2, "prevote", "b".repeat(64));
    assert.deepEqual(store.state.votes, {
      "2|prevote": "b".repeat(64),
      "2|precommit": "nil",
    });
    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId: "legacy-round-compaction-v2", validator: "validator-key" });
    reopened.load({ chainHeight: 0, blocks: [] });
    assert.deepEqual(reopened.state.votes, store.state.votes);
  });
});

test("failed V2 vote compaction preserves the complete prior durable journal", async () => {
  await withDir(async (dir) => {
    const initial = new ConsensusSafetyStore({ dataDir: dir, chainId: "round-compaction-failure-v2", validator: "validator-key" });
    initial.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    initial.beginHeight(1);
    initial.recordVote(1, 0, "prevote", "a".repeat(64));
    initial.recordVote(1, 0, "precommit", "nil");
    const before = structuredClone(initial.state);

    const io = {
      openSync, writeSync, closeSync, renameSync,
      fsyncSync() { throw new Error("simulated compaction fsync failure"); },
    };
    const failing = new ConsensusSafetyStore({ dataDir: dir, chainId: "round-compaction-failure-v2", validator: "validator-key", io });
    failing.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    assert.throws(() => failing.recordVote(1, 3, "prevote", "b".repeat(64)), /simulated compaction fsync failure/);
    assert.deepEqual(failing.state, before, "failed compaction must not publish a higher round in memory");

    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId: "round-compaction-failure-v2", validator: "validator-key" });
    reopened.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    assert.deepEqual(reopened.state, before, "failed compaction must preserve the prior journal on disk");
  });
});

test("a durable lock prevents recording a V2 vote in an older round", async () => {
  await withDir(async (dir) => {
    const store = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-lock-round-floor-v2", validator: "validator-key" });
    store.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    store.beginHeight(1);
    store.setLock(1, 5, { height: 1, hash: "d".repeat(64), txs: [] }, []);
    assert.throws(() => store.recordVote(1, 4, "prevote", "e".repeat(64)), { code: "CONSENSUS_ROUND_REGRESSION" });
    assert.doesNotThrow(() => store.recordVote(1, 5, "precommit", "d".repeat(64)));
    assert.deepEqual(Object.keys(store.state.votes), ["5|precommit"]);
  });
});

test("a durable V2 proposal intent prevents lower-round vote recording after restart", async () => {
  await withDir(async (dir) => {
    const chainId = "proposal-round-floor-v2";
    const store = new ConsensusSafetyStore({ dataDir: dir, chainId, validator: "validator-key" });
    store.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    store.beginHeight(1);
    const hash = "f".repeat(64);
    const block = { height: 1, hash, timestamp: 1, txs: [] };
    const message = proposalMessage(chainId, 1, 7, -1, hash);
    store.recordProposal(1, 7, -1, hash, message, block, []);

    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId, validator: "validator-key" });
    reopened.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    assert.throws(() => reopened.recordVote(1, 6, "prevote", "a".repeat(64)), { code: "CONSENSUS_ROUND_REGRESSION" });
    assert.deepEqual(reopened.state.votes, {});
    assert.doesNotThrow(() => reopened.recordVote(1, 7, "prevote", "b".repeat(64)));
  });
});


test("V2 proposal intents reject round regression from proposal, vote, and lock high-water marks", async () => {
  await withDir(async (dir) => {
    const chainId = "proposal-intent-round-floor-v2";
    const store = new ConsensusSafetyStore({ dataDir: dir, chainId, validator: "validator-key" });
    store.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    store.beginHeight(1);

    const hash = "a".repeat(64);
    const block = { height: 1, hash, timestamp: 1, txs: [] };
    const message = proposalMessage(chainId, 1, 8, -1, hash);
    assert.equal(store.recordProposal(1, 8, -1, hash, message, block, []), true);
    assert.equal(store.recordProposal(1, 8, -1, hash, message, block, []), false);

    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId, validator: "validator-key" });
    reopened.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    assert.throws(
      () => reopened.recordProposal(1, 7, -1, "b".repeat(64), proposalMessage(chainId, 1, 7, -1, "b".repeat(64)), { ...block, hash: "b".repeat(64) }, []),
      { code: "CONSENSUS_ROUND_REGRESSION" },
    );
  });

  await withDir(async (dir) => {
    const chainId = "proposal-vote-round-floor-v2";
    const store = new ConsensusSafetyStore({ dataDir: dir, chainId, validator: "validator-key" });
    store.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    store.beginHeight(1);
    store.recordVote(1, 6, "prevote", "c".repeat(64));
    assert.throws(
      () => store.recordProposal(1, 5, -1, "d".repeat(64), proposalMessage(chainId, 1, 5, -1, "d".repeat(64)), { height: 1, hash: "d".repeat(64), txs: [] }, []),
      { code: "CONSENSUS_ROUND_REGRESSION" },
    );
  });

  await withDir(async (dir) => {
    const chainId = "proposal-lock-round-floor-v2";
    const store = new ConsensusSafetyStore({ dataDir: dir, chainId, validator: "validator-key" });
    store.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    store.beginHeight(1);
    store.setLock(1, 4, { height: 1, hash: "e".repeat(64), txs: [] }, []);
    assert.throws(
      () => store.recordProposal(1, 3, -1, "f".repeat(64), proposalMessage(chainId, 1, 3, -1, "f".repeat(64)), { height: 1, hash: "f".repeat(64), txs: [] }, []),
      { code: "CONSENSUS_ROUND_REGRESSION" },
    );
  });
});


test("V2 proposal journal compacts obsolete rounds while preserving the durable round floor", async () => {
  await withDir(async (dir) => {
    const chainId = "proposal-compaction-round-floor-v2";
    const store = new ConsensusSafetyStore({ dataDir: dir, chainId, validator: "validator-key" });
    store.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    store.beginHeight(1);

    const makeIntent = (round, char) => {
      const hash = char.repeat(64);
      const block = { height: 1, hash, timestamp: round + 1, txs: [] };
      return { hash, block, message: proposalMessage(chainId, 1, round, -1, hash) };
    };

    const first = makeIntent(1, "a");
    store.recordProposal(1, 1, -1, first.hash, first.message, first.block, []);
    const latest = makeIntent(9, "b");
    store.recordProposal(1, 9, -1, latest.hash, latest.message, latest.block, []);
    assert.deepEqual(Object.keys(store.state.proposals), ["9"]);
    assert.equal(store.getProposal(1, 9).hash, latest.hash);
    assert.throws(() => store.getProposal(1, 8), { code: "CONSENSUS_ROUND_REGRESSION" });

    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId, validator: "validator-key" });
    reopened.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    assert.deepEqual(Object.keys(reopened.state.proposals), ["9"]);
    assert.throws(() => reopened.getProposal(1, 8), { code: "CONSENSUS_ROUND_REGRESSION" });
    assert.throws(() => reopened.recordProposal(1, 8, -1, "c".repeat(64), proposalMessage(chainId, 1, 8, -1, "c".repeat(64)), { height: 1, hash: "c".repeat(64), txs: [] }, []), { code: "CONSENSUS_ROUND_REGRESSION" });
  });

  await withDir(async (dir) => {
    const chainId = "proposal-vote-compaction-round-floor-v2";
    const store = new ConsensusSafetyStore({ dataDir: dir, chainId, validator: "validator-key" });
    store.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    store.beginHeight(1);
    const hash = "d".repeat(64);
    const block = { height: 1, hash, timestamp: 1, txs: [] };
    store.recordProposal(1, 2, -1, hash, proposalMessage(chainId, 1, 2, -1, hash), block, []);
    store.recordVote(1, 5, "prevote", "e".repeat(64));
    assert.deepEqual(store.state.proposals, {});

    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId, validator: "validator-key" });
    reopened.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    assert.deepEqual(reopened.state.proposals, {});
    assert.throws(() => reopened.recordProposal(1, 4, -1, "f".repeat(64), proposalMessage(chainId, 1, 4, -1, "f".repeat(64)), { height: 1, hash: "f".repeat(64), txs: [] }, []), { code: "CONSENSUS_ROUND_REGRESSION" });
  });
});


test("V2 legacy journals compact many proposal intents on the next higher-round proposal", async () => {
  await withDir(async (dir) => {
    const chainId = "legacy-proposal-compaction-v2";
    const proposals = {};
    for (const round of [0, 1, 3]) {
      const hash = String.fromCharCode(97 + round).repeat(64);
      const block = { height: 1, hash, timestamp: round + 1, txs: [] };
      proposals[String(round)] = {
        hash,
        polkaRound: -1,
        message: proposalMessage(chainId, 1, round, -1, hash),
        block,
        polka: [],
      };
    }
    writeFileSync(join(dir, "consensus-safety.json"), JSON.stringify({
      version: 2,
      chainId,
      validator: "validator-key",
      height: 1,
      committedHeight: 0,
      committedHash: null,
      votes: {},
      proposals,
      lock: null,
    }));

    const store = new ConsensusSafetyStore({ dataDir: dir, chainId, validator: "validator-key" });
    store.load({ chainHeight: 0, blocks: [] });
    const hash = "f".repeat(64);
    const block = { height: 1, hash, timestamp: 5, txs: [] };
    store.recordProposal(1, 4, -1, hash, proposalMessage(chainId, 1, 4, -1, hash), block, []);
    assert.deepEqual(Object.keys(store.state.proposals), ["4"]);

    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId, validator: "validator-key" });
    reopened.load({ chainHeight: 0, blocks: [] });
    assert.deepEqual(Object.keys(reopened.state.proposals), ["4"]);
    assert.throws(() => reopened.recordProposal(1, 3, -1, "e".repeat(64), proposalMessage(chainId, 1, 3, -1, "e".repeat(64)), { height: 1, hash: "e".repeat(64), txs: [] }, []), { code: "CONSENSUS_ROUND_REGRESSION" });
  });
});


test("V2 durable locks reject rounds below proposal and vote high-water marks", async () => {
  await withDir(async (dir) => {
    const chainId = "lock-proposal-round-floor-v2";
    const store = new ConsensusSafetyStore({ dataDir: dir, chainId, validator: "validator-key" });
    store.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    store.beginHeight(1);
    const hash = "a".repeat(64);
    const block = { height: 1, hash, timestamp: 1, txs: [] };
    store.recordProposal(1, 7, -1, hash, proposalMessage(chainId, 1, 7, -1, hash), block, []);
    assert.throws(
      () => store.setLock(1, 6, { ...block, hash: "b".repeat(64) }, []),
      { code: "CONSENSUS_ROUND_REGRESSION" },
    );
    assert.equal(store.state.lock, null);
  });

  await withDir(async (dir) => {
    const store = new ConsensusSafetyStore({ dataDir: dir, chainId: "lock-vote-round-floor-v2", validator: "validator-key" });
    store.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    store.beginHeight(1);
    store.recordVote(1, 8, "prevote", "c".repeat(64));
    assert.throws(
      () => store.setLock(1, 7, { height: 1, hash: "d".repeat(64), txs: [] }, []),
      { code: "CONSENSUS_ROUND_REGRESSION" },
    );
    assert.equal(store.state.lock, null);
  });
});


test("V2 vote replay rejects a lower round before invoking the validator signer after restart", async () => {
  await withDir(async (dir) => {
    const chainId = "vote-replay-round-floor-v2";
    const first = new ConsensusSafetyStore({ dataDir: dir, chainId, validator: "1".repeat(64) });
    first.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    first.beginHeight(1);
    first.recordVote(1, 7, "prevote", "a".repeat(64));

    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId, validator: "1".repeat(64) });
    reopened.load({ chainHeight: 0, blocks: [] });
    assert.throws(
      () => reopened.getVote(1, 6, "prevote"),
      { code: "CONSENSUS_ROUND_REGRESSION" },
    );

    const { Consensus } = await import("../chain/consensus.js");
    let signerCalls = 0;
    let stopped = false;
    const node = {
      genesis: { chainId },
      storageLock: {},
      consensusSafety: reopened,
      gossip() { throw new Error("must not gossip a rejected lower-round vote"); },
      stop() { stopped = true; },
    };
    const consensus = new Consensus({
      node,
      keys: {
        publicKey: "1".repeat(64),
        sign: async () => {
          signerCalls++;
          return "b".repeat(128);
        },
      },
      roundMs: 100,
    });
    consensus.height = 1;
    consensus.sent = new Set();

    await assert.rejects(
      consensus.vote("prevote", 6, "c".repeat(64)),
      { code: "STORAGE_FAULT" },
    );
    assert.equal(signerCalls, 0, "the external signer must never see a lower-round replay");
    assert.equal(stopped, true, "the validator must fail-stop on an ambiguous safety-journal request");
    assert.equal(consensus.sent.has("6|prevote"), false);
  });
});


test("a durable proposal intent is re-signed and gossiped after restart without mempool work", async () => {
  await withDir(async (dir) => {
    const { Consensus } = await import("../chain/consensus.js");
    const { signText, verifyText } = await import("../chain/crypto.js");
    const { buildBlock, createGenesisConfig, genesisBlock, genesisState } = await import("../chain/core.js");
    const { createAccount, toHex } = await import("../js/signing.js");

    const account = await createAccount();
    const publicKey = toHex(account.publicKey);
    const privateKeyDer = toHex(account.privateKeyDer);
    const chainId = "proposal-intent-restart-replay";
    const genesis = createGenesisConfig({
      chainId,
      timestamp: Date.now() - 1000,
      allocations: [],
      validators: [{ publicKey, stake: "1000000" }],
      maxShareBps: 10_000,
    });
    const parent = genesisBlock(genesis);
    const block = buildBlock({
      height: 1,
      timestamp: Date.now(),
      prevHash: parent.hash,
      txs: [],
    });
    const store = new ConsensusSafetyStore({ dataDir: dir, chainId, validator: publicKey });
    store.load({ chainHeight: 0, blocks: [parent], allowInitialize: true });
    store.beginHeight(1);
    const message = proposalMessage(chainId, 1, 0, -1, block.hash);
    store.recordProposal(1, 0, -1, block.hash, message, block, []);

    let assembleCalls = 0;
    const gossiped = [];
    const node = {
      genesis,
      tip: parent,
      blocks: [parent],
      state: genesisState(genesis),
      storageLock: {},
      consensusSafety: store,
      hasPendingWork: () => false,
      pendingEvidence: async () => [],
      assemble: async () => {
        assembleCalls++;
        throw new Error("recovered proposal must not be reassembled");
      },
      gossip: (_route, payload) => gossiped.push(payload),
      stop() {},
    };
    const consensus = new Consensus({
      node,
      keys: {
        publicKey,
        sign: (preimage) => signText(privateKeyDer, preimage),
      },
      roundMs: 60_000,
    });
    consensus.step = async () => {};

    await consensus.tick();

    assert.equal(assembleCalls, 0, "restart must reuse the persisted block, not build a new preimage");
    assert.ok(gossiped.length >= 1, "the recovered proposal must be broadcast");
    for (const payload of gossiped) {
      assert.equal(payload.kind, "proposal");
      assert.equal(payload.payload.block.hash, block.hash);
      assert.equal(payload.payload.round, 0);
      assert.equal(await verifyText(publicKey, message, payload.payload.signature), true);
    }
  });
});


test("a durable proposal intent can be retried in-process after an ambiguous signer timeout", async () => {
  await withDir(async (dir) => {
    const { Consensus } = await import("../chain/consensus.js");
    const { signText, verifyText } = await import("../chain/crypto.js");
    const { buildBlock, createGenesisConfig, genesisBlock, genesisState } = await import("../chain/core.js");
    const { createAccount, toHex } = await import("../js/signing.js");

    const account = await createAccount();
    const publicKey = toHex(account.publicKey);
    const privateKeyDer = toHex(account.privateKeyDer);
    const chainId = "proposal-intent-timeout-retry";
    const genesis = createGenesisConfig({
      chainId,
      timestamp: Date.now() - 1000,
      allocations: [],
      validators: [{ publicKey, stake: "1000000" }],
      maxShareBps: 10_000,
    });
    const parent = genesisBlock(genesis);
    const block = buildBlock({
      height: 1,
      timestamp: Date.now(),
      prevHash: parent.hash,
      txs: [],
    });
    const store = new ConsensusSafetyStore({ dataDir: dir, chainId, validator: publicKey });
    store.load({ chainHeight: 0, blocks: [parent], allowInitialize: true });
    store.beginHeight(1);
    const message = proposalMessage(chainId, 1, 0, -1, block.hash);
    store.recordProposal(1, 0, -1, block.hash, message, block, []);

    let signerCalls = 0;
    const gossiped = [];
    const node = {
      genesis,
      tip: parent,
      blocks: [parent],
      state: genesisState(genesis),
      storageLock: {},
      consensusSafety: store,
      hasPendingWork: () => false,
      pendingEvidence: async () => [],
      assemble: async () => { throw new Error("the persisted proposal must be reused"); },
      gossip: (_route, payload) => gossiped.push(payload),
      stop() {},
    };
    const consensus = new Consensus({
      node,
      keys: {
        publicKey,
        sign: async (preimage) => {
          signerCalls++;
          if (signerCalls === 1) throw new Error("simulated ambiguous signer timeout");
          return signText(privateKeyDer, preimage);
        },
      },
      roundMs: 60_000,
    });
    consensus.step = async () => {};

    await assert.rejects(consensus.tick(), /simulated ambiguous signer timeout/);
    assert.equal(consensus.proposed.has(0), false, "failed signer attempt must release only the in-memory retry guard");
    assert.equal(store.getProposal(1, 0).message, message, "the durable signing intent must remain unchanged");

    await consensus.tick();
    assert.equal(signerCalls, 2);
    assert.ok(gossiped.length >= 1);
    assert.equal(gossiped.at(-1).payload.block.hash, block.hash);
    assert.equal(await verifyText(publicKey, message, gossiped.at(-1).payload.signature), true);
  });
});


test("idempotent V2 vote replay also compacts obsolete proposal intents", async () => {
  await withDir(async (dir) => {
    const chainId = "idempotent-vote-proposal-compaction";
    const makeProposal = (round, char) => {
      const hash = char.repeat(64);
      const block = { height: 1, hash, timestamp: round + 1, txs: [] };
      return {
        hash,
        polkaRound: -1,
        message: proposalMessage(chainId, 1, round, -1, hash),
        block,
        polka: [],
      };
    };
    const legacy = {
      version: 2,
      chainId,
      validator: "validator-key",
      height: 1,
      committedHeight: 0,
      committedHash: null,
      votes: { "4|prevote": "d".repeat(64) },
      proposals: {
        "1": makeProposal(1, "a"),
        "4": makeProposal(4, "d"),
      },
      lock: null,
    };
    writeFileSync(join(dir, "consensus-safety.json"), JSON.stringify(legacy));

    const store = new ConsensusSafetyStore({ dataDir: dir, chainId, validator: "validator-key" });
    store.load({ chainHeight: 0, blocks: [] });
    assert.deepEqual(Object.keys(store.state.proposals), ["1", "4"]);

    // Replaying the exact already-durable vote must still persist proposal compaction.
    store.recordVote(1, 4, "prevote", "d".repeat(64));
    assert.deepEqual(Object.keys(store.state.proposals), ["4"]);

    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId, validator: "validator-key" });
    reopened.load({ chainHeight: 0, blocks: [] });
    assert.deepEqual(Object.keys(reopened.state.proposals), ["4"]);
    assert.equal(reopened.getProposal(1, 4).hash, "d".repeat(64));
  });
});

test("a failed durable vote-intent write stops the validator before signing or gossip", async () => {
  const { Consensus } = await import("../chain/consensus.js");
  const diskError = new Error("simulated vote journal write failure");
  let stopped = false;
  let gossiped = false;
  const node = {
    genesis: { chainId: "safety-vote-write-failure" },
    storageLock: {},
    consensusSafety: {
      getVote() { return undefined; },
      recordVote() { throw diskError; },
    },
    stop() { stopped = true; },
    gossip() { gossiped = true; },
  };
  const consensus = new Consensus({
    node,
    keys: { publicKey: "validator-public-key", privateKeyDer: "must-not-be-used" },
    roundMs: 100,
  });
  consensus.height = 1;
  consensus.sent = new Set();

  await assert.rejects(
    consensus.vote("prevote", 0, "a".repeat(64)),
    { code: "STORAGE_FAULT" },
  );
  assert.equal(node.storageFault, diskError);
  assert.equal(stopped, true, "the validator must fail-stop on uncertain anti-equivocation persistence");
  assert.equal(gossiped, false, "no vote may be gossiped when its durable intent was not stored");
  assert.equal(consensus.sent.has("0|prevote"), false, "the failed vote must not be marked as sent");
});
