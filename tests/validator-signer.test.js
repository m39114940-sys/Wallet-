import { test } from "node:test";
import assert from "node:assert/strict";
import { createAccount, toHex } from "../js/signing.js";
import { signText, signValidatorMessage, verifyText } from "../chain/crypto.js";
import { Consensus as ConsensusForSignerTests } from "../chain/consensus.js";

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
    assemble: async () => ({ hash: "a".repeat(64) }),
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
    assemble: async () => ({ hash: "c".repeat(64) }),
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
    const firstStore = new ConsensusSafetyStore({ dataDir: dir, chainId: "proposal-restart-test", validator: publicKey });
    firstStore.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    firstStore.beginHeight(1);
    const messages = [];
    const makeConsensus = (store, hash) => {
      const node = {
        genesis: { chainId: "proposal-restart-test" },
        tip: { height: 0 },
        storageLock: {},
        consensusSafety: store,
        pendingEvidence: async () => [],
        assemble: async () => ({ hash }),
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

    const originalHash = "c".repeat(64);
    const first = makeConsensus(firstStore, originalHash);
    await assert.rejects(first.consensus.propose(), /signer outcome unknown/);
    const originalIntent = firstStore.getProposal(1, 0);
    assert.equal(originalIntent.hash, originalHash);
    assert.deepEqual(originalIntent.block, { hash: originalHash });
    assert.equal(messages.length, 0);

    const reopenedStore = new ConsensusSafetyStore({ dataDir: dir, chainId: "proposal-restart-test", validator: publicKey });
    reopenedStore.load({ chainHeight: 0, blocks: [] });
    reopenedStore.beginHeight(1);
    signerAvailable = true;
    let assemblies = 0;
    const resumed = makeConsensus(reopenedStore, "different-assembly-hash");
    resumed.node.assemble = async () => { assemblies++; return { hash: "different-assembly-hash" }; };
    await resumed.consensus.propose();
    assert.equal(assemblies, 0, "recovery must reuse the persisted block, not reassemble");
    assert.equal(signerCalls, 2);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].payload.block.hash, originalHash);

    const conflicting = makeConsensus(reopenedStore, "d".repeat(64));
    await assert.rejects(conflicting.consensus.propose(), { code: "STORAGE_FAULT" });
    assert.equal(signerCalls, 2, "conflicting preimage must be rejected before signer invocation");
    assert.equal(messages.length, 1);
    assert.ok(conflicting.node.storageFault);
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
    assemble: async () => ({ hash: "e".repeat(64) }),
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
