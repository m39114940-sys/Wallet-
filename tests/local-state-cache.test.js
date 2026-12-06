import { test } from "node:test";
import assert from "node:assert/strict";
import { createGenesisConfig, genesisBlock } from "../chain/core.js";
import { createLocalStateCache, verifyLocalStateCache } from "../chain/local-state-cache.js";

const ADDRESS = "snn1" + "a".repeat(40);
const VALIDATOR = "1".repeat(64);

function fixture() {
  const config = createGenesisConfig({
    chainId: "snn-local-cache-test",
    timestamp: 1,
    allocations: [ADDRESS],
    validators: [{ publicKey: VALIDATOR, stake: "1000000" }],
  });
  return { config, blocks: [genesisBlock(config)] };
}

test("local state cache is deterministic and verifies against exact Genesis replay", async () => {
  const { config, blocks } = fixture();
  const first = await createLocalStateCache({ blocks, config });
  const second = await createLocalStateCache({ blocks, config });
  assert.deepEqual(first, second);
  const verified = await verifyLocalStateCache({ cache: first, blocks, config });
  assert.equal(verified.height, 0);
  assert.equal(verified.hash, blocks[0].hash);
  assert.equal(verified.state.ledger.chainId, config.chainId);
});

test("local state cache rejects a changed balance or stale digest", async () => {
  const { config, blocks } = fixture();
  const cache = await createLocalStateCache({ blocks, config });
  const changed = structuredClone(cache);
  changed.state.ledger.balances[ADDRESS] = "1";
  await assert.rejects(
    verifyLocalStateCache({ cache: changed, blocks, config }),
    (error) => error.code === "CACHE_STATE_MISMATCH",
  );
});

test("local state cache rejects a different chain identity and unknown schema fields", async () => {
  const { config, blocks } = fixture();
  const cache = await createLocalStateCache({ blocks, config });
  await assert.rejects(
    verifyLocalStateCache({ cache: { ...cache, chainId: "another-chain" }, blocks, config }),
    (error) => error.code === "CACHE_CHAIN_MISMATCH",
  );
  await assert.rejects(
    verifyLocalStateCache({ cache: { ...cache, unrecognized: true }, blocks, config }),
    (error) => error.code === "BAD_CACHE_SCHEMA",
  );
});

test("local state cache is never accepted against a different checkpoint", async () => {
  const { config, blocks } = fixture();
  const cache = await createLocalStateCache({ blocks, config });
  const wrongTip = [{ ...blocks[0], hash: "f".repeat(64) }];
  await assert.rejects(
    verifyLocalStateCache({ cache, blocks: wrongTip, config }),
    (error) => error.code === "CACHE_CHECKPOINT_MISMATCH" || error.code === "BAD_CACHE_GENESIS",
  );
});
