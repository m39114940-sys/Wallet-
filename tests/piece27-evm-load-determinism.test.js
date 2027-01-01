// Piece 27: deterministic EVM selection under different arrival orders and a bounded
// async EVM admission queue. No wall-clock assertions are made here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode } from "../node/node.js";
import { handleRpc } from "../node/jsonrpc.js";
import { attachStateRoot, blockHashOf, buildBlock } from "../chain/core.js";
import { evmEntryId } from "../chain/core.js";
import { BASE_PER_SNN, EVM_CHAIN_IDS } from "../evm/params.js";
import { signTransfer, senderOf } from "../evm/tx.js";
import { INTRINSIC_GAS } from "../evm/transfer.js";
import { RECIPIENT, blockTimestamp, makeGenesis } from "./piece25-evm-fixtures.js";

const keyOf = (seedByte) => {
  const key = new Uint8Array(32);
  key[31] = seedByte;
  return key;
};
const KEY_A = keyOf(1);
const KEY_B = keyOf(2);
const KEY_C = keyOf(3);
const KEY_D = keyOf(4);

const addressOf = (key) => senderOf(signTransfer({
  privateKey: key, nonce: 0, gasLimit: INTRINSIC_GAS, to: RECIPIENT, value: BASE_PER_SNN,
}));

const entryOf = (key, nonce, { data, value = BASE_PER_SNN, gasLimit = INTRINSIC_GAS } = {}) => {
  const tx = signTransfer({
    privateKey: key,
    nonce,
    gasLimit,
    to: RECIPIENT,
    value,
    ...(data === undefined ? {} : { data }),
  });
  return {
    ...(data === undefined ? {} : { data }),
    nonce: tx.nonce.toString(),
    gasLimit: tx.gasLimit.toString(),
    to: tx.to.toString().toLowerCase(),
    value: tx.value.toString(),
    v: tx.v.toString(),
    r: tx.r.toString(),
    s: tx.s.toString(),
  };
};

async function withNode(genesis, fn) {
  const dir = mkdtempSync(join(tmpdir(), "snn-p27-evm-"));
  const node = new ChainNode({ dataDir: dir, genesis });
  await node.init();
  try {
    return await fn(node);
  } finally {
    try { await node.close(); } catch {}
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

const sendRawViaRpc = (node, raw) => handleRpc(node, {
  jsonrpc: "2.0",
  id: 1,
  method: "eth_sendRawTransaction",
  params: [raw],
});

test("P27: EVM block selection is identical for reversed cross-sender arrival order", async () => {
  const genesis = makeGenesis("snn-p27-evm-order", {
    evmAllocations: {
      [addressOf(KEY_A)]: (100n * BASE_PER_SNN).toString(),
      [addressOf(KEY_B)]: (100n * BASE_PER_SNN).toString(),
    },
  });
  const addressA = addressOf(KEY_A);
  const addressB = addressOf(KEY_B);
  const rawFor = (key, nonce) => {
    const tx = signTransfer({ privateKey: key, nonce, gasLimit: INTRINSIC_GAS, to: RECIPIENT, value: BASE_PER_SNN, chainId: EVM_CHAIN_IDS.testnet });
    return "0x" + Buffer.from(tx.serialize()).toString("hex");
  };
  const submissions = [
    rawFor(KEY_A, 0), rawFor(KEY_A, 1), rawFor(KEY_B, 0), rawFor(KEY_B, 1),
  ];

  const collect = async (node, order) => {
    for (const index of order) {
      const sent = await sendRawViaRpc(node, submissions[index]);
      assert.equal(sent.error, undefined, JSON.stringify(sent.error));
    }
    const selected = node.selectEvmTxs();
    const keys = selected.map((entry) => ({ nonce: BigInt(entry.nonce), id: evmEntryId(entry) }));
    const block = buildBlock({
      height: 1,
      timestamp: blockTimestamp(1),
      prevHash: node.tip.hash,
      txs: [],
      evidence: [],
      evmTxs: selected,
    });
    const sealed = await attachStateRoot(node.state, block, node.tip, genesis, node.blocks);
    return { selected, keys, hash: blockHashOf(sealed) };
  };

  await withNode(genesis, async (first) => {
    await withNode(genesis, async (second) => {
      const orderA = await collect(first, [0, 1, 2, 3]);
      const orderB = await collect(second, [2, 3, 0, 1]);
      assert.deepEqual(orderA.selected, orderB.selected);
      assert.deepEqual(orderA.keys, orderB.keys);
      assert.equal(orderA.hash, orderB.hash);
      assert.deepEqual(orderA.keys.map((item) => Number(item.nonce)), [0, 0, 1, 1]);
      for (let i = 1; i < orderA.keys.length; i += 1) {
        const prev = orderA.keys[i - 1];
        const next = orderA.keys[i];
        const ordered = prev.nonce < next.nonce || (prev.nonce === next.nonce && prev.id <= next.id);
        assert.equal(ordered, true, "selected entries must be sorted by nonce then entry id");
      }
      assert.notEqual(addressA, addressB);
    });
  });
});

test("P27: concurrent async EVM admissions are bounded by the stable queue cap", async () => {
  const genesis = makeGenesis("snn-p27-evm-queue", {
    evmAllocations: {
      [addressOf(KEY_A)]: (1000n * BASE_PER_SNN).toString(),
      [addressOf(KEY_B)]: (1000n * BASE_PER_SNN).toString(),
      [addressOf(KEY_C)]: (1000n * BASE_PER_SNN).toString(),
      [addressOf(KEY_D)]: (1000n * BASE_PER_SNN).toString(),
    },
  });
  await withNode(genesis, async (node) => {
    assert.equal(node.status().evmPendingSubmissionsLimit, 256);
    const entries = [];
    // The first entry has calldata, so all following plain transfers wait behind it
    // in the ordered async queue. 65 + 64 + 64 + 64 = 257 entries exceeds the 256 cap.
    entries.push(entryOf(KEY_A, 0, { data: "0x01", value: 0n, gasLimit: 30_000n }));
    for (let nonce = 1; nonce <= 64; nonce += 1) entries.push(entryOf(KEY_A, nonce));
    for (const key of [KEY_B, KEY_C, KEY_D]) {
      for (let nonce = 0; nonce < 64; nonce += 1) entries.push(entryOf(key, nonce));
    }
    assert.equal(entries.length, 257);
    const pending = entries.map((entry) => node.submitEvmTx(entry));
    const results = await Promise.allSettled(pending);
    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");
    assert.equal(fulfilled.length, 256);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason.code, "EVM_ADMISSION_QUEUE_FULL");
    assert.equal(node.evmPendingSubmissions, 0);
    assert.equal(node.evmMempool.size, 256);
    assert.ok(node.evmMempool.size <= 5000);
    assert.ok(node.evmMempoolBytes <= node.maxMempoolBytes);
    const selected = node.selectEvmTxs();
    assert.equal(selected.length, 256);
    for (let i = 1; i < selected.length; i += 1) {
      const prev = { nonce: BigInt(selected[i - 1].nonce), id: evmEntryId(selected[i - 1]) };
      const next = { nonce: BigInt(selected[i].nonce), id: evmEntryId(selected[i]) };
      const ordered = prev.nonce < next.nonce || (prev.nonce === next.nonce && prev.id <= next.id);
      assert.equal(ordered, true);
    }
  });
});
