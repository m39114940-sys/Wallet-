import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, copyFileSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode } from "../../node/node.js";
import { createGenesisConfig } from "../../chain/core.js";
import { DEFAULT_STAKE, generateValidatorKey } from "../../node/tools.js";

test("B69 crash: truncated chain.json restores from backup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b69-crash-"));
  try {
    const validator = await generateValidatorKey();
    const genesis = createGenesisConfig({ chainId: "b69-crash", timestamp: Date.now(), allocations: [], validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }], maxShareBps: 10000 });
    const first = new ChainNode({ dataDir: dir, genesis, validator });
    await first.init();
    await first.close();
    copyFileSync(join(dir, "chain.json"), join(dir, "chain.json.bak"));
    writeFileSync(join(dir, "chain.json"), "{\"half written", "utf8");
    const second = new ChainNode({ dataDir: dir, genesis, validator });
    await second.init();
    assert.equal(second.blocks.length, 1);
    await second.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B69 crash: corrupt chain.json with no backup refuses to start", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b69-crash2-"));
  try {
    const validator = await generateValidatorKey();
    const genesis = createGenesisConfig({ chainId: "b69-crash2", timestamp: Date.now(), allocations: [], validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }], maxShareBps: 10000 });
    const first = new ChainNode({ dataDir: dir, genesis, validator });
    await first.init();
    await first.close();
    writeFileSync(join(dir, "chain.json"), "{\"half written", "utf8");
    const second = new ChainNode({ dataDir: dir, genesis, validator });
    await assert.rejects(second.init(), (err) => err && err.code === "CHAIN_STORAGE_CORRUPT");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B69 crash: truncated wallet file handled by recoverWallet", async () => {
  const { recoverWallet } = await import("../../node/wallet-storage.js");
  const dir = mkdtempSync(join(tmpdir(), "b69-wallet-"));
  try {
    const fp = join(dir, "wallet.json");
    const { atomicWrite } = await import("../../node/wallet-storage.js");
    atomicWrite(fp, "{\"version\":1,\"createdAt\":1,\"accounts\":[],\"metadata\":null}");
    copyFileSync(fp, fp + ".bak");
    writeFileSync(fp, "{\"version\":1", "utf8");
    const res = recoverWallet(fp);
    assert.equal(res.recovered, true);
    assert.equal(res.source, "backup");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
