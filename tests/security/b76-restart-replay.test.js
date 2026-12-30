import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode } from "../../node/node.js";
import { applyBlock, createGenesisConfig, txId } from "../../chain/core.js";
import { DEFAULT_STAKE, generateValidatorKey } from "../../node/tools.js";
import { makeAccount, signedTransfer } from "../helpers.js";

async function makeGenesis(chainId, allocations) {
  const validator = await generateValidatorKey();
  const genesis = createGenesisConfig({
    chainId,
    timestamp: Date.now(),
    allocations,
    validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }],
    maxShareBps: 10_000,
  });
  return { genesis, validator };
}

test("B76 restart: a submitted tx is not re-accepted after restart, new tx is accepted", async () => {
  const chainId = "snn-b76-restart";
  const alice = await makeAccount(chainId);
  const bob = await makeAccount(chainId);
  const { genesis, validator } = await makeGenesis(chainId, [alice.address, bob.address]);
  const dir = mkdtempSync(join(tmpdir(), "snn-b76-restart-"));
  try {
    const node = new ChainNode({ dataDir: dir, genesis, validator });
    await node.init();
    const tx = await signedTransfer(alice, bob.address, "1", 0);
    const id = txId(tx);
    assert.equal((await node.submitTx(tx)).status, "accepted");
    node.stop();
    await node.close().catch(() => {});

    const restarted = new ChainNode({ dataDir: dir, genesis, validator });
    await restarted.init();
    const replay = await restarted.submitTx(tx);
    assert.notEqual(replay.status, "accepted", "replayed tx must not be accepted again");
    const fresh = await signedTransfer(alice, bob.address, "1", 1);
    assert.equal((await restarted.submitTx(fresh)).status, "accepted");
    restarted.stop();
    await restarted.close().catch(() => {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});