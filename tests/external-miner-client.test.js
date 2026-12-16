import { test } from "node:test";
import assert from "node:assert/strict";
import { runExternalMiner } from "../node/external-miner-client.js";

test("external miner validates unique worker lane configuration before networking", async () => {
  await assert.rejects(
    runExternalMiner({ workerId: 4, workerCount: 4 }),
    { code: "MINER_CLIENT_CONFIG_INVALID" },
  );
  await assert.rejects(
    runExternalMiner({ workerId: -1, workerCount: 4 }),
    { code: "MINER_CLIENT_CONFIG_INVALID" },
  );
  await assert.rejects(
    runExternalMiner({ workerId: 0, workerCount: 65_537 }),
    { code: "MINER_CLIENT_CONFIG_INVALID" },
  );
  await assert.rejects(
    runExternalMiner({ workerId: 0, workerCount: 1, chunkSize: 0 }),
    { code: "MINER_CLIENT_CONFIG_INVALID" },
  );
});
