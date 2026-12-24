import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode } from "../node/node.js";
import { createGenesisConfig } from "../chain/core.js";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";

async function makeGenesis(chainId = "snn-authority-wiring") {
  const keys = [];
  for (let i = 0; i < 2; i++) keys.push(await generateValidatorKey());
  return createGenesisConfig({
    chainId,
    timestamp: Date.now() - 60_000,
    allocations: [],
    validators: keys.map((k) => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE })),
    maxShareBps: 4000,
    rules: "hybrid-v1",
    powTarget: "0000" + "f".repeat(60),
  });
}

const VALID_ROSTER = {
  CONSENSUS: { key: "k-consensus", host: "h1" },
  NETWORK: { key: "k-network", host: "h2" },
  WALLET: { key: "k-wallet", host: "h3" },
  TREASURY: { key: "k-treasury", host: "h4" },
};

test("ChainNode starts with a valid authority roster", async () => {
  const dir = mkdtempSync(join(tmpdir(), "authw-"));
  try {
    const g = await makeGenesis();
    const logs = [];
    const node = new ChainNode({ dataDir: dir, genesis: g, authorityRoster: VALID_ROSTER, log: (m) => logs.push(m) });
    await node.init();
    assert.equal(node.initialized, true);
    assert.equal(node.authorityKey("CONSENSUS"), "k-consensus");
    assert.equal(node.isAuthorityKey("CONSENSUS", "k-consensus"), true);
    assert.equal(node.isAuthorityKey("CONSENSUS", "wrong"), false);
    assert.throws(() => node.assertAuthority("CONSENSUS", "wrong"), (e) => e.code === "BAD_AUTHORITY");
    await node.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ChainNode refuses to start on missing authority", async () => {
  const dir = mkdtempSync(join(tmpdir(), "authw-"));
  try {
    const g = await makeGenesis();
    const bad = {
      CONSENSUS: { key: "k1", host: "h1" },
      NETWORK: { key: "k2", host: "h2" },
      WALLET: { key: "k3", host: "h3" },
    };
    const node = new ChainNode({ dataDir: dir, genesis: g, authorityRoster: bad });
    await assert.rejects(() => node.init(), (e) => e.code === "BAD_ROSTER");
    assert.equal(node.initialized, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ChainNode refuses to start on shared key between authorities", async () => {
  const dir = mkdtempSync(join(tmpdir(), "authw-"));
  try {
    const g = await makeGenesis();
    const bad = {
      CONSENSUS: { key: "shared", host: "h1" },
      NETWORK: { key: "shared", host: "h2" },
      WALLET: { key: "k3", host: "h3" },
      TREASURY: { key: "k4", host: "h4" },
    };
    const node = new ChainNode({ dataDir: dir, genesis: g, authorityRoster: bad });
    await assert.rejects(() => node.init(), (e) => e.code === "BAD_ROSTER");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ChainNode refuses to start when roster file is missing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "authw-"));
  try {
    const g = await makeGenesis();
    const node = new ChainNode({ dataDir: dir, genesis: g, authorityRosterPath: join(dir, "no-such-roster.json") });
    await assert.rejects(() => node.init(), (e) => e.code === "BAD_ROSTER");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ChainNode refuses to start on malformed roster file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "authw-"));
  try {
    const g = await makeGenesis();
    const p = join(dir, "roster.json");
    writeFileSync(p, "{not json", "utf8");
    const node = new ChainNode({ dataDir: dir, genesis: g, authorityRosterPath: p });
    await assert.rejects(() => node.init(), (e) => e.code === "BAD_ROSTER");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ChainNode keeps legacy behaviour when no roster configured, with warning", async () => {
  const dir = mkdtempSync(join(tmpdir(), "authw-"));
  try {
    const g = await makeGenesis();
    const logs = [];
    const node = new ChainNode({ dataDir: dir, genesis: g, log: (m) => logs.push(m) });
    await node.init();
    assert.equal(node.initialized, true);
    assert.equal(node.authorityKeys, null);
    assert.ok(logs.some((m) => /legacy mode/i.test(m) || /no authority roster/i.test(m)), "expected legacy-mode warning in log");
    await node.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ChainNode loads roster from testnetConfig settings", async () => {
  const dir = mkdtempSync(join(tmpdir(), "authw-"));
  try {
    const g = await makeGenesis();
    const node = new ChainNode({
      dataDir: dir,
      genesis: g,
      testnetConfig: { chainId: "snn-testnet-1", authorityRoster: VALID_ROSTER },
    });
    await node.init();
    assert.equal(node.authorityKey("TREASURY"), "k-treasury");
    await node.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
