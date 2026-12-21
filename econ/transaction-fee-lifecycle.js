// Reference-only transaction fee lifecycle and value-neutral queue ordering.
// This module is deliberately NOT imported by chain/core.js or consensus.
// It must not be treated as activated economics until a versioned protocol change,
// approved fee allocation, deterministic execution metering, and full-chain tests exist.

import { createHash } from "node:crypto";

export class FeeLifecycleError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "FeeLifecycleError";
    this.code = code;
  }
}

const fail = (code, message) => { throw new FeeLifecycleError(code, message); };
const isUnits = (value) => typeof value === "bigint" && value >= 0n;
const isSafeCount = (value) => Number.isSafeInteger(value) && value >= 0;
const isHash = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

function assertEscrow(escrow) {
  if (!escrow || typeof escrow !== "object" ||
      typeof escrow.txId !== "string" || escrow.txId.length < 1 || escrow.txId.length > 128 ||
      !isUnits(escrow.admissionFee) || escrow.admissionFee === 0n ||
      !isUnits(escrow.executionFeeCap) ||
      escrow.totalReserved !== escrow.admissionFee + escrow.executionFeeCap ||
      !["queued", "executing", "settled"].includes(escrow.status)) {
    fail("INVALID_ESCROW", "سجل حجز الرسوم غير صالح.");
  }
}

// Reserve both possible charges before queue admission. The admission charge is
// only retained if a valid admitted transaction never starts execution.
// If execution starts, the admission reserve is always returned.
export function createFeeEscrow({ txId, admissionFee, executionFeeCap }) {
  if (typeof txId !== "string" || txId.length < 1 || txId.length > 128 ||
      !isUnits(admissionFee) || admissionFee === 0n ||
      !isUnits(executionFeeCap)) {
    fail("INVALID_ESCROW_INPUT", "مدخلات حجز الرسوم غير صالحة.");
  }
  return Object.freeze({
    txId,
    admissionFee,
    executionFeeCap,
    totalReserved: admissionFee + executionFeeCap,
    status: "queued",
    settlement: null,
  });
}

export function markExecutionStarted(escrow) {
  assertEscrow(escrow);
  if (escrow.status !== "queued") fail("INVALID_FEE_TRANSITION", "لا يمكن بدء التنفيذ من هذه الحالة.");
  return Object.freeze({ ...escrow, status: "executing" });
}

// A valid transaction admitted to the queue but never executed:
// - capacity expiry / user cancellation: retain only the small admission fee;
// - network fault: waive the fee and refund everything;
// - invalid transactions rejected before queue admission must never create escrow.
export function settleWithoutExecution(escrow, { reason, source }) {
  assertEscrow(escrow);
  if (escrow.status !== "queued") fail("INVALID_FEE_TRANSITION", "لا يمكن تسوية معاملة بدأ تنفيذها أو سُويت سابقاً.");
  if (!["capacity-expired", "user-cancelled", "network-fault"].includes(reason) ||
      !["capacity", "user", "network"].includes(source)) {
    fail("INVALID_SETTLEMENT_REASON", "سبب أو مصدر عدم التنفيذ غير صالح.");
  }
  const expectedSource = {
    "capacity-expired": "capacity",
    "user-cancelled": "user",
    "network-fault": "network",
  }[reason];
  if (source !== expectedSource) {
    fail("INVALID_SETTLEMENT_REASON", "تصنيف العطل لا يطابق سبب التسوية.");
  }
  const charged = source === "network" ? 0n : escrow.admissionFee;
  return Object.freeze({
    ...escrow,
    status: "settled",
    settlement: Object.freeze({
      outcome: "not-executed",
      reason,
      charged,
      admissionFeeCharged: charged,
      executionFeeCharged: 0n,
      refunded: escrow.totalReserved - charged,
      allocation: "unallocated-pending-policy",
    }),
  });
}

// Metering is deterministic: resourceUnits * unitPrice. The caller must derive
// resourceUnits from consensus-verifiable execution, never from a validator claim.
export function settleExecuted(escrow, { resourceUnits, unitPrice, outcome }) {
  assertEscrow(escrow);
  if (escrow.status !== "executing") fail("INVALID_FEE_TRANSITION", "لا يمكن تسوية التنفيذ قبل إثبات بدايته.");
  if (!isUnits(resourceUnits) || !isUnits(unitPrice) ||
      !["success", "failed"].includes(outcome)) {
    fail("INVALID_EXECUTION_METER", "قياس التنفيذ أو نتيجته غير صالح.");
  }
  const actualExecutionFee = resourceUnits * unitPrice;
  if (actualExecutionFee > escrow.executionFeeCap) {
    fail("EXECUTION_FEE_CAP_EXCEEDED", "التكلفة الفعلية تتجاوز الحد المحجوز؛ يجب رفض التنفيذ قبل تجاوز الحد.");
  }
  return Object.freeze({
    ...escrow,
    status: "settled",
    settlement: Object.freeze({
      outcome,
      resourceUnits,
      unitPrice,
      charged: actualExecutionFee,
      admissionFeeCharged: 0n,
      executionFeeCharged: actualExecutionFee,
      refunded: escrow.totalReserved - actualExecutionFee,
      allocation: "unallocated-pending-policy",
    }),
  });
}

// Deterministic reference ranking. The candidate set must be canonicalized and
// committed before beaconOutput is available. beaconOutput must come from a
// separately reviewed threshold beacon; a proposer PRNG or grindable block hash
// is not an acceptable substitute. Transaction value and fee are never inputs.
export function rankEligibleTransactions({
  transactions,
  epoch,
  candidateSetRoot,
  beaconOutput,
  maxDeferralEpochs,
  expectedNonceBySender,
}) {
  if (!Array.isArray(transactions) || !isSafeCount(epoch) ||
      !isHash(candidateSetRoot) || !isHash(beaconOutput) ||
      !Number.isSafeInteger(maxDeferralEpochs) || maxDeferralEpochs < 1 ||
      !(expectedNonceBySender instanceof Map)) {
    fail("INVALID_QUEUE_INPUT", "مدخلات ترتيب قائمة المعاملات غير صالحة.");
  }
  const seenHashes = new Set();
  const seenSenderNonces = new Set();
  const eligible = [];
  for (const tx of transactions) {
    if (!tx || typeof tx !== "object" || !isHash(tx.txHash) ||
        typeof tx.sender !== "string" || tx.sender.length < 1 ||
        !isSafeCount(tx.nonce) || !isSafeCount(tx.firstSeenEpoch) ||
        tx.firstSeenEpoch > epoch) {
      fail("INVALID_QUEUE_TRANSACTION", "هناك معاملة غير صالحة في مجموعة المرشحين.");
    }
    if (seenHashes.has(tx.txHash)) fail("DUPLICATE_QUEUE_TRANSACTION", "تكررت بصمة معاملة في مجموعة المرشحين.");
    seenHashes.add(tx.txHash);
    const senderNonceKey = `${tx.sender}:${tx.nonce}`;
    if (seenSenderNonces.has(senderNonceKey)) fail("DUPLICATE_SENDER_NONCE", "تكرر رقم المعاملة للمرسل نفسه.");
    seenSenderNonces.add(senderNonceKey);
    const expectedNonce = expectedNonceBySender.get(tx.sender);
    if (!isSafeCount(expectedNonce) || tx.nonce < expectedNonce) continue;
    const age = epoch - tx.firstSeenEpoch;
    const overdue = age >= maxDeferralEpochs;
    const randomKey = createHash("sha256")
      .update("SNN-TX-ORDER-V1\\0", "utf8")
      .update(String(epoch), "utf8").update("\\0", "utf8")
      .update(candidateSetRoot, "hex").update(beaconOutput, "hex")
      .update(tx.txHash, "hex").digest("hex");
    eligible.push({ tx, age, overdue, randomKey });
  }

  // Select in global priority order while exposing only each sender's next
  // contiguous nonce. Once nonce N is selected, N+1 becomes eligible in the
  // same pass. A nonce gap never becomes eligible, and random priority cannot
  // let a later nonce overtake its predecessor.
  const comparePriority = (a, b) => {
    if (a.overdue !== b.overdue) return a.overdue ? -1 : 1;
    if (a.overdue && a.age !== b.age) return b.age - a.age;
    return a.randomKey < b.randomKey ? -1 : a.randomKey > b.randomKey ? 1 : 0;
  };
  const bySenderNonce = new Map();
  for (const item of eligible) {
    let senderItems = bySenderNonce.get(item.tx.sender);
    if (!senderItems) {
      senderItems = new Map();
      bySenderNonce.set(item.tx.sender, senderItems);
    }
    senderItems.set(item.tx.nonce, item);
  }
  const ready = [];
  for (const [sender, senderItems] of bySenderNonce) {
    const first = senderItems.get(expectedNonceBySender.get(sender));
    if (first) ready.push(first);
  }
  const ordered = [];
  while (ready.length > 0) {
    ready.sort(comparePriority);
    const selected = ready.shift();
    ordered.push(selected);
    const next = bySenderNonce.get(selected.tx.sender)
      ?.get(selected.tx.nonce + 1);
    if (next) ready.push(next);
  }
  return ordered.map(({ tx, age, overdue, randomKey }) =>
    Object.freeze({ txHash: tx.txHash, sender: tx.sender, nonce: tx.nonce, age, overdue, randomKey }));
}
 
// In-memory reference book: prevents duplicate txId reservations and second
// settlement within one process. Production consensus still needs this index
// persisted in the canonical state and reconstructed by block replay.
export class FeeEscrowBook {
  #escrows = new Map();

  reserve(input) {
    const escrow = createFeeEscrow(input);
    if (this.#escrows.has(escrow.txId)) {
      fail("DUPLICATE_FEE_ESCROW", "يوجد حجز رسوم سابق لمعرف المعاملة نفسه.");
    }
    this.#escrows.set(escrow.txId, escrow);
    return escrow;
  }

  get(txId) {
    const escrow = this.#escrows.get(txId);
    if (!escrow) fail("FEE_ESCROW_NOT_FOUND", "حجز الرسوم غير موجود.");
    return escrow;
  }

  markExecutionStarted(txId) {
    const next = markExecutionStarted(this.get(txId));
    this.#escrows.set(txId, next);
    return next;
  }

  settleWithoutExecution(txId, details) {
    const next = settleWithoutExecution(this.get(txId), details);
    this.#escrows.set(txId, next);
    return next;
  }

  settleExecuted(txId, details) {
    const next = settleExecuted(this.get(txId), details);
    this.#escrows.set(txId, next);
    return next;
  }
}
