import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode } from "../node/node.js";
import { createGenesisConfig } from "../chain/core.js";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";

test("node owns a persistent verifier secret and replay ledger across orderly restart", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "snn-admission-node-lifecycle-"));
  const validator = await generateValidatorKey();
  const genesis = createGenesisConfig({
    chainId: "snn-admission-lifecycle-test",
    timestamp: Date.now(),
    allocations: [],
    validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }],
    maxShareBps: 10_000,
  });
  let node = new ChainNode({ dataDir, genesis, validator });
  try {
    await node.init();
    assert.equal(Buffer.isBuffer(node.admissionSecret), true);
    assert.equal(node.admissionSecret.length, 32);
    assert.equal(node.admissionReplayLedger.size, 0);
    assert.equal(lstatSync(join(dataDir, "p2p-admission-hmac.key")).isFile(), true);

    node.admissionReplayLedger.consume({
      challengeNonce: "ab".repeat(16),
      expiresAt: Date.now() + 30_000,
      proofDigest: "cd".repeat(32),
    });
    const originalSecret = Buffer.from(node.admissionSecret);
    await node.close();

    node = new ChainNode({ dataDir, genesis, validator });
    await node.init();
    assert.deepEqual(node.admissionSecret, originalSecret);
    assert.equal(node.admissionReplayLedger.size, 1);
    assert.throws(() => node.admissionReplayLedger.consume({
      challengeNonce: "ab".repeat(16),
      expiresAt: Date.now() + 30_000,
      proofDigest: "ef".repeat(32),
    }), { code: "ADMISSION_REPLAY_DETECTED" });
  } finally {
    if (node.storageLock.token !== null) await node.close().catch(() => {});
    rmSync(dataDir, { recursive: true, force: true });
  }
});
