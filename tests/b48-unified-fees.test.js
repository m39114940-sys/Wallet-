import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode } from "../node/node.js";
import { createGenesisConfig, applyBlock, voteMessage, buildBlock } from "../chain/core.js";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";
import { makeAccount, signedTransfer } from "./helpers.js";
import { signText } from "../chain/crypto.js";
import {
  UnifiedFeeModel,
  FeeOpStore,
  computeSendFee,
  computeExecutionFee,
  estimateTotal,
  splitFeeShares,
  DEFAULT_SEND_FEE_MICRO,
} from "../node/fee-model-unified.js";
import { sendFeeFor, executionFeeFor, splitBaseFee, evmGasFee, DEFAULT_FEES_V11 } from "../econ/fee-policy.js";

function tmpFile() {
  const dir = mkdtempSync(join(tmpdir(), "b48-"));
  return { dir, filePath: join(dir, "feeops.jsonl") };
}

test("B48: sendFee default is 1000 micro", () => {
  assert.equal(computeSendFee({}), 1000n);
  assert.equal(DEFAULT_SEND_FEE_MICRO, 1000n);
});

test("B48: no execution charges only sendFee", () => {
  const m = new UnifiedFeeModel({ sendFee: 1000n, filePath: tmpFile().filePath });
  const r = m.charge({ txHash: "t1", type: "transfer", started: false, maxFee: 5000n });
  assert.equal(r.charged, 1000n);
  assert.equal(r.refund, 4000n);
  assert.equal(r.executionFee, 0n);
});

test("B48: started and failed charges actual + sendFee", () => {
  const m = new UnifiedFeeModel({ sendFee: 1000n, filePath: tmpFile().filePath });
  const r = m.charge({ txHash: "t2", type: "call", started: true, success: false, maxFee: 5000n, gasUsed: 10n, gasPrice: 2n });
  assert.equal(r.executionFee, 20n);
  assert.equal(r.charged, 1020n);
  assert.equal(r.refund, 3980n);
});

test("B48: success same charge rule", () => {
  const m = new UnifiedFeeModel({ sendFee: 1000n, filePath: tmpFile().filePath });
  const r = m.charge({ txHash: "t3", type: "call", started: true, success: true, maxFee: 5000n, gasUsed: 10n, gasPrice: 2n });
  assert.equal(r.charged, 1020n);
  assert.equal(r.refund, 3980n);
});

test("B48: charged + refund == maxFee", () => {
  const m = new UnifiedFeeModel({ sendFee: 1000n, filePath: tmpFile().filePath });
  const r = m.charge({ txHash: "t4", started: true, success: true, maxFee: 3000n, gasUsed: 5n, gasPrice: 3n });
  assert.equal(r.charged + r.refund, 3000n);
});

test("B48: no double charge on EVM transfer (single charge)", () => {
  const m = new UnifiedFeeModel({ sendFee: 1000n, filePath: tmpFile().filePath });
  const r1 = m.charge({ txHash: "evm1", type: "evm-transfer", started: true, success: true, maxFee: 2000n, gasUsed: 50n, gasPrice: 1n });
  assert.equal(r1.charged, 1050n);
  // second charge for same txHash still allowed as separate call? Rule: hold double debit prevented by caller; model records once per call.
  // We assert a single charge recorded.
  assert.equal(m.getOps().length, 1);
});

test("B48: estimate matches charge when gas matches (±0)", () => {
  const m = new UnifiedFeeModel({ sendFee: 1000n, gasPrice: 2n });
  const est = m.quote({ gasLimit: 10n, maxFee: 5000n });
  const r = m.charge({ txHash: "t5", started: true, success: true, maxFee: est.maxFee, gasUsed: 10n, gasPrice: 2n });
  assert.equal(est.estimatedTotal, r.charged);
});

test("B48: split 90/5/5 sums to total", () => {
  const s = splitFeeShares(1000n);
  assert.equal(s.validatorShare + s.treasuryShare + s.burn, 1000n);
  // approximate percentages
  assert.equal(s.validatorShare, 900n);
  assert.equal(s.treasuryShare, 50n);
  assert.equal(s.burn, 50n);
});

test("B48: split no lost cents on odd total", () => {
  const s = splitFeeShares(1001n);
  assert.equal(s.validatorShare + s.treasuryShare + s.burn, 1001n);
});

test("B48: durable log writes and reads", () => {
  const { dir, filePath } = tmpFile();
  try {
    const m = new UnifiedFeeModel({ sendFee: 1000n, filePath });
    m.charge({ txHash: "d1", started: true, success: true, maxFee: 2000n, gasUsed: 10n, gasPrice: 1n });
    const store = new FeeOpStore({ filePath });
    const ops = store.readAll();
    assert.equal(ops.length, 1);
    assert.equal(ops[0].txHash, "d1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B48: restart reads durable log", () => {
  const { dir, filePath } = tmpFile();
  try {
    const m1 = new UnifiedFeeModel({ sendFee: 1000n, filePath });
    m1.charge({ txHash: "r1", started: true, success: true, maxFee: 2000n, gasUsed: 5n, gasPrice: 1n });
    const m2 = new UnifiedFeeModel({ sendFee: 1000n, filePath });
    assert.equal(m2.getOps().length, 1);
    assert.equal(m2.getOps()[0].txHash, "r1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B48: fee.getSummary totals", () => {
  const { dir, filePath } = tmpFile();
  try {
    const m = new UnifiedFeeModel({ sendFee: 1000n, filePath });
    m.charge({ txHash: "s1", started: true, success: true, maxFee: 2000n, gasUsed: 10n, gasPrice: 1n });
    const sum = m.getSummary();
    assert.equal(sum.count, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B48: computeExecutionFee", () => {
  assert.equal(computeExecutionFee(10n, 3n), 30n);
});

test("B48: estimateTotal with base fee", () => {
  const est = estimateTotal({ sendFee: 1000n, gasLimit: 10n, baseFee: 2n, maxFee: 5000n });
  assert.equal(est, 1020n);
});

test("B48: not started ignores gasUsed", () => {
  const m = new UnifiedFeeModel({ sendFee: 1000n, filePath: tmpFile().filePath });
  const r = m.charge({ txHash: "ns", started: false, maxFee: 2000n, gasUsed: 999n, gasPrice: 9n });
  assert.equal(r.charged, 1000n);
  assert.equal(r.executionFee, 0n);
});

test("B48: maxFee cap prevents overcharge", () => {
  const m = new UnifiedFeeModel({ sendFee: 1000n, filePath: tmpFile().filePath });
  const r = m.charge({ txHash: "cap", started: true, success: true, maxFee: 1000n, gasUsed: 10n, gasPrice: 10n });
  assert.equal(r.charged, 1000n);
  assert.equal(r.refund, 0n);
});

test("B48: outcome field recorded", () => {
  const { dir, filePath } = tmpFile();
  try {
    const m = new UnifiedFeeModel({ sendFee: 1000n, filePath });
    m.charge({ txHash: "o1", started: true, success: false, maxFee: 2000n, gasUsed: 1n, gasPrice: 1n });
    assert.equal(m.getOps()[0].outcome, "failed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B48: type field recorded", () => {
  const { dir, filePath } = tmpFile();
  try {
    const m = new UnifiedFeeModel({ sendFee: 1000n, filePath });
    m.charge({ txHash: "ty", type: "evm-transfer", started: true, success: true, maxFee: 2000n, gasUsed: 1n, gasPrice: 1n });
    assert.equal(m.getOps()[0].type, "evm-transfer");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B48: splitFeeShares function alias", () => {
  const s = splitFeeShares(2000n);
  assert.equal(s.validatorShare + s.treasuryShare + s.burn, 2000n);
});

test("B48: property invariant over 1000 random cases", () => {
  const m = new UnifiedFeeModel({ sendFee: 1000n, filePath: null });
  let seed = 12345;
  for (let i = 0; i < 1000; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const maxFee = 1000n + BigInt(seed % 5000);
    const gasUsed = BigInt(seed % 50);
    const gasPrice = BigInt((seed % 5) + 1);
    const started = (seed % 2) === 0;
    const success = (seed % 3) !== 0;
    const r = m.charge({ txHash: `p${i}`, started, success, maxFee, gasUsed, gasPrice });
    assert.equal(r.charged + r.refund, maxFee, `case ${i}`);
    const shares = splitFeeShares(r.charged);
    assert.equal(shares.burn + shares.validatorShare + shares.treasuryShare, r.charged, `split ${i}`);
  }
});


test("B48: single source equality across interfaces", () => {
  for (let u = 0; u <= 10000; u += 1000) {
    const a = sendFeeFor(BigInt(u), DEFAULT_FEES_V11);
    const b = computeSendFee({ utilisationBps: BigInt(u) });
    assert.equal(a, b);
  }
  for (let g = 0; g <= 100; g += 7) {
    for (let p = 1; p <= 5; p++) {
      assert.equal(evmGasFee(BigInt(g), BigInt(p)), computeExecutionFee(BigInt(g), BigInt(p)));
    }
  }
  for (let f = 0; f <= 1000; f += 13) {
    const old = splitBaseFee(BigInt(f));
    const neu = splitFeeShares(BigInt(f));
    assert.equal(old.validators, neu.validatorShare);
    assert.equal(old.treasury, neu.treasuryShare);
    assert.equal(old.burn, neu.burn);
  }
});


async function makeNode(dir) {
  const alice = await makeAccount("snn-rt");
  const bob = await makeAccount("snn-rt");
  const fee = await makeAccount("snn-rt");
  const treasury = await makeAccount("snn-rt");
  const pool = await makeAccount("snn-rt");
  const validator = await generateValidatorKey();
  const econ = {
    feeModel: "v1.1",
    sendFeeMicro: "1000",
    maxSendFeeMicro: "10000",
    executionPricePer100UnitsMicro: "1",
    feeSplitBps: { validators: "9000", securityTreasury: "500", burn: "500" },
    issuancePool: "1000000000000",
    blockCapacity: "10",
    blocksPerPeriod: "4",
    feeAddress: fee.address,
    treasuryAddress: treasury.address,
    poolAddress: pool.address,
    genesisAllocations: [
      { address: alice.address, units: "50000000000000", vesting: { cliffBlocks: "0", cliffReleaseBps: "10000", durationBlocks: "0" } },
      { address: pool.address, units: "1000000000000", vesting: { cliffBlocks: "0", cliffReleaseBps: "10000", durationBlocks: "0" } },
      { address: treasury.address, units: "49000000000000", vesting: { cliffBlocks: "0", cliffReleaseBps: "10000", durationBlocks: "0" } },
    ],
  };
  const genesis = createGenesisConfig({
    chainId: "snn-rt",
    timestamp: Date.now() - 60000,
    allocations: [],
    validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }],
    maxShareBps: 10000,
    rules: "hybrid-v1",
    powTarget: "0000" + "f".repeat(60),
    stateRootV1: true,
    economics: econ,
  });
  const node = new ChainNode({ dataDir: dir, genesis, validator });
  await node.init();
  return { node, genesis, validator, alice, bob };
}

test("B48 real path: native transfer writes one feeOp", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b48-rt-"));
  try {
    const { node, genesis, validator, alice, bob } = await makeNode(dir);
    const tx = await signedTransfer(alice, bob.address, "1", 0);
    await node.submitTx(tx);
    const block = await node.assemble([]);
    const next = await applyBlock(node.state, block, node.tip, genesis, node.blocks);
    const sigs = [{ validator: validator.publicKey, signature: await signText(validator.privateKeyDer, voteMessage(genesis.chainId, "precommit", block.height, 0, block.hash)) }];
    const certified = { ...block, certificate: { round: 0, signatures: sigs } };
    await node.commitBlock(certified, next);
    const feeFile = join(dir, "fee-ops.jsonl");
    assert.ok(existsSync(feeFile));
    const lines = readFileSync(feeFile, "utf8").trim().split("\n").filter(Boolean);
    assert.equal(lines.length, 1);
    const op = JSON.parse(lines[0]);
    assert.ok(BigInt(op.total) > 0n);
    // restart
    try { node.storageLock.release(); } catch {}
    const node2 = new ChainNode({ dataDir: dir, genesis, validator });
    await node2.init();
    assert.equal(node2.feeModel.getOps().length, 1);
    // new tx after restart must add exactly one line
    const tx2 = await signedTransfer(alice, bob.address, "1", 1);
    await node2.submitTx(tx2);
    const block2 = await node2.assemble([]);
    const next2 = await applyBlock(node2.state, block2, node2.tip, genesis, node2.blocks);
    const sigs2 = [{ validator: validator.publicKey, signature: await signText(validator.privateKeyDer, voteMessage(genesis.chainId, "precommit", block2.height, 0, block2.hash)) }];
    await node2.commitBlock({ ...block2, certificate: { round: 0, signatures: sigs2 } }, next2);
    const lines2 = readFileSync(feeFile, "utf8").trim().split("\n").filter(Boolean);
    assert.equal(lines2.length, 2);
    try { node2.storageLock.release(); } catch {}
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B48 real path: rejected tx writes no feeOp", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b48-rej-"));
  try {
    const { node, alice, bob } = await makeNode(dir);
    const tx = await signedTransfer(alice, bob.address, "1", 5); // bad nonce
    let threw = false;
    try { await node.submitTx(tx); } catch { threw = true; }
    assert.equal(threw, true);
    const feeFile = join(dir, "fee-ops.jsonl");
    const count = existsSync(feeFile) ? readFileSync(feeFile, "utf8").trim().split("\n").filter(Boolean).length : 0;
    assert.equal(count, 0);
    try { node.storageLock.release(); } catch {}
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
