// Clock bounds: a block may not be stamped further ahead than MAX_CLOCK_DRIFT_MS.
// The 2026-12-19 audit recorded clock skew, wall-clock rollback and multi-device drift
// as uncovered. These tests pin the verdict for each case so the behaviour is stated
// rather than assumed. No consensus rule is changed here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";
import { Consensus } from "../chain/consensus.js";
import {
  MAX_CLOCK_DRIFT_MS,
  buildBlock,
  createGenesisConfig,
  genesisBlock,
  genesisState,
  validatorWeights,
  voteMessage,
} from "../chain/core.js";
import { signText } from "../chain/crypto.js";
import { proposerFor } from "../chain/weights.js";

// Pinned to the current consensus rule in chain/consensus.js; no rule is changed here.
const MAX_ROUND_AHEAD = 100;

// The engine reads the wall clock directly, so a test controls it by replacing Date.now.
async function withClock(offsetMs, run) {
  const realNow = Date.now;
  const base = realNow();
  Date.now = () => base + offsetMs;
  try {
    return await run(base);
  } finally {
    Date.now = realNow;
  }
}

async function fixture(timestamp) {
  // The 40% share cap needs at least three validators to be satisfiable.
  const keys = [];
  for (let i = 0; i < 4; i++) keys.push(await generateValidatorKey());
  const config = createGenesisConfig({
    chainId: "snn-clock-bounds",
    timestamp: 1_700_000_000,
    allocations: [],
    validators: keys.map((k) => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE })),
    maxShareBps: 4000,
  });
  const genesis = genesisBlock(config);
  const sent = [];
  const node = {
    genesis: config,
    tip: { height: 0, hash: genesis.hash, timestamp: config.timestamp },
    state: genesisState(config),
    blocks: new Map(),
    gossip: (path, body) => sent.push({ path, body }),
    hasPendingWork: () => true,
    pendingEvidence: async () => [],
    assemble: async () => buildBlock({ height: 1, timestamp, prevHash: genesis.hash, txs: [] }),
  };
  // propose() re-validates its own message, so the engine must hold the round's proposer key.
  const proposer = proposerFor(validatorWeights(node.state, config.maxShareBps).weights, 1, 0);
  const consensus = new Consensus({ node, keys: keys.find((k) => k.publicKey === proposer), roundMs: 1e9 });
  consensus.ensureHeight();
  return { consensus, sent, keys, node };
}

test("a block stamped beyond the allowed drift is refused before it is signed", async () => {
  await withClock(0, async (base) => {
    const { consensus, sent } = await fixture(base + MAX_CLOCK_DRIFT_MS + 5_000);
    await assert.rejects(() => consensus.propose(), (error) => error.code === "BAD_TIMESTAMP");
    assert.equal(sent.length, 0, "nothing is signed or gossiped for a far-future block");
  });
});

test("a block inside the allowed drift is proposed normally", async () => {
  await withClock(0, async (base) => {
    const { consensus, sent } = await fixture(base + MAX_CLOCK_DRIFT_MS - 1_000);
    await consensus.propose();
    assert.ok(sent.length >= 1, "the proposal is signed and gossiped");
    assert.match(sent[0].path, /consensus/);
  });
});

test("nodes whose clocks differ by more than the drift disagree about the same block", async () => {
  const timestamp = Date.now() + 60_000;
  const ahead = await withClock(60_000, async () => {
    const built = await fixture(timestamp);
    await built.consensus.propose();
    return built;
  });
  assert.ok(ahead.sent.length >= 1, "the node whose clock is a minute fast accepts its own block");

  const correct = await withClock(0, async () => {
    const built = await fixture(timestamp);
    await assert.rejects(() => built.consensus.propose(), (error) => error.code === "BAD_TIMESTAMP");
    return built;
  });
  assert.equal(correct.sent.length, 0, "a node on the correct time refuses the same block");
});

test("a clock that rolls back refuses a block it accepted before the rollback", async () => {
  const timestamp = Date.now() + 60_000;
  const built = await withClock(60_000, async () => {
    const made = await fixture(timestamp);
    await made.consensus.propose();
    return made;
  });
  assert.ok(built.sent.length >= 1);
  const before = built.sent.length;

  await withClock(0, async () => {
    built.consensus.height = null;
    built.consensus.proposals.clear();
    built.consensus.blocks.clear();
    built.consensus.votes.clear();
    built.consensus.proposed.clear();
    built.consensus.ensureHeight();
    await assert.rejects(() => built.consensus.propose(), (error) => error.code === "BAD_TIMESTAMP");
  });
  assert.equal(built.sent.length, before, "the rolled-back clock signs nothing further");
});

test("a vote more than MAX_ROUND_AHEAD rounds ahead is refused", async () => {
  await withClock(0, async (base) => {
    const { consensus, keys } = await fixture(base);
    const hash = "a".repeat(64);
    const round = consensus.round + MAX_ROUND_AHEAD + 1;
    const vote = {
      type: "prevote",
      height: consensus.height,
      round,
      blockHash: hash,
      validator: keys[0].publicKey,
      signature: await signText(
        keys[0].privateKeyDer,
        voteMessage(consensus.chainId, "prevote", consensus.height, round, hash),
      ),
    };
    await assert.rejects(() => consensus.onVote(vote), (error) => error.code === "BAD_VOTE");
    assert.equal(consensus.votes.size, 0, "the far-future vote is not stored");
  });
});

test("a vote at exactly MAX_ROUND_AHEAD rounds ahead is accepted", async () => {
  await withClock(0, async (base) => {
    const { consensus, keys } = await fixture(base);
    const hash = "b".repeat(64);
    const round = consensus.round + MAX_ROUND_AHEAD;
    const vote = {
      type: "prevote",
      height: consensus.height,
      round,
      blockHash: hash,
      validator: keys[0].publicKey,
      signature: await signText(
        keys[0].privateKeyDer,
        voteMessage(consensus.chainId, "prevote", consensus.height, round, hash),
      ),
    };
    assert.equal(await consensus.onVote(vote), "new");
  });
});

test("a proposal more than MAX_ROUND_AHEAD rounds ahead is refused before proposer checks", async () => {
  await withClock(0, async (base) => {
    const { consensus, keys, node } = await fixture(base);
    const block = { hash: "c".repeat(64) };
    const proposal = {
      height: consensus.height,
      polkaRound: -1,
      polka: [],
      block,
      from: keys[0].publicKey,
      signature: "00",
      round: consensus.round + MAX_ROUND_AHEAD + 1,
    };
    await assert.rejects(() => consensus.onProposal(proposal), (error) => error.code === "BAD_PROPOSAL");

    // At exactly the boundary the round check passes and the next check (proposer) rejects.
    const weights = validatorWeights(node.state, node.genesis.maxShareBps).weights;
    const round = consensus.round + MAX_ROUND_AHEAD;
    const proposer = proposerFor(weights, consensus.height, round);
    const wrongKey = keys.find((key) => key.publicKey !== proposer);
    await assert.rejects(
      () => consensus.onProposal({ ...proposal, round, from: wrongKey.publicKey }),
      (error) => error.code === "BAD_PROPOSER",
    );
  });
});
