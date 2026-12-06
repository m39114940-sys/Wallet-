import { test } from "node:test";
import assert from "node:assert/strict";
import { createGenesisConfig, genesisBlock, RULES_HYBRID } from "../chain/core.js";
import { createLocalStateCache, verifyLocalStateCache } from "../chain/local-state-cache.js";
import { canonicalJson, sha256Hex } from "../chain/crypto.js";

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

test("local cache rejects validator-state tampering even when the unkeyed digest is recomputed", async () => {
  const { config, blocks } = fixture();
  const cache = await createLocalStateCache({ blocks, config });
  const changed = structuredClone(cache);
  changed.state.validators.stakes[0][1] = "999999999";
  changed.stateDigest = sha256Hex(canonicalJson(changed.state));
  await assert.rejects(
    verifyLocalStateCache({ cache: changed, blocks, config }),
    (error) => error.code === "CACHE_STATE_MISMATCH",
  );
});

test("local cache rejects EVM-state tampering even when the unkeyed digest is recomputed", async () => {
  const evmAddress = "0x" + "1".repeat(40);
  const config = createGenesisConfig({
    chainId: "snn-local-cache-evm-test",
    timestamp: 2,
    allocations: [ADDRESS],
    validators: [{ publicKey: VALIDATOR, stake: "1000000" }],
    rules: RULES_HYBRID,
    powTarget: "f".repeat(64),
    stateRootV1: true,
    evmAllocations: { [evmAddress]: "500" },
  });
  const blocks = [genesisBlock(config)];
  const cache = await createLocalStateCache({ blocks, config });
  const changed = structuredClone(cache);
  changed.state.evm.accounts[0][2] = "999999";
  changed.stateDigest = sha256Hex(canonicalJson(changed.state));
  await assert.rejects(
    verifyLocalStateCache({ cache: changed, blocks, config }),
    (error) => error.code === "CACHE_STATE_MISMATCH",
  );
});
