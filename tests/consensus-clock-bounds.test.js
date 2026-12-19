// Clock bounds: a block may not be stamped further ahead than MAX_CLOCK_DRIFT_MS.
// The audit (2026-12-19) recorded clock skew, wall-clock rollback and multi-device
// drift as uncovered. These tests pin the verdict for each of those cases so the
// behaviour is stated rather than assumed. No consensus rule is changed here.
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
} from "../chain/core.js";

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
  const consensus = new Consensus({ node, keys: keys[0], roundMs: 1e9 });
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
    assert.equal(sent.length, 1, "the proposal is signed and gossiped once");
  });
});

test("nodes whose clocks differ by more than the drift disagree about the same block", async () => {
  const timestamp = Date.now() + 60_000;
  const ahead = await withClock(60_000, async () => fixture(timestamp));
  await ahead.consensus.propose();
  assert.equal(ahead.sent.length, 1, "the node whose clock is a minute fast accepts its own block");

  const correct = await withClock(0, async () => fixture(timestamp));
  await assert.rejects(() => correct.consensus.propose(), (error) => error.code === "BAD_TIMESTAMP");
  assert.equal(correct.sent.length, 0, "a node on the correct time refuses the same block");
});

test("a clock that rolls back refuses a block it accepted before the rollback", async () => {
  const timestamp = Date.now() + 60_000;
  const { consensus, sent } = await withClock(60_000, async () => fixture(timestamp));
  await consensus.propose();
  assert.equal(sent.length, 1);

  await withClock(0, async () => {
    consensus.height = null;
    consensus.proposals.clear();
    consensus.blocks.clear();
    consensus.votes.clear();
    consensus.proposed.clear();
    consensus.ensureHeight();
    await assert.rejects(() => consensus.propose(), (error) => error.code === "BAD_TIMESTAMP");
  });
  assert.equal(sent.length, 1, "the rolled-back clock signs nothing further");
});
