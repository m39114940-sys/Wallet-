// Piece 29 Phase 6.4: fee distribution is exact and conservative. Parts sum to
// the charged amount, no part is paid twice, no reward exists without a committed
// block, and a short pool never mints.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { splitBaseFee } from "../econ/fee-policy.js";
import { splitByWorkPoints, workPointsFromCertificate, mergeWorkPoints, hasCountedHeight } from "../econ/validator-work-points.js";
import { DEFAULT_MINING_PARAMS } from "../econ/mining-emission.js";
import { minerRewardFor } from "../econ/fee-policy.js";
import { computeUnifiedFee } from "../node/dynamic-unified-fees.js";
import { FeeWiring } from "../node/fee-wiring.js";
import { addressFromPublicKey, fromHex } from "../js/signing.js";
import {
  SNN,
  MAX_SUPPLY,
  balanceDeltas,
  cleanupDir,
  commitNext,
  makeEconomicsSetup,
  snapshotBalances,
  stopAndRelease,
} from "./piece29-helpers.js";
import { signedTransfer } from "./helpers.js";

test("P29 committed fees split 90/5/5 across parent certificate work points exactly, with no double payment", async () => {
  const s = await makeEconomicsSetup({
    chainId: "snn-p29-split",
    validatorCount: 4,
    maxShareBps: 4_000,
  });
  try {
    const validatorAddrs = [];
    for (const key of s.keys) validatorAddrs.push(await addressFromPublicKey(fromHex(key.publicKey)));

    // Block 1 has no transactions; its certificate supplies work points for block 2.
    const { block: parentBlock } = await commitNext(s, { signerCount: 3 });
    assert.equal(parentBlock.certificate.signatures.length, 3);

    const first = await signedTransfer(s.alice, s.bob.address, "1", 0);
    const second = await signedTransfer(s.alice, s.bob.address, "2", 1);
    const { txId: firstId } = await s.node.submitTx(first);
    const { txId: secondId } = await s.node.submitTx(second);

    const tracked = [s.alice.address, s.bob.address, s.treasury.address, s.fee.address, s.pool.address, ...validatorAddrs];
    const before = snapshotBalances(s.node, tracked);
    const supplyBefore = s.node.state.ledger.totalBalance([]);
    const { block } = await commitNext(s, { signerCount: 3 });
    const delta = balanceDeltas(before, snapshotBalances(s.node, tracked));

    assert.equal(block.txs.length, 2);
    const chargedTotal = 2_000n;
    const split = splitBaseFee(chargedTotal);
    assert.deepEqual(split, { validators: 1_800n, treasury: 100n, burn: 100n });
    assert.equal(split.validators + split.treasury + split.burn, chargedTotal);

    assert.equal(delta[s.alice.address], -(3n * SNN + chargedTotal));
    assert.equal(delta[s.bob.address], 3n * SNN);
    assert.equal(delta[s.fee.address], 0n);
    assert.equal(delta[s.pool.address], 0n);
    assert.equal(delta[s.treasury.address], split.treasury);
    assert.equal(delta[validatorAddrs[0]], 600n);
    assert.equal(delta[validatorAddrs[1]], 600n);
    assert.equal(delta[validatorAddrs[2]], 600n);
    assert.equal(delta[validatorAddrs[3]], 0n); // did not sign parent certificate
    const sumDeltas = Object.values(delta).reduce((sum, value) => sum + value, 0n);
    assert.equal(sumDeltas, -split.burn);
    assert.equal(s.node.state.ledger.totalBalance([]), supplyBefore - split.burn);

    for (const id of [firstId, secondId]) {
      const record = s.node.settlementFor(id);
      assert.equal(record.outcome, "Committed");
      assert.equal(record.charged, "1000");
      const op = s.node.feeModel.getOps().filter((entry) => entry.txHash === id);
      assert.equal(op.length, 1);
      assert.equal(op[0].total, "1000");
      assert.equal(op[0].burn, "50");
      assert.equal(op[0].treasuryShare, "50");
      assert.equal(BigInt(op[0].validatorShare) + BigInt(op[0].treasuryShare) + BigInt(op[0].burn), 1_000n);
    }

    // An empty committed block creates no fee and pays no extra reward (zero-mining test).
    const beforeEmpty = snapshotBalances(s.node, tracked);
    await commitNext(s, { signerCount: 3 });
    assert.deepEqual(balanceDeltas(beforeEmpty, snapshotBalances(s.node, tracked)), Object.fromEntries(tracked.map((a) => [a, 0n])));
  } finally {
    stopAndRelease(s.node);
    cleanupDir(s.dir);
  }
});

test("P29 no reward without a committed block: non-committed outcome moves no ledger funds", async () => {
  const s = await makeEconomicsSetup({ chainId: "snn-p29-no-reward" });
  try {
    const tx = await signedTransfer(s.alice, s.bob.address, "1", 0);
    tx.gasLimit = 100_000;
    const { txId: id } = await s.node.submitTx(tx);
    const tracked = [s.alice.address, s.bob.address, s.treasury.address, s.fee.address, s.pool.address];
    const before = snapshotBalances(s.node, tracked);
    const supplyBefore = s.node.state.ledger.totalBalance([]);
    const record = await s.node.cancelTx(id, { reasonCode: "P29_NO_BLOCK" });

    assert.equal(record.outcome, "Cancelled");
    assert.equal(record.charged, "1000"); // accounting record only; no block was committed
    assert.deepEqual(balanceDeltas(before, snapshotBalances(s.node, tracked)), Object.fromEntries(tracked.map((a) => [a, 0n])));
    assert.equal(s.node.state.ledger.totalBalance([]), supplyBefore);
    assert.equal(s.node.state.ledger.balanceOf(s.fee.address), 0n);
    assert.equal(s.node.blocks.length, 1); // genesis only
  } finally {
    stopAndRelease(s.node);
    cleanupDir(s.dir);
  }
});

test("P29 work-point split is exact, de-duplicated and counted once per height", () => {
  const points = new Map([["b".repeat(64), 1n], ["a".repeat(64), 2n], ["z".repeat(64), 0n]]);
  const split = splitByWorkPoints(1_000n, points);
  assert.equal(split.get("a".repeat(64)), 667n); // 666 floor + 1 rounded remainder
  assert.equal(split.get("b".repeat(64)), 333n);
  assert.equal(split.has("z".repeat(64)), false);
  assert.equal([...split.values()].reduce((sum, value) => sum + value, 0n), 1_000n);

  const cert = { signatures: [{ validator: "v1" }, { validator: "v1" }, { validator: "v2" }] };
  const wp = workPointsFromCertificate(cert);
  assert.equal(wp.get("v1"), 1);
  assert.equal(wp.get("v2"), 1);
  const once = mergeWorkPoints(new Map(), wp, 7);
  const twice = mergeWorkPoints(once, wp, 7);
  assert.equal(hasCountedHeight(twice, 7), true);
  assert.equal(twice.get("v1"), 1); // same height never counted twice
});

test("P29 miner reward is clamped to the pool and insufficient pool never mints", async () => {
  assert.equal(minerRewardFor(1, DEFAULT_MINING_PARAMS, 42n), 42n);
  assert.equal(minerRewardFor(1, DEFAULT_MINING_PARAMS, 0n), 0n);
  assert.equal(minerRewardFor(3_000_000, DEFAULT_MINING_PARAMS, 10n ** 18n), 0n);

  const s = await makeEconomicsSetup({
    chainId: "snn-p29-tiny-pool",
    poolUnits: 1n,
    miningParams: DEFAULT_MINING_PARAMS,
  });
  try {
    const validatorAddress = await addressFromPublicKey(fromHex(s.keys[0].publicKey));
    const tracked = [validatorAddress, s.pool.address, s.treasury.address, s.fee.address];
    const before = snapshotBalances(s.node, tracked);
    const supplyBefore = s.node.state.ledger.totalBalance([]);
    assert.equal(s.node.state.ledger.balanceOf(s.pool.address), 1n);

    await commitNext(s); // block 1 asks for 100 SNN but the pool holds 1 micro-SNN
    const afterOne = balanceDeltas(before, snapshotBalances(s.node, tracked));
    assert.equal(afterOne[s.pool.address], -1n);
    assert.equal(afterOne[validatorAddress], 1n);
    assert.equal(s.node.state.ledger.balanceOf(s.pool.address), 0n);
    assert.equal(s.node.state.ledger.totalBalance([]), supplyBefore);
    assert.equal(s.node.state.ledger.totalBalance([]), MAX_SUPPLY);

    await commitNext(s); // block 2: pool empty, reward is zero, no mint
    const afterTwo = balanceDeltas(before, snapshotBalances(s.node, tracked));
    assert.equal(afterTwo[s.pool.address], -1n);
    assert.equal(afterTwo[validatorAddress], 1n);
    assert.equal(s.node.state.ledger.totalBalance([]), supplyBefore);
    assert.equal(s.node.state.ledger.totalBalance([]), MAX_SUPPLY);
  } finally {
    stopAndRelease(s.node);
    cleanupDir(s.dir);
  }
});

test("P29 B105 FeeWiring agrees with B104/policy arithmetic and conserves value on success and failure", () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-p29-b105-"));
  try {
    const storePath = join(dir, "tx.json");
    const ledgerPath = join(dir, "ledger.json");
    const fw = new FeeWiring({ storePath, ledgerPath, utilisationBps: 0n });
    fw.credit("alice", 10_000n);
    fw.credit("bob", 2_000n);

    // Success case: actual resource 100 (1 execution unit), not the 2-unit worst case.
    fw.submit("ok", { from: "alice", amount: 100n, resourceUnits: 200n });
    assert.equal(fw.balance("alice"), 10_000n - 100n - 1_002n);
    fw.accept("ok");
    fw.execute("ok", { actualUnits: 100n, success: true, recipient: "bob" });
    assert.equal(fw.balance("alice"), 8_899n);
    assert.equal(fw.balance("bob"), 2_100n);
    const settledOk = fw.settle("ok");
    assert.equal(settledOk.split.validators + settledOk.split.treasury + settledOk.split.burn, 1_001n);
    assert.deepEqual(settledOk.split, splitBaseFee(1_001n));
    const expected = computeUnifiedFee({ utilisationBps: 0n, resourceUnits: 100n });
    assert.equal(expected.totalFee, 1_001n);
    assert.deepEqual(expected.split, settledOk.split);
    assert.equal(
      fw.balance("alice") + fw.balance("bob") + fw.validators + fw.treasury + fw.burn,
      12_000n,
    );
    assert.equal(fw.settle("ok").replayed, true);
    assert.equal(fw.validators + fw.treasury + fw.burn, 1_001n);

    // Failed execution: pay send + actual 50 units, refund excess and the transfer amount.
    fw.submit("bad", { from: "bob", amount: 100n, resourceUnits: 200n });
    fw.accept("bad");
    fw.execute("bad", { actualUnits: 50n, success: false, recipient: "alice" });
    assert.equal(fw.balance("bob"), 1_099n); // 2,100 - 1,001 fee; amount and excess refunded
    const settledBad = fw.settle("bad");
    assert.equal(settledBad.split.validators + settledBad.split.treasury + settledBad.split.burn, 1_001n);
    assert.deepEqual(settledBad.split, splitBaseFee(1_001n));
    assert.equal(fw.validators + fw.treasury + fw.burn, 2_002n);
    assert.equal(
      fw.balance("alice") + fw.balance("bob") + fw.validators + fw.treasury + fw.burn,
      12_000n,
      "value is conserved across transfers and fee buckets",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
