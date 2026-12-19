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
} from "../chain/core.js";
import { proposerFor } from "../chain/weights.js";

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
  return { consensus, sent };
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
    assert.equal(sent[0].path, "consensus/proposal");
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
