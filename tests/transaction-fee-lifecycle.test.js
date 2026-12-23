import test from "node:test";
import assert from "node:assert/strict";
import {
  createFeeEscrow,
  FeeEscrowBook,
  markExecutionStarted,
  settleWithoutExecution,
  settleExecuted,
  rankEligibleTransactions,
} from "../econ/transaction-fee-lifecycle.js";

const escrow = () => createFeeEscrow({
  txId: "tx-001",
  admissionFee: 2n,
  executionFeeCap: 10n,
});
const hash = (digit) => digit.repeat(64);

test("valid queued transaction not executed for capacity pays admission fee only", () => {
  const result = settleWithoutExecution(escrow(), {
    reason: "capacity-expired",
    source: "capacity",
  });
  assert.equal(result.settlement.charged, 2n);
  assert.equal(result.settlement.executionFeeCharged, 0n);
  assert.equal(result.settlement.refunded, 10n);
  assert.equal(result.status, "settled");
});

test("network-caused non-execution refunds the entire escrow", () => {
  const result = settleWithoutExecution(escrow(), {
    reason: "network-fault",
    source: "network",
  });
  assert.equal(result.settlement.charged, 0n);
  assert.equal(result.settlement.refunded, 12n);
});

test("failed execution charges measured execution cost only and refunds admission reserve", () => {
  const started = markExecutionStarted(escrow());
  const result = settleExecuted(started, {
    resourceUnits: 3n,
    unitPrice: 2n,
    outcome: "failed",
  });
  assert.equal(result.settlement.charged, 6n);
  assert.equal(result.settlement.admissionFeeCharged, 0n);
  assert.equal(result.settlement.executionFeeCharged, 6n);
  assert.equal(result.settlement.refunded, 6n);
});

test("successful execution uses the same resource meter and no extra admission fee", () => {
  const result = settleExecuted(markExecutionStarted(escrow()), {
    resourceUnits: 4n,
    unitPrice: 2n,
    outcome: "success",
  });
  assert.equal(result.settlement.charged, 8n);
  assert.equal(result.settlement.admissionFeeCharged, 0n);
  assert.equal(result.settlement.refunded, 4n);
});

test("execution over the reserved cap is rejected before settlement", () => {
  assert.throws(
    () => settleExecuted(markExecutionStarted(escrow()), {
      resourceUnits: 6n,
      unitPrice: 2n,
      outcome: "failed",
    }),
    (error) => error.code === "EXECUTION_FEE_CAP_EXCEEDED",
  );
});

test("a settled escrow cannot be charged twice", () => {
  const settled = settleWithoutExecution(escrow(), {
    reason: "user-cancelled",
    source: "user",
  });
  assert.throws(
    () => settleWithoutExecution(settled, {
      reason: "capacity-expired",
      source: "capacity",
    }),
    (error) => error.code === "INVALID_FEE_TRANSITION",
  );
});

test("queue order is deterministic and does not use transaction value or fee", () => {
  const txs = [
    { txHash: hash("a"), sender: "alice", nonce: 0, firstSeenEpoch: 5, amount: 1n, fee: 1n },
    { txHash: hash("b"), sender: "bob", nonce: 0, firstSeenEpoch: 5, amount: 999999n, fee: 999n },
    { txHash: hash("c"), sender: "carol", nonce: 0, firstSeenEpoch: 5, amount: 2n, fee: 2n },
  ];
  const input = {
    transactions: txs,
    epoch: 5,
    candidateSetRoot: hash("d"),
    beaconOutput: hash("e"),
    maxDeferralEpochs: 3,
    expectedNonceBySender: new Map([["alice", 0], ["bob", 0], ["carol", 0]]),
  };
  const first = rankEligibleTransactions(input);
  const second = rankEligibleTransactions(input);
  assert.deepEqual(first, second);
  const changedAmountsAndFees = rankEligibleTransactions({
    ...input,
    transactions: txs.map((tx) => ({ ...tx, amount: 0n, fee: 0n })),
  });
  assert.deepEqual(first.map((tx) => tx.txHash), changedAmountsAndFees.map((tx) => tx.txHash));
});

test("overdue transactions rank before fresh transactions and sender nonce order is preserved", () => {
  const txs = [
    { txHash: hash("1"), sender: "alice", nonce: 1, firstSeenEpoch: 1 },
    { txHash: hash("2"), sender: "alice", nonce: 0, firstSeenEpoch: 1 },
    { txHash: hash("3"), sender: "bob", nonce: 0, firstSeenEpoch: 9 },
  ];
  const result = rankEligibleTransactions({
    transactions: txs,
    epoch: 10,
    candidateSetRoot: hash("4"),
    beaconOutput: hash("5"),
    maxDeferralEpochs: 3,
    expectedNonceBySender: new Map([["alice", 0], ["bob", 0]]),
  });
  // Both contiguous overdue nonces are eligible, but nonce 1 must never
  // overtake nonce 0. The fresh Bob transaction follows the overdue sender queue.
  assert.equal(result.length, 3);
  assert.deepEqual(
    result.filter((tx) => tx.sender === "alice").map((tx) => tx.nonce),
    [0, 1],
  );
  assert.equal(result[0].txHash, hash("2"));
  assert.equal(result[0].overdue, true);
  assert.equal(result[1].txHash, hash("1"));
  assert.equal(result[1].overdue, true);
  assert.equal(result[2].txHash, hash("3"));
  assert.equal(result[2].overdue, false);
});

test("queue rejects duplicate transaction hashes and duplicate sender nonces", () => {
  const common = {
    epoch: 1,
    candidateSetRoot: hash("6"),
    beaconOutput: hash("7"),
    maxDeferralEpochs: 2,
    expectedNonceBySender: new Map([["alice", 0]]),
  };
  assert.throws(() => rankEligibleTransactions({
    ...common,
    transactions: [
      { txHash: hash("8"), sender: "alice", nonce: 0, firstSeenEpoch: 1 },
      { txHash: hash("8"), sender: "alice", nonce: 0, firstSeenEpoch: 1 },
    ],
  }), (error) => error.code === "DUPLICATE_QUEUE_TRANSACTION");
  assert.throws(() => rankEligibleTransactions({
    ...common,
    transactions: [
      { txHash: hash("8"), sender: "alice", nonce: 0, firstSeenEpoch: 1 },
      { txHash: hash("9"), sender: "alice", nonce: 0, firstSeenEpoch: 1 },
    ],
  }), (error) => error.code === "DUPLICATE_SENDER_NONCE");
});

test("fee escrow book rejects duplicate txIds and duplicate settlement attempts", () => {
  const book = new FeeEscrowBook();
  book.reserve({ txId: "same-tx", admissionFee: 2n, executionFeeCap: 10n });
  assert.throws(
    () => book.reserve({ txId: "same-tx", admissionFee: 2n, executionFeeCap: 10n }),
    (error) => error.code === "DUPLICATE_FEE_ESCROW",
  );
  book.settleWithoutExecution("same-tx", {
    reason: "capacity-expired",
    source: "capacity",
  });
  assert.throws(
    () => book.settleWithoutExecution("same-tx", {
      reason: "capacity-expired",
      source: "capacity",
    }),
    (error) => error.code === "INVALID_FEE_TRANSITION",
  );
});

test("queued but not yet executed transactions keep their escrow pending without charging or refunding", () => {
  const book = new FeeEscrowBook();
  const pending = book.reserve({
    txId: "still-waiting",
    admissionFee: 2n,
    executionFeeCap: 10n,
  });
  const current = book.get("still-waiting");
  assert.equal(pending.status, "queued");
  assert.equal(current.status, "queued");
  assert.equal(current.settlement, null);
  assert.equal(current.totalReserved, 12n);
  // Merely not selected in this block is not the same as expired/cancelled.
  // No amount is recognized as revenue until a terminal settlement is recorded.
});

test("contiguous transactions from one sender are both selected in nonce order", () => {
  const txs = [
    { txHash: hash("a"), sender: "alice", nonce: 0, firstSeenEpoch: 5 },
    { txHash: hash("b"), sender: "alice", nonce: 1, firstSeenEpoch: 5 },
    { txHash: hash("c"), sender: "alice", nonce: 2, firstSeenEpoch: 5 },
    { txHash: hash("d"), sender: "bob", nonce: 0, firstSeenEpoch: 5 },
  ];
  const result = rankEligibleTransactions({
    transactions: txs,
    epoch: 5,
    candidateSetRoot: hash("e"),
    beaconOutput: hash("f"),
    maxDeferralEpochs: 3,
    expectedNonceBySender: new Map([["alice", 0], ["bob", 0]]),
  });
  const alice = result.filter((tx) => tx.sender === "alice");
  assert.deepEqual(alice.map((tx) => tx.nonce), [0, 1, 2]);
  assert.equal(result.length, 4);
});

test("nonce gaps remain ineligible even when a later nonce is present", () => {
  const result = rankEligibleTransactions({
    transactions: [
      { txHash: hash("1"), sender: "alice", nonce: 0, firstSeenEpoch: 5 },
      { txHash: hash("3"), sender: "alice", nonce: 2, firstSeenEpoch: 5 },
    ],
    epoch: 5,
    candidateSetRoot: hash("4"),
    beaconOutput: hash("5"),
    maxDeferralEpochs: 3,
    expectedNonceBySender: new Map([["alice", 0]]),
  });
  assert.deepEqual(result.map((tx) => tx.nonce), [0]);
});
