import { test } from "node:test";
import assert from "node:assert/strict";
import { createAccount, toHex } from "../js/signing.js";
import { signText, signValidatorMessage, verifyText } from "../chain/crypto.js";
import { Consensus as ConsensusForSignerTests } from "../chain/consensus.js";
import { MAX_CLOCK_DRIFT_MS, buildBlock, createGenesisConfig, genesisBlock, genesisState } from "../chain/core.js";

test("external signer signs without exposing private key material", async () => {
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const privateKeyDer = toHex(account.privateKeyDer);
  const signer = {
    publicKey,
    async sign(message) {
      return signText(privateKeyDer, message);
    },
  };
  assert.equal(Object.hasOwn(signer, "privateKeyDer"), false);
  const message = "snn-signer-interface-test";
  const signature = await signValidatorMessage(signer, message);
  assert.equal(await verifyText(publicKey, message, signature), true);
});

test("legacy DER signer shape remains compatible", async () => {
  const account = await createAccount();
  const signer = {
    publicKey: toHex(account.publicKey),
    privateKeyDer: toHex(account.privateKeyDer),
  };
  const signature = await signValidatorMessage(signer, "legacy-signer-test");
  assert.equal(await verifyText(signer.publicKey, "legacy-signer-test", signature), true);
});

test("unavailable and malformed external signers fail closed", async () => {
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  await assert.rejects(signValidatorMessage({ publicKey }, "message"), /unavailable/);
  await assert.rejects(signValidatorMessage({
    publicKey,
    async sign() { throw new Error("remote signer offline"); },
  }, "message"), /remote signer offline/);
  await assert.rejects(signValidatorMessage({
    publicKey,
    async sign() { return "00"; },
  }, "message"), /invalid signature/);
});

test("a signer returning a valid signature for a different public key is rejected", async () => {
  const [expected, other] = await Promise.all([createAccount(), createAccount()]);
  const signer = {
    publicKey: toHex(expected.publicKey),
    async sign(message) {
      return signText(toHex(other.privateKeyDer), message);
    },
  };
  await assert.rejects(signValidatorMessage(signer, "identity-binding-test"), /invalid signature or wrong key/);
});

test("external signer signature is bound to the exact message", async () => {
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const privateKeyDer = toHex(account.privateKeyDer);
  const signer = { publicKey, sign: (message) => signText(privateKeyDer, message) };
  const signature = await signValidatorMessage(signer, "proposal-A");
  assert.equal(await verifyText(publicKey, "proposal-A", signature), true);
  assert.equal(await verifyText(publicKey, "proposal-B", signature), false);
});


test("Consensus proposal and vote paths use the external signer", async () => {
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const privateKeyDer = toHex(account.privateKeyDer);
  const signer = {
    publicKey,
    async sign(message) {
      return signText(privateKeyDer, message);
    },
  };
  const messages = [];
  const node = {
    genesis: { chainId: "external-signer-consensus-test" },
    pendingEvidence: async () => [],
    assemble: async () => buildBlock({ height: 1, timestamp: Date.now(), prevHash: "0".repeat(64), txs: [] }),
    gossip: (_route, message) => messages.push(message),
  };
  const consensus = new (await import("../chain/consensus.js")).Consensus({ node, keys: signer, roundMs: 1000 });
  consensus.height = 1;
  consensus.round = 0;
  consensus.valid = null;
  consensus.proposed = new Set();
  consensus.onProposal = async () => "new";
  await consensus.propose();

  const proposal = messages.find((m) => m.kind === "proposal")?.payload;
  assert.ok(proposal, "proposal was gossiped");
  assert.equal(await verifyText(
    publicKey,
    (await import("../chain/core.js")).proposalMessage(node.genesis.chainId, 1, 0, -1, proposal.block.hash),
    proposal.signature,
  ), true);

  consensus.sent = new Set();
  consensus.votes = new Map();
  consensus.outbox = new Map();
  await consensus.vote("prevote", 0, "b".repeat(64));
  const vote = messages.find((m) => m.kind === "vote")?.payload;
  assert.ok(vote, "vote was gossiped");
  assert.equal(await verifyText(
    publicKey,
    (await import("../chain/core.js")).voteMessage(node.genesis.chainId, "prevote", 1, 0, "b".repeat(64)),
    vote.signature,
  ), true);
});


test("ambiguous proposal signing failure fails closed for that round", async () => {
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const privateKeyDer = toHex(account.privateKeyDer);
  let fail = true;
  let attempts = 0;
  const signer = {
    publicKey,
    async sign(message) {
      attempts++;
      if (fail) throw new Error("signer response unavailable");
      return signText(privateKeyDer, message);
    },
  };
  const messages = [];
  const node = {
    genesis: { chainId: "signer-retry-test" },
    pendingEvidence: async () => [],
    assemble: async () => buildBlock({ height: 1, timestamp: Date.now(), prevHash: "0".repeat(64), txs: [] }),
    gossip: (_route, message) => messages.push(message),
  };
  const consensus = new ConsensusForSignerTests({ node, keys: signer, roundMs: 1000 });
  consensus.height = 1;
  consensus.round = 0;
  consensus.valid = null;
  consensus.proposed = new Set();
  consensus.onProposal = async () => "new";

  await assert.rejects(consensus.propose(), /response unavailable/);
  assert.equal(consensus.proposed.has(0), true, "ambiguous signing outcome must consume this proposal round");
  assert.equal(attempts, 1);
  assert.equal(messages.length, 0);
  assert.equal(!consensus.proposed.has(consensus.round), false, "normal step logic must not retry this round");

  fail = false;
  consensus.round = 1;
  await consensus.propose();
  assert.equal(attempts, 2, "a later round may proceed after the signer recovers");
  assert.equal(messages.filter((m) => m.kind === "proposal").length, 1);
});
test("vote signer retry reuses the durable original target", async () => {
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const privateKeyDer = toHex(account.privateKeyDer);
  const originalHash = "d".repeat(64);
  const requestedHash = "e".repeat(64);
  let persistedHash;
  let recordCount = 0;
  let fail = true;
  const signer = {
    publicKey,
    async sign(message) {
      if (fail) throw new Error("signer temporarily unavailable");
      return signText(privateKeyDer, message);
    },
  };
  const messages = [];
  const node = {
    genesis: { chainId: "signer-vote-retry-test" },
    storageLock: {},
    consensusSafety: {
      getVote: () => persistedHash,
      recordVote: (_height, _round, _type, hash) => {
        recordCount++;
        persistedHash = hash;
      },
    },
    gossip: (_route, message) => messages.push(message),
  };
  const consensus = new (await import("../chain/consensus.js")).Consensus({ node, keys: signer, roundMs: 1000 });
  consensus.height = 7;
  consensus.round = 2;
  consensus.sent = new Set();
  consensus.votes = new Map();
  consensus.outbox = new Map();

  await assert.rejects(consensus.vote("prevote", 2, originalHash), /temporarily unavailable/);
  assert.equal(persistedHash, originalHash);
  assert.equal(messages.length, 0);

  fail = false;
  await consensus.vote("prevote", 2, requestedHash);
  assert.equal(recordCount, 1, "retry must not overwrite the first durable vote intent");
  assert.equal(messages.length, 1);
  assert.equal(messages[0].payload.blockHash, originalHash);
  assert.equal(await verifyText(
    publicKey,
    (await import("../chain/core.js")).voteMessage(node.genesis.chainId, "prevote", 7, 2, originalHash),
    messages[0].payload.signature,
  ), true);
});


test("external signer deadline aborts and rejects a late response", async () => {
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  let aborted = false;
  const signer = {
    publicKey,
    async sign(message, { signal }) {
      signal.addEventListener("abort", () => { aborted = true; }, { once: true });
      await new Promise((resolve) => setTimeout(resolve, 40));
      return signText(toHex(account.privateKeyDer), message);
    },
  };
  await assert.rejects(
    signValidatorMessage(signer, "bounded-signing-test", { timeoutMs: 5 }),
    /timed out/,
  );
  assert.equal(aborted, true, "timeout must signal cancellation to the signer adapter");
});


test("external signer deadline must fit inside the configured consensus round", async () => {
  const signer = { publicKey: "a".repeat(64), sign: async () => "0".repeat(128) };
  assert.throws(
    () => new ConsensusForSignerTests({ node: {}, keys: signer, roundMs: 100, signerTimeoutMs: 100 }),
    /shorter than roundMs/,
  );
});

test("proposal signing intent survives restart and blocks a changed block before signing", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ConsensusSafetyStore } = await import("../node/consensus-safety.js");
  const dir = mkdtempSync(join(tmpdir(), "snn-proposal-intent-"));
  try {
    const account = await createAccount();
    const publicKey = toHex(account.publicKey);
    const privateKeyDer = toHex(account.privateKeyDer);
    let signerAvailable = false;
    let signerCalls = 0;
    const signer = {
      publicKey,
      async sign(message) {
        signerCalls++;
        if (!signerAvailable) throw new Error("signer outcome unknown");
        return signText(privateKeyDer, message);
      },
    };
    const genesis = createGenesisConfig({
      chainId: "proposal-restart-test",
      timestamp: Date.now() - 1000,
      allocations: [],
      validators: [{ publicKey, stake: "1000000" }],
    });
    const parent = genesisBlock(genesis);
    const candidateBlock = buildBlock({
      height: 1,
      timestamp: Date.now(),
      prevHash: parent.hash,
      txs: [],
    });
    const firstStore = new ConsensusSafetyStore({ dataDir: dir, chainId: genesis.chainId, validator: publicKey });
    firstStore.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    firstStore.beginHeight(1);
    const messages = [];
    const makeConsensus = (store, assemble) => {
      const node = {
        genesis,
        tip: parent,
        blocks: [parent],
        state: genesisState(genesis),
        storageLock: {},
        consensusSafety: store,
        pendingEvidence: async () => [],
        assemble,
        gossip: (_route, message) => messages.push(message),
      };
      const consensus = new ConsensusForSignerTests({ node, keys: signer, roundMs: 1000 });
      consensus.height = 1;
      consensus.round = 0;
      consensus.valid = null;
      consensus.proposed = new Set();
      consensus.onProposal = async () => "new";
      return { consensus, node };
    };

    const first = makeConsensus(firstStore, async () => candidateBlock);
    await assert.rejects(first.consensus.propose(), /signer outcome unknown/);
    const originalIntent = firstStore.getProposal(1, 0);
    assert.equal(originalIntent.hash, candidateBlock.hash);
    assert.deepEqual(originalIntent.block, candidateBlock);
    assert.equal(messages.length, 0);

    const reopenedStore = new ConsensusSafetyStore({ dataDir: dir, chainId: genesis.chainId, validator: publicKey });
    reopenedStore.load({ chainHeight: 0, blocks: [] });
    reopenedStore.beginHeight(1);
    signerAvailable = true;
    let assemblies = 0;
    const resumed = makeConsensus(reopenedStore, async () => {
      assemblies++;
      throw new Error("recovery must not assemble a replacement block");
    });
    await resumed.consensus.propose();
    assert.equal(assemblies, 0, "recovery must reuse the persisted block, not reassemble");
    assert.equal(signerCalls, 2);
    assert.equal(messages.length, 1);
    assert.deepEqual(messages[0].payload.block, candidateBlock);
    assert.equal(resumed.node.tip.hash, parent.hash, "proposal validation must not mutate the committed tip");

  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validator fails closed when durable proposal intent cannot be persisted", async () => {
  const account = await createAccount();
  let signerCalls = 0;
  let stopped = false;
  const diskError = new Error("proposal journal write failed");
  const node = {
    genesis: { chainId: "proposal-write-failure" },
    storageLock: {},
    consensusSafety: { recordProposal() { throw diskError; } },
    pendingEvidence: async () => [],
    assemble: async () => buildBlock({ height: 1, timestamp: Date.now(), prevHash: "0".repeat(64), txs: [] }),
    stop() { stopped = true; },
    gossip() { throw new Error("must not gossip"); },
  };
  const signer = {
    publicKey: toHex(account.publicKey),
    async sign() { signerCalls++; return signText(toHex(account.privateKeyDer), "unused"); },
  };
  const consensus = new ConsensusForSignerTests({ node, keys: signer, roundMs: 1000 });
  consensus.height = 1;
  consensus.round = 0;
  consensus.valid = null;
  consensus.proposed = new Set();
  await assert.rejects(consensus.propose(), { code: "STORAGE_FAULT" });
  assert.equal(node.storageFault, diskError);
  assert.equal(stopped, true);
  assert.equal(signerCalls, 0, "signer must not be invoked before durable intent succeeds");
});


test("recovered proposal block tampering is rejected before the signer is called", async () => {
  const { mkdtempSync, rmSync, readFileSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ConsensusSafetyStore } = await import("../node/consensus-safety.js");
  const dir = mkdtempSync(join(tmpdir(), "snn-proposal-tamper-"));
  try {
    const account = await createAccount();
    const publicKey = toHex(account.publicKey);
    const privateKeyDer = toHex(account.privateKeyDer);
    let signerCalls = 0;
    let signerAvailable = false;
    const signer = {
      publicKey,
      async sign(message) {
        signerCalls++;
        if (!signerAvailable) throw new Error("signer outcome unknown");
        return signText(privateKeyDer, message);
      },
    };
    const genesis = createGenesisConfig({
      chainId: "proposal-tamper-test",
      timestamp: Date.now() - 1000,
      allocations: [],
      validators: [{ publicKey, stake: "1000000" }],
    });
    const parent = genesisBlock(genesis);
    const candidateBlock = buildBlock({
      height: 1,
      timestamp: Date.now(),
      prevHash: parent.hash,
      txs: [],
    });
    const firstStore = new ConsensusSafetyStore({ dataDir: dir, chainId: genesis.chainId, validator: publicKey });
    firstStore.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    firstStore.beginHeight(1);
    const firstNode = {
      genesis, tip: parent, blocks: [parent], state: genesisState(genesis),
      storageLock: {}, consensusSafety: firstStore,
      pendingEvidence: async () => [], assemble: async () => candidateBlock,
      gossip() {},
    };
    const firstConsensus = new ConsensusForSignerTests({ node: firstNode, keys: signer, roundMs: 1000 });
    firstConsensus.height = 1;
    firstConsensus.round = 0;
    firstConsensus.valid = null;
    firstConsensus.proposed = new Set();
    await assert.rejects(firstConsensus.propose(), /signer outcome unknown/);
    assert.equal(signerCalls, 1);

    const journalPath = join(dir, "consensus-safety.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8"));
    journal.proposals["0"].block.timestamp += 1;
    writeFileSync(journalPath, JSON.stringify(journal));

    const reopenedStore = new ConsensusSafetyStore({ dataDir: dir, chainId: genesis.chainId, validator: publicKey });
    reopenedStore.load({ chainHeight: 0, blocks: [] });
    reopenedStore.beginHeight(1);
    signerAvailable = true;
    const resumedNode = {
      genesis, tip: parent, blocks: [parent], state: genesisState(genesis),
      storageLock: {}, consensusSafety: reopenedStore,
      pendingEvidence: async () => [], assemble: async () => { throw new Error("must not reassemble"); },
      gossip() { throw new Error("tampered proposal must not be gossiped"); },
    };
    const resumed = new ConsensusForSignerTests({ node: resumedNode, keys: signer, roundMs: 1000 });
    resumed.height = 1;
    resumed.round = 0;
    resumed.valid = null;
    resumed.proposed = new Set();
    await assert.rejects(resumed.propose());
    assert.equal(signerCalls, 1, "tampered persisted block must be rejected before signing");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("durable signer journal returns the same signature and rejects proposal equivocation across restart", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ValidatorSignerJournal } = await import("../node/validator-signer-journal.js");
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const privateKeyDer = toHex(account.privateKeyDer);
  const dataDir = mkdtempSync(join(tmpdir(), "snn-durable-signer-"));
  const envelope = {
    version: 1, chainId: "durable-signer-test", validator: publicKey,
    height: 4, round: 2, operation: "proposal",
    polkaRound: -1, targetHash: "a".repeat(64),
  };
  try {
    const first = new ValidatorSignerJournal({ dataDir, chainId: envelope.chainId, publicKey, privateKeyDer });
    const signature = await first.sign(envelope);
    assert.equal(await first.sign(envelope), signature, "duplicate request must return the original signature");
    assert.equal(await verifyText(publicKey,
      (await import("../chain/core.js")).proposalMessage(envelope.chainId, envelope.height, envelope.round, envelope.polkaRound, envelope.targetHash),
      signature), true);
    assert.equal(first.state.records[[envelope.chainId, publicKey, 4, 2, "proposal"].join("|")].status, "signed");
    assert.throws(() => new ValidatorSignerJournal({ dataDir, chainId: envelope.chainId, publicKey, privateKeyDer }), /EEXIST/,
      "a second signer process must not open the same journal concurrently");
    first.close();

    const restarted = new ValidatorSignerJournal({ dataDir, chainId: envelope.chainId, publicKey, privateKeyDer });
    assert.equal(await restarted.sign(envelope), signature, "restart must recover the exact durable signature");
    await assert.rejects(restarted.sign({ ...envelope, targetHash: "b".repeat(64) }),
      { code: "SIGNER_ANTI_EQUIVOCATION_CONFLICT" });
    restarted.close();
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("durable signer journal binds vote target and refuses corrupt persisted preimages", async () => {
  const { mkdtempSync, rmSync, readFileSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ValidatorSignerJournal } = await import("../node/validator-signer-journal.js");
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const privateKeyDer = toHex(account.privateKeyDer);
  const dataDir = mkdtempSync(join(tmpdir(), "snn-durable-vote-"));
  const envelope = {
    version: 1, chainId: "durable-vote-signer-test", validator: publicKey,
    height: 9, round: 1, operation: "prevote", targetHash: "c".repeat(64),
  };
  try {
    const signer = new ValidatorSignerJournal({ dataDir, chainId: envelope.chainId, publicKey, privateKeyDer });
    const signature = await signer.sign(envelope);
    assert.equal(await verifyText(publicKey,
      (await import("../chain/core.js")).voteMessage(envelope.chainId, "prevote", 9, 1, envelope.targetHash),
      signature), true);
    await assert.rejects(signer.sign({ ...envelope, targetHash: "d".repeat(64) }),
      { code: "SIGNER_ANTI_EQUIVOCATION_CONFLICT" });
    signer.close();

    const journalPath = join(dataDir, "validator-signer-journal.json");
    const parsed = JSON.parse(readFileSync(journalPath, "utf8"));
    const record = Object.values(parsed.records)[0];
    record.message = "tampered-message";
    writeFileSync(journalPath, JSON.stringify(parsed));
    assert.throws(() => new ValidatorSignerJournal({ dataDir, chainId: envelope.chainId, publicKey, privateKeyDer }),
      { message: "SIGNER_JOURNAL_CORRUPT" });
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("durable signer rejects non-canonical envelopes and unsafe chain identifiers", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ValidatorSignerJournal } = await import("../node/validator-signer-journal.js");
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const dataDir = mkdtempSync(join(tmpdir(), "snn-envelope-validation-"));
  try {
    const signer = new ValidatorSignerJournal({
      dataDir, chainId: "strict-envelope-test", publicKey,
      privateKeyDer: toHex(account.privateKeyDer),
    });
    const valid = {
      version: 1, chainId: "strict-envelope-test", validator: publicKey,
      height: 1, round: 0, operation: "prevote", targetHash: "e".repeat(64),
    };
    await assert.rejects(signer.sign({ ...valid, unboundField: "not signed by consensus" }),
      { message: "SIGNER_ENVELOPE_INVALID" });
    signer.close();
    assert.throws(() => new ValidatorSignerJournal({
      dataDir: join(dataDir, "bad-chain"), chainId: "unsafe|chain",
      publicKey, privateKeyDer: toHex(account.privateKeyDer),
    }), /configuration is invalid/);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});


test("durable signer rejects non-canonical journal record and top-level fields", async () => {
  const fs = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ValidatorSignerJournal } = await import("../node/validator-signer-journal.js");
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const privateKeyDer = toHex(account.privateKeyDer);
  const chainId = "strict-journal-schema-test";
  const dataDir = fs.mkdtempSync(join(tmpdir(), "snn-strict-journal-schema-"));
  const journalPath = join(dataDir, "validator-signer-journal.json");
  const envelope = {
    version: 1, chainId, validator: publicKey,
    height: 1, round: 0, operation: "prevote", targetHash: "f".repeat(64),
  };
  try {
    const signer = new ValidatorSignerJournal({ dataDir, chainId, publicKey, privateKeyDer });
    await signer.sign(envelope);
    signer.close();
    const canonical = fs.readFileSync(journalPath, "utf8");

    const mutations = [
      (parsed) => { parsed.unrecognized = true; },
      (parsed) => { Object.values(parsed.records)[0].unrecognized = true; },
      (parsed) => {
        const record = Object.values(parsed.records)[0];
        record.status = "intent";
        // An intent must never carry a signature: it records an unknown signing outcome.
      },
    ];

    for (const mutate of mutations) {
      const parsed = JSON.parse(canonical);
      mutate(parsed);
      fs.writeFileSync(journalPath, JSON.stringify(parsed));
      assert.throws(
        () => new ValidatorSignerJournal({ dataDir, chainId, publicKey, privateKeyDer }),
        { message: "SIGNER_JOURNAL_CORRUPT" },
      );
    }

    const parsed = JSON.parse(canonical);
    const record = Object.values(parsed.records)[0];
    record.status = "intent";
    record.signature = "0".repeat(128);
    fs.writeFileSync(journalPath, JSON.stringify(parsed));
    assert.throws(
      () => new ValidatorSignerJournal({ dataDir, chainId, publicKey, privateKeyDer }),
      { message: "SIGNER_JOURNAL_CORRUPT" },
      "an intent record cannot smuggle a signature field",
    );

    // JSON.parse silently accepts duplicate object keys and keeps only the last value.
    // The durable format is emitted by JSON.stringify, so reject ambiguous encodings.
    const duplicateKeyJournal = canonical.replace('"version":1,', '"version":1,"version":1,');
    assert.notEqual(duplicateKeyJournal, canonical);
    fs.writeFileSync(journalPath, duplicateKeyJournal);
    assert.throws(
      () => new ValidatorSignerJournal({ dataDir, chainId, publicKey, privateKeyDer }),
      { message: "SIGNER_JOURNAL_CORRUPT" },
      "duplicate JSON keys must not be silently normalized by JSON.parse",
    );
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});


test("durable signer refuses a symlinked journal file", async () => {
  const { mkdtempSync, rmSync, writeFileSync, symlinkSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ValidatorSignerJournal } = await import("../node/validator-signer-journal.js");
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const dataDir = mkdtempSync(join(tmpdir(), "snn-signer-symlink-"));
  const target = join(dataDir, "external-target.json");
  const journal = join(dataDir, "validator-signer-journal.json");
  try {
    writeFileSync(target, JSON.stringify({
      version: 1, chainId: "symlink-test", publicKey, records: {},
    }));
    symlinkSync(target, journal);
    assert.throws(() => new ValidatorSignerJournal({
      dataDir, chainId: "symlink-test", publicKey,
      privateKeyDer: toHex(account.privateKeyDer),
    }), { message: "SIGNER_JOURNAL_UNSAFE_FILE" });
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});


test("newly assembled proposal is validated before the signer is called", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ConsensusSafetyStore } = await import("../node/consensus-safety.js");
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const genesis = createGenesisConfig({
    chainId: "proposal-pre-sign-validation",
    timestamp: Date.now() - 1000,
    allocations: [],
    validators: [{ publicKey, stake: "1000000" }],
  });
  const parent = genesisBlock(genesis);
  const invalidBlock = buildBlock({
    height: 1,
    timestamp: Date.now() + MAX_CLOCK_DRIFT_MS + 60_000,
    prevHash: parent.hash,
    txs: [],
  });
  const dataDir = mkdtempSync(join(tmpdir(), "snn-proposal-pre-sign-"));
  let signerCalls = 0;
  try {
    const safety = new ConsensusSafetyStore({ dataDir, chainId: genesis.chainId, validator: publicKey });
    safety.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    safety.beginHeight(1);
    const node = {
      genesis, tip: parent, blocks: [parent], state: genesisState(genesis),
      storageLock: {}, consensusSafety: safety,
      pendingEvidence: async () => [], assemble: async () => invalidBlock,
      gossip() { throw new Error("invalid proposal must not be gossiped"); },
    };
    const signer = {
      publicKey,
      async sign() {
        signerCalls++;
        return signText(toHex(account.privateKeyDer), "unexpected-signature");
      },
    };
    const consensus = new ConsensusForSignerTests({ node, keys: signer, roundMs: 1000 });
    consensus.height = 1;
    consensus.round = 0;
    consensus.valid = null;
    consensus.proposed = new Set();

    await assert.rejects(consensus.propose(), { code: "BAD_TIMESTAMP" });
    assert.equal(signerCalls, 0, "an invalid proposal must be rejected before signer invocation");
    assert.equal(safety.getProposal(1, 0), undefined, "invalid candidate must not become a durable signing intent");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});


test("durable signer enforces a cross-operation round high-water mark after restart", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ValidatorSignerJournal } = await import("../node/validator-signer-journal.js");
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const privateKeyDer = toHex(account.privateKeyDer);
  const chainId = "signer-round-high-water-test";
  const dataDir = mkdtempSync(join(tmpdir(), "snn-signer-round-floor-"));
  const round3 = {
    version: 1, chainId, validator: publicKey,
    height: 12, round: 3, operation: "prevote", targetHash: "3".repeat(64),
  };
  const round5 = { ...round3, round: 5, targetHash: "5".repeat(64) };
  try {
    const first = new ValidatorSignerJournal({ dataDir, chainId, publicKey, privateKeyDer });
    await first.sign(round3);
    await first.sign(round5);
    first.close();

    const restarted = new ValidatorSignerJournal({ dataDir, chainId, publicKey, privateKeyDer });
    await assert.rejects(restarted.sign(round3), { code: "SIGNER_ROUND_REGRESSION" },
      "even an exact old retry must not be replayed after a higher round was signed");
    await assert.rejects(restarted.sign({
      version: 1, chainId, validator: publicKey, height: 12, round: 4,
      operation: "proposal", polkaRound: -1, targetHash: "4".repeat(64),
    }), { code: "SIGNER_ROUND_REGRESSION" },
    "the high-water mark must apply across proposal and vote operation types");
    await assert.rejects(restarted.sign({
      ...round3, height: 11, round: 99, targetHash: "b".repeat(64),
    }), { code: "SIGNER_HEIGHT_REGRESSION" },
    "a higher round at an older height must still be rejected");
    const sameRoundPrecommit = {
      version: 1, chainId, validator: publicKey, height: 12, round: 5,
      operation: "precommit", targetHash: "5".repeat(64),
    };
    const signature = await restarted.sign(sameRoundPrecommit);
    assert.equal(await verifyText(publicKey,
      (await import("../chain/core.js")).voteMessage(chainId, "precommit", 12, 5, sameRoundPrecommit.targetHash),
      signature), true,
    "the signer must still permit a different consensus operation in the current round");
    const height13 = { ...round3, height: 13, round: 0, targetHash: "c".repeat(64) };
    const height14 = { ...round3, height: 14, round: 0, targetHash: "d".repeat(64) };
    await Promise.all([restarted.sign(height13), restarted.sign(height14)]);
    await assert.rejects(
      restarted.sign({ ...height13, round: 1, targetHash: "e".repeat(64) }),
      { code: "SIGNER_HEIGHT_REGRESSION" },
      "a later height must prevent any subsequent signing at an older height",
    );
    restarted.close();
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});


test("durable signer keeps the high-water mark after an intent is persisted but signing fails", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ValidatorSignerJournal } = await import("../node/validator-signer-journal.js");
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const chainId = "signer-intent-failure-high-water";
  const dataDir = mkdtempSync(join(tmpdir(), "snn-signer-intent-failure-"));
  const signer = new ValidatorSignerJournal({
    dataDir, chainId, publicKey, privateKeyDer: "not-a-valid-private-key",
  });
  try {
    const failedIntent = {
      version: 1, chainId, validator: publicKey,
      height: 9, round: 6, operation: "prevote", targetHash: "6".repeat(64),
    };
    await assert.rejects(signer.sign(failedIntent));
    assert.equal(signer.highWater.height, 9);
    assert.equal(signer.highWater.round, 6);
    assert.equal(
      Object.values(signer.state.records).some((record) => record.status === "intent"),
      true,
      "the write-ahead intent must remain durable after private-key signing fails",
    );
    await assert.rejects(
      signer.sign({ ...failedIntent, round: 5, targetHash: "5".repeat(64) }),
      { code: "SIGNER_ROUND_REGRESSION" },
      "an unresolved intent must advance the in-memory anti-regression floor",
    );

    // The durable intent must reconstruct the same anti-regression floor after restart.
    signer.close();
    const restarted = new ValidatorSignerJournal({
      dataDir, chainId, publicKey, privateKeyDer: "not-a-valid-private-key",
    });
    try {
      assert.deepEqual(restarted.highWater, { height: 9, round: 6 });
      await assert.rejects(
        restarted.sign({ ...failedIntent, round: 5, targetHash: "5".repeat(64) }),
        { code: "SIGNER_ROUND_REGRESSION" },
        "restart must not forget a persisted intent whose signing outcome was uncertain",
      );
    } finally {
      restarted.close();
    }
  } finally {
    signer.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("durable signer journal implements the Consensus sign(message) interface", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ValidatorSignerJournal } = await import("../node/validator-signer-journal.js");
  const { voteMessage, proposalMessage } = await import("../chain/core.js");
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const dataDir = mkdtempSync(join(tmpdir(), "snn-signer-consensus-adapter-"));
  let signer;
  try {
    signer = new ValidatorSignerJournal({
      dataDir, chainId: "signer-consensus-adapter", publicKey,
      privateKeyDer: toHex(account.privateKeyDer),
    });
    const proposal = proposalMessage("signer-consensus-adapter", 3, 2, -1, "b".repeat(64));
    const proposalSignature = await signValidatorMessage(signer, proposal);
    assert.equal(await verifyText(publicKey, proposal, proposalSignature), true);

    const sent = [];
    const persistedVotes = new Map();
    const node = {
      genesis: { chainId: "signer-consensus-adapter" },
      storageLock: {},
      consensusSafety: {
        getVote: (_height, round, type) => persistedVotes.get(`${round}|${type}`),
        recordVote: (_height, round, type, hash) => persistedVotes.set(`${round}|${type}`, hash),
      },
      gossip: (route, message) => sent.push({ route, message }),
      stop() {},
    };
    const consensus = new ConsensusForSignerTests({ node, keys: signer, roundMs: 1000 });
    consensus.height = 4;
    // vote() is exercised without ensureHeight() because this focused adapter fixture
    // intentionally has no full chain state; initialize the per-height vote maps it owns.
    consensus.sent = new Set();
    consensus.votes = new Map();
    consensus.outbox = new Map();
    await consensus.vote("prevote", 0, "e".repeat(64));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].message.payload.validator, publicKey);
    assert.equal(await verifyText(publicKey,
      voteMessage("signer-consensus-adapter", "prevote", 4, 0, "e".repeat(64)),
      sent[0].message.payload.signature), true);

    await assert.rejects(
      signValidatorMessage(signer, voteMessage("signer-consensus-adapter", "prevote", 3, 2, "c".repeat(64))),
      { code: "SIGNER_HEIGHT_REGRESSION" },
    );
    await assert.rejects(
      signValidatorMessage(signer, "SNN-VOTE-v1|wrong-chain|prevote|3|2|" + "d".repeat(64)),
      { message: "SIGNER_MESSAGE_INVALID" },
    );
  } finally {
    signer?.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});


test("durable signer skips a request aborted while waiting in its queue", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ValidatorSignerJournal } = await import("../node/validator-signer-journal.js");
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const dataDir = mkdtempSync(join(tmpdir(), "snn-signer-queued-abort-"));
  const config = {
    dataDir, chainId: "signer-queued-abort", publicKey,
    privateKeyDer: toHex(account.privateKeyDer),
  };
  let signer;
  try {
    signer = new ValidatorSignerJournal(config);
    const firstEnvelope = {
      version: 1, chainId: config.chainId, validator: publicKey,
      height: 1, round: 0, operation: "prevote", targetHash: "1".repeat(64),
    };
    const cancelledEnvelope = {
      ...firstEnvelope, round: 1, targetHash: "2".repeat(64),
    };
    const originalSignOne = signer.signOne.bind(signer);
    let releaseFirst;
    let markFirstStarted;
    const firstStarted = new Promise((resolve) => { markFirstStarted = resolve; });
    const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
    signer.signOne = async (envelope) => {
      if (envelope.round === 0) {
        markFirstStarted();
        await firstGate;
      }
      return originalSignOne(envelope);
    };

    const first = signer.sign(firstEnvelope);
    await firstStarted;
    const controller = new AbortController();
    const cancelled = signer.sign(cancelledEnvelope, { signal: controller.signal });
    controller.abort();
    releaseFirst();

    assert.equal(typeof await first, "string");
    await assert.rejects(cancelled, { message: "SIGNER_REQUEST_ABORTED" });
    assert.equal(
      Object.values(signer.state.records).some((record) => record.envelope.round === 1),
      false,
      "an aborted queued request must not persist an intent or reach private-key signing",
    );
  } finally {
    await signer?.closeAsync();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("signer initialization failure removes only its newly-created lock", async () => {
  const fs = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ValidatorSignerJournal } = await import("../node/validator-signer-journal.js");
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const dataDir = fs.mkdtempSync(join(tmpdir(), "snn-signer-init-failure-"));
  const config = {
    dataDir, chainId: "signer-init-failure", publicKey,
    privateKeyDer: toHex(account.privateKeyDer),
  };
  let fsyncCalls = 0;
  const lockIo = {
    ...fs,
    fsyncSync(fd) {
      fsyncCalls += 1;
      if (fsyncCalls === 1) throw new Error("injected lock fsync failure");
      return fs.fsyncSync(fd);
    },
  };
  let signer;
  try {
    assert.throws(
      () => new ValidatorSignerJournal({ ...config, lockIo }),
      /injected lock fsync failure/,
    );
    assert.equal(fs.existsSync(join(dataDir, "validator-signer-journal.lock")), false);

    // The failed constructor must not strand the exclusive lock or block recovery.
    signer = new ValidatorSignerJournal(config);
    assert.equal(typeof await signer.sign({
      version: 1, chainId: config.chainId, validator: publicKey,
      height: 1, round: 0, operation: "prevote", targetHash: "a".repeat(64),
    }), "string");
  } finally {
    await signer?.closeAsync();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("constructor cleanup retains the lock path when closing its descriptor fails", async () => {
  const fs = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ValidatorSignerJournal } = await import("../node/validator-signer-journal.js");
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const dataDir = fs.mkdtempSync(join(tmpdir(), "snn-signer-init-close-failure-"));
  const lockPath = join(dataDir, "validator-signer-journal.lock");
  let ownedLockFd = null;
  let failLockClose = true;
  const lockIo = {
    ...fs,
    openSync(path, ...args) {
      const fd = fs.openSync(path, ...args);
      if (path === lockPath) ownedLockFd = fd;
      return fd;
    },
    fsyncSync(fd) {
      if (fd === ownedLockFd) throw new Error("injected lock fsync failure");
      return fs.fsyncSync(fd);
    },
    closeSync(fd) {
      if (fd === ownedLockFd && failLockClose) {
        failLockClose = false;
        throw new Error("injected constructor lock close failure");
      }
      return fs.closeSync(fd);
    },
  };
  try {
    assert.throws(
      () => new ValidatorSignerJournal({
        dataDir, chainId: "signer-init-close-failure", publicKey,
        privateKeyDer: toHex(account.privateKeyDer), lockIo,
      }),
      /injected lock fsync failure/,
    );
    assert.notEqual(ownedLockFd, null);
    assert.equal(fs.existsSync(lockPath), true,
      "cleanup must retain the lock path when descriptor close fails");
    assert.throws(() => new ValidatorSignerJournal({
      dataDir, chainId: "signer-init-close-failure", publicKey,
      privateKeyDer: toHex(account.privateKeyDer),
    }), { code: "EEXIST" },
    "a second signer must not acquire a lock while the first descriptor may remain open");
  } finally {
    if (ownedLockFd !== null) {
      try { fs.closeSync(ownedLockFd); } catch {}
    }
    try { fs.unlinkSync(lockPath); } catch {}
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("signer close releases its descriptor before unlinking the owned lock path", async () => {
  const fs = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ValidatorSignerJournal } = await import("../node/validator-signer-journal.js");
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const dataDir = fs.mkdtempSync(join(tmpdir(), "snn-signer-close-order-"));
  const lockPath = join(dataDir, "validator-signer-journal.lock");
  let signer = null;
  let descriptorClosed = false;
  const events = [];
  const lockIo = {
    openSync: (...args) => fs.openSync(...args),
    writeFileSync: (...args) => fs.writeFileSync(...args),
    fsyncSync: (...args) => fs.fsyncSync(...args),
    fstatSync: (...args) => fs.fstatSync(...args),
    lstatSync: (...args) => fs.lstatSync(...args),
    closeSync(fd) {
      if (signer && fd === signer.lockFd) {
        assert.equal(fs.existsSync(lockPath), true, "lock path must remain present while descriptor is open");
        events.push("close");
        const result = fs.closeSync(fd);
        descriptorClosed = true;
        return result;
      }
      return fs.closeSync(fd);
    },
    unlinkSync(path) {
      if (path === lockPath) {
        assert.equal(descriptorClosed, true, "owned descriptor must close before lock path is unlinked");
        events.push("unlink");
      }
      return fs.unlinkSync(path);
    },
  };
  try {
    signer = new ValidatorSignerJournal({
      dataDir, chainId: "signer-close-order", publicKey,
      privateKeyDer: toHex(account.privateKeyDer), lockIo,
    });
    signer.close();
    assert.deepEqual(events, ["close", "unlink"]);
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    if (signer?.lockFd !== null && signer?.lockFd !== undefined) {
      await signer.closeAsync();
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("signer close never removes a replacement lock inode", async () => {
  const fs = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ValidatorSignerJournal } = await import("../node/validator-signer-journal.js");
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const dataDir = fs.mkdtempSync(join(tmpdir(), "snn-signer-replaced-lock-"));
  let signer;
  try {
    const config = {
      dataDir, chainId: "signer-replaced-lock", publicKey,
      privateKeyDer: toHex(account.privateKeyDer),
    };
    signer = new ValidatorSignerJournal(config);
    const lockPath = join(dataDir, "validator-signer-journal.lock");
    const owned = fs.fstatSync(signer.lockFd);

    // Simulate replacement of the path while the original descriptor remains open.
    fs.unlinkSync(lockPath);
    fs.writeFileSync(lockPath, signer.lockContents, { flag: "wx", mode: 0o600 });
    const replacement = fs.lstatSync(lockPath);
    assert.notEqual(replacement.ino, owned.ino);

    signer.close();
    assert.equal(fs.existsSync(lockPath), true);
    const retained = fs.lstatSync(lockPath);
    assert.equal(retained.dev, replacement.dev);
    assert.equal(retained.ino, replacement.ino);
    assert.equal(fs.readFileSync(lockPath, "utf8"), signer.lockContents);

    // A repeated close must not unlink a path that this signer no longer owns.
    signer.close();
    assert.equal(fs.existsSync(lockPath), true);
  } finally {
    if (signer?.lockFd !== null && signer?.lockFd !== undefined) {
      await signer.closeAsync();
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("signer lock is retained until queued signing completes during close", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ValidatorSignerJournal } = await import("../node/validator-signer-journal.js");
  const { proposalMessage } = await import("../chain/core.js");
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const dataDir = mkdtempSync(join(tmpdir(), "snn-signer-close-drain-"));
  let signer;
  let reopened;
  try {
    const config = {
      dataDir, chainId: "signer-close-drain", publicKey,
      privateKeyDer: toHex(account.privateKeyDer),
    };
    signer = new ValidatorSignerJournal(config);
    const message = proposalMessage(config.chainId, 1, 0, -1, "f".repeat(64));
    const pending = signer.sign(message);

    assert.throws(() => signer.close(), /SIGNER_JOURNAL_BUSY/);
    await signer.closeAsync();
    assert.equal(typeof await pending, "string");
    await assert.rejects(signer.sign(message), /SIGNER_JOURNAL_CLOSED/);

    // A second process-equivalent instance can acquire the lock only after drain.
    reopened = new ValidatorSignerJournal(config);
    assert.equal(await reopened.sign(message), await pending);
  } finally {
    await reopened?.closeAsync();
    if (signer?.lockFd !== null && signer?.lockFd !== undefined) {
      await signer.closeAsync();
    }
    rmSync(dataDir, { recursive: true, force: true });
  }
});


test("signer close failure retains the lock and can be safely retried", async () => {
  const fs = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ValidatorSignerJournal } = await import("../node/validator-signer-journal.js");
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const dataDir = fs.mkdtempSync(join(tmpdir(), "snn-signer-close-failure-"));
  const lockPath = join(dataDir, "validator-signer-journal.lock");
  let signer = null;
  let failOwnedClose = true;
  const lockIo = {
    openSync: (...args) => fs.openSync(...args),
    writeFileSync: (...args) => fs.writeFileSync(...args),
    fsyncSync: (...args) => fs.fsyncSync(...args),
    fstatSync: (...args) => fs.fstatSync(...args),
    lstatSync: (...args) => fs.lstatSync(...args),
    unlinkSync: (...args) => fs.unlinkSync(...args),
    closeSync(fd) {
      if (signer && fd === signer.lockFd && failOwnedClose) {
        failOwnedClose = false;
        throw new Error("injected owned lock close failure");
      }
      return fs.closeSync(fd);
    },
  };
  const config = {
    dataDir, chainId: "signer-close-failure", publicKey,
    privateKeyDer: toHex(account.privateKeyDer),
  };
  let reopened = null;
  try {
    signer = new ValidatorSignerJournal({ ...config, lockIo });
    const ownedFd = signer.lockFd;

    assert.throws(() => signer.close(), /injected owned lock close failure/);
    assert.equal(signer.lockFd, ownedFd, "failed close must retain the descriptor for retry");
    assert.equal(fs.existsSync(lockPath), true, "failed close must retain the exclusive lock path");
    assert.throws(() => new ValidatorSignerJournal(config), { code: "EEXIST" });

    signer.close();
    assert.equal(signer.lockFd, null);
    assert.equal(fs.existsSync(lockPath), false);

    reopened = new ValidatorSignerJournal(config);
    assert.equal(typeof await reopened.sign({
      version: 1, chainId: config.chainId, validator: publicKey,
      height: 1, round: 0, operation: "prevote", targetHash: "b".repeat(64),
    }), "string");
  } finally {
    await reopened?.closeAsync();
    if (signer?.lockFd !== null && signer?.lockFd !== undefined) await signer.closeAsync();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});


test("signer rejects data directories accessible to group or other users", async () => {
  const fs = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ValidatorSignerJournal } = await import("../node/validator-signer-journal.js");
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const dataDir = fs.mkdtempSync(join(tmpdir(), "snn-signer-dir-mode-"));
  const config = {
    dataDir, chainId: "signer-dir-mode", publicKey,
    privateKeyDer: toHex(account.privateKeyDer),
  };
  let signer = null;
  try {
    fs.chmodSync(dataDir, 0o750);
    assert.throws(
      () => new ValidatorSignerJournal(config),
      { code: "SIGNER_DATA_DIR_UNSAFE" },
    );
    assert.equal(fs.existsSync(join(dataDir, "validator-signer-journal.lock")), false);

    fs.chmodSync(dataDir, 0o700);
    signer = new ValidatorSignerJournal(config);
    assert.equal(typeof await signer.sign({
      version: 1, chainId: config.chainId, validator: publicKey,
      height: 1, round: 0, operation: "prevote", targetHash: "c".repeat(64),
    }), "string");
  } finally {
    await signer?.closeAsync();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});


test("signer rejects a symlinked ancestor in its data directory path", { skip: process.platform === "win32" }, async () => {
  const fs = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ValidatorSignerJournal } = await import("../node/validator-signer-journal.js");
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const root = fs.mkdtempSync(join(tmpdir(), "snn-signer-symlink-parent-"));
  const realParent = join(root, "real-parent");
  const linkedParent = join(root, "linked-parent");
  const dataDir = join(linkedParent, "private");
  fs.mkdirSync(realParent, { mode: 0o700 });
  fs.mkdirSync(join(realParent, "private"), { mode: 0o700 });
  fs.symlinkSync(realParent, linkedParent, "dir");
  const config = {
    dataDir, chainId: "signer-symlink-parent", publicKey,
    privateKeyDer: toHex(account.privateKeyDer),
  };
  try {
    assert.throws(() => new ValidatorSignerJournal(config), { code: "SIGNER_DATA_DIR_UNSAFE" });
    assert.equal(fs.existsSync(join(realParent, "private", "validator-signer-journal.lock")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("signer rejects a private data directory beneath a writable non-sticky ancestor", { skip: process.platform === "win32" }, async () => {
  const fs = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ValidatorSignerJournal } = await import("../node/validator-signer-journal.js");
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const root = fs.mkdtempSync(join(tmpdir(), "snn-signer-writable-parent-"));
  const shared = join(root, "shared");
  const dataDir = join(shared, "private");
  fs.mkdirSync(shared, { mode: 0o700 });
  fs.mkdirSync(dataDir, { mode: 0o700 });
  fs.chmodSync(shared, 0o777);
  const config = {
    dataDir, chainId: "signer-writable-parent", publicKey,
    privateKeyDer: toHex(account.privateKeyDer),
  };
  try {
    assert.throws(() => new ValidatorSignerJournal(config), { code: "SIGNER_DATA_DIR_UNSAFE" });
    assert.equal(fs.existsSync(join(dataDir, "validator-signer-journal.lock")), false);
  } finally {
    fs.chmodSync(shared, 0o700);
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test("external signer retry after an ambiguous provider outcome reuses the durable intent", async () => {
  const fs = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ValidatorSignerJournal } = await import("../node/validator-signer-journal.js");
  const { voteMessage } = await import("../chain/core.js");
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const privateKeyDer = toHex(account.privateKeyDer);
  const chainId = "provider-ambiguous-outcome-test";
  const dataDir = fs.mkdtempSync(join(tmpdir(), "snn-provider-ambiguous-"));
  const envelope = {
    version: 1, chainId, validator: publicKey,
    height: 3, round: 2, operation: "precommit", targetHash: "a".repeat(64),
  };
  const message = voteMessage(chainId, "precommit", 3, 2, envelope.targetHash);
  let providerCalls = 0;
  const signMessage = async (preimage) => {
    providerCalls += 1;
    const signature = await signText(privateKeyDer, preimage);
    if (providerCalls === 1) {
      // Model a signer that completed the cryptographic operation but whose
      // response was lost before the journal could persist the signature.
      throw new Error("simulated response lost after signing");
    }
    return signature;
  };
  try {
    const first = new ValidatorSignerJournal({ dataDir, chainId, publicKey, signMessage });
    await assert.rejects(first.sign(envelope), /simulated response lost/);
    const intent = first.historySnapshot({ challenge: "b".repeat(64), maxRecords: 8 });
    assert.equal(intent.recordCount, 1);
    assert.equal(intent.records[0].status, "intent");
    await first.closeAsync();

    const restarted = new ValidatorSignerJournal({ dataDir, chainId, publicKey, signMessage });
    const recovered = await restarted.sign(envelope);
    assert.equal(providerCalls, 2, "recovery retries the exact same Ed25519 preimage");
    assert.equal(await verifyText(publicKey, message, recovered), true);
    assert.equal(await restarted.sign(envelope), recovered,
      "once persisted, exact retry returns the original signature without another provider call");
    assert.equal(providerCalls, 2);
    await assert.rejects(
      restarted.sign({ ...envelope, targetHash: "c".repeat(64) }),
      { code: "SIGNER_ANTI_EQUIVOCATION_CONFLICT" },
    );
    await restarted.closeAsync();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("durable signer journal accepts an external key provider without retaining private key material", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ValidatorSignerJournal } = await import("../node/validator-signer-journal.js");
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const privateKeyDer = toHex(account.privateKeyDer);
  const dataDir = mkdtempSync(join(tmpdir(), "snn-provider-signer-"));
  const message = {
    version: 1, chainId: "provider-signer-test", validator: publicKey,
    height: 2, round: 1, operation: "precommit", targetHash: "f".repeat(64),
  };
  let providerCalls = 0;
  const signMessage = async (preimage) => {
    providerCalls += 1;
    return signText(privateKeyDer, preimage);
  };
  try {
    const signer = new ValidatorSignerJournal({
      dataDir, chainId: message.chainId, publicKey, signMessage,
    });
    assert.equal(Object.hasOwn(signer, "privateKeyDer"), false);
    const signature = await signer.sign(message);
    assert.equal(providerCalls, 1);
    assert.equal(await verifyText(publicKey,
      (await import("../chain/core.js")).voteMessage(message.chainId, "precommit", message.height, message.round, message.targetHash),
      signature), true);
    assert.equal(await signer.sign(message), signature, "replayed signed intent must not call the provider again");
    assert.equal(providerCalls, 1);
    await signer.closeAsync();

    const restarted = new ValidatorSignerJournal({
      dataDir, chainId: message.chainId, publicKey, signMessage,
    });
    assert.equal(await restarted.sign(message), signature, "restart must recover the exact provider signature");
    assert.equal(providerCalls, 1, "recovered signature must be verified without re-signing");
    await restarted.closeAsync();
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("durable signer journal rejects ambiguous or mixed software/external key configuration", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ValidatorSignerJournal } = await import("../node/validator-signer-journal.js");
  const account = await createAccount();
  const dataDir = mkdtempSync(join(tmpdir(), "snn-provider-config-"));
  const config = {
    dataDir, chainId: "provider-config-test",
    publicKey: toHex(account.publicKey), privateKeyDer: toHex(account.privateKeyDer),
  };
  try {
    assert.throws(() => new ValidatorSignerJournal({ ...config, privateKeyDer: undefined }), /configuration is invalid/);
    assert.throws(() => new ValidatorSignerJournal({
      ...config, signMessage: async () => "0".repeat(128),
    }), /configuration is invalid/);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});


test("durable signer rejects malformed UTF-8 journal bytes and preserves the corrupt file", async () => {
  const fs = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ValidatorSignerJournal } = await import("../node/validator-signer-journal.js");
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const privateKeyDer = toHex(account.privateKeyDer);
  const chainId = "strict-journal-utf8-test";
  const dataDir = fs.mkdtempSync(join(tmpdir(), "snn-signer-utf8-"));
  const journalPath = join(dataDir, "validator-signer-journal.json");
  const envelope = {
    version: 1, chainId, validator: publicKey,
    height: 1, round: 0, operation: "prevote", targetHash: "a".repeat(64),
  };
  try {
    const signer = new ValidatorSignerJournal({ dataDir, chainId, publicKey, privateKeyDer });
    await signer.sign(envelope);
    signer.close();
    const corrupt = Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]);
    fs.writeFileSync(journalPath, corrupt);
    assert.throws(
      () => new ValidatorSignerJournal({ dataDir, chainId, publicKey, privateKeyDer }),
      { message: "SIGNER_JOURNAL_CORRUPT" },
    );
    assert.deepEqual(fs.readFileSync(journalPath), corrupt,
      "startup must preserve corrupt signer evidence for operator recovery");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("durable signer rejects a UTF-8 BOM instead of silently normalizing the journal", async () => {
  const fs = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ValidatorSignerJournal } = await import("../node/validator-signer-journal.js");
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const privateKeyDer = toHex(account.privateKeyDer);
  const chainId = "strict-journal-bom-test";
  const dataDir = fs.mkdtempSync(join(tmpdir(), "snn-signer-bom-"));
  const journalPath = join(dataDir, "validator-signer-journal.json");
  try {
    const signer = new ValidatorSignerJournal({ dataDir, chainId, publicKey, privateKeyDer });
    signer.close();
    const bom = Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d]);
    fs.writeFileSync(journalPath, bom);
    assert.throws(
      () => new ValidatorSignerJournal({ dataDir, chainId, publicKey, privateKeyDer }),
      { message: "SIGNER_JOURNAL_CORRUPT" },
    );
    assert.deepEqual(fs.readFileSync(journalPath), bom);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});


test("validator signer journal enforces absolute byte and retained-record ceilings", async () => {
  const { mkdtempSync, rmSync, writeFileSync, truncateSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ValidatorSignerJournal } = await import("../node/validator-signer-journal.js");
  const account = await createAccount();
  const chainId = "signer-journal-resource-limits";
  const publicKey = toHex(account.publicKey);
  const privateKeyDer = toHex(account.privateKeyDer);
  const maxBytes = 16 * 1024 * 1024;

  const oversizedDir = mkdtempSync(join(tmpdir(), "snn-signer-journal-oversized-"));
  try {
    const path = join(oversizedDir, "validator-signer-journal.json");
    writeFileSync(path, "{}");
    truncateSync(path, maxBytes + 1);
    assert.throws(
      () => new ValidatorSignerJournal({ dataDir: oversizedDir, chainId, publicKey, privateKeyDer }),
      { message: "SIGNER_JOURNAL_CORRUPT" },
      "oversized persisted history must fail closed before parsing",
    );
  } finally {
    rmSync(oversizedDir, { recursive: true, force: true });
  }

  const boundedDir = mkdtempSync(join(tmpdir(), "snn-signer-journal-write-limit-"));
  let signer;
  try {
    signer = new ValidatorSignerJournal({ dataDir: boundedDir, chainId, publicKey, privateKeyDer });
    assert.throws(
      () => signer.persist({
        version: 1, chainId, publicKey,
        records: { oversized: "x".repeat(maxBytes) },
      }),
      { message: "SIGNER_JOURNAL_SIZE_LIMIT" },
      "new journal state must be bounded before creating a temporary file",
    );
    assert.throws(
      () => signer.persist({
        version: 1, chainId, publicKey,
        records: Object.fromEntries(Array.from({ length: 10_001 }, (_, index) => [String(index), null])),
      }),
      { message: "SIGNER_JOURNAL_RECORD_LIMIT" },
      "the retained record ceiling must be enforced before serialization",
    );
  } finally {
    if (signer) await signer.closeAsync();
    rmSync(boundedDir, { recursive: true, force: true });
  }
});


test("signer journal exposes missing-at-startup evidence without treating it as enrollment", async () => {
  const { mkdtempSync, rmSync, unlinkSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ValidatorSignerJournal } = await import("../node/validator-signer-journal.js");
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const privateKeyDer = toHex(account.privateKeyDer);
  const chainId = "signer-first-use-signal-test";
  const dataDir = mkdtempSync(join(tmpdir(), "snn-first-use-signal-"));
  const journalPath = join(dataDir, "validator-signer-journal.json");
  try {
    const first = new ValidatorSignerJournal({ dataDir, chainId, publicKey, privateKeyDer });
    assert.equal(first.journalWasMissingAtStartup, true,
      "first-use signal must be explicit for the external startup reconciler");
    first.persist(first.state);
    first.close();

    const restarted = new ValidatorSignerJournal({ dataDir, chainId, publicKey, privateKeyDer });
    assert.equal(restarted.journalWasMissingAtStartup, false,
      "a present journal must not be mistaken for first use");
    restarted.close();

    unlinkSync(journalPath);
    const missingAgain = new ValidatorSignerJournal({ dataDir, chainId, publicKey, privateKeyDer });
    assert.equal(missingAgain.journalWasMissingAtStartup, true,
      "journal loss is surfaced as missing evidence, not silently classified as safe enrollment");
    missingAgain.close();
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
