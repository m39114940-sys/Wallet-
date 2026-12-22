// Idle validators must not burn rounds: independent idle timeouts make validators drift to
// different rounds, so a later transaction never finds a round with proposer and quorum.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";
import { Consensus } from "../chain/consensus.js";
import { createGenesisConfig, genesisBlock, genesisState } from "../chain/core.js";

async function fixture(roundMs) {
  const keys = [];
  for (let i = 0; i < 4; i++) keys.push(await generateValidatorKey());
  const config = createGenesisConfig({
    chainId: "snn-idle-rounds",
    timestamp: 1_700_000_000,
    allocations: [],
    validators: keys.map((k) => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE })),
    maxShareBps: 4000,
  });
  const sent = [];
  const node = {
    genesis: config,
    tip: { height: 0, hash: genesisBlock(config).hash, timestamp: config.timestamp },
    state: genesisState(config),
    gossip: (path, body) => sent.push(body),
    pending: false,
    hasPendingWork() { return this.pending; },
    pendingEvidence: async () => [],
    assemble: async () => {
      throw new Error("not used");
    },
  };
  // Use a validator that is not the proposer for round 0, so pending work here tests the
  // round timer and never triggers block assembly.
  const probe = new Consensus({ node, keys: keys[0], roundMs });
  probe.ensureHeight();
  const key = probe.isProposer(probe.round) ? keys[1] : keys[0];
  const consensus = new Consensus({ node, keys: key, roundMs });
  consensus.ensureHeight();
  return { consensus, node, sent };
}

test("an idle validator keeps its round and sends no timeout votes", async () => {
  const { consensus, sent } = await fixture(5);
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => setTimeout(resolve, 8));
    await consensus.tick();
  }
  assert.equal(consensus.round, 0);
  assert.equal(consensus.sent.size, 0);
  assert.equal(sent.length, 0);
});

test("work arriving after an idle period gets a full round before timeout", async () => {
  const { consensus, node } = await fixture(10_000);
  consensus.roundStarted = Date.now() - 60_000;
  await consensus.tick();
  assert.equal(consensus.round, 0);
  // The idle tick refreshed the timer, so pending work does not cause an immediate timeout.
  node.pending = true;
  await consensus.tick();
  assert.equal(consensus.round, 0);
  assert.ok(Date.now() - consensus.roundStarted < 1_000);
});

test("a validator that already voted in the round still times out and advances", async () => {
  const { consensus } = await fixture(5);
  await consensus.vote("prevote", 0, "ab".repeat(32));
  await new Promise((resolve) => setTimeout(resolve, 10));
  await consensus.tick();
  assert.ok(consensus.round >= 1);
});
