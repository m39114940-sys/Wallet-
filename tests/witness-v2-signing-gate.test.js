import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { WitnessV2SigningGate } from "../node/witness-v2-signing-gate.js";

const H = (c) => c.repeat(64);
const MESSAGE = "SNN-PROPOSAL|1000|7|" + H("a");

function operation(overrides = {}) {
  return {
    chainId: "snn-testnet",
    validatorPublicKey: H("b"),
    signerInstanceId: "signer-1",
    operationId: H("1"),
    requestDigest: H("2"),
    operationType: "proposal",
    consensusHeight: 1000,
    consensusRound: 7,
    messageDigest: createHash("sha256").update(MESSAGE).digest("hex"),
    fenceEpoch: 3,
    ...overrides,
  };
}

function stubJournal() {
  const calls = { sign: 0 };
  return {
    calls,
    async sign() {
      calls.sign += 1;
      return "signature";
    },
  };
}

const ok = () => {};
const deny = () => { throw new Error("unverified"); };
const gate = (journal = stubJournal(), verifyIntent = ok, verifyResult = ok) =>
  new WitnessV2SigningGate({ journal, verifyIntentAuthorization: verifyIntent, verifyResultAuthorization: verifyResult });

test("a message cannot be signed before the quorum is verified", async () => {
  const journal = stubJournal();
  const g = gate(journal);
  g.open(operation());
  await assert.rejects(g.sign(MESSAGE), { code: "WITNESS_GATE_QUORUM_INCOMPLETE" });
  assert.equal(journal.calls.sign, 0);
});

test("no message reaches the key provider without an open operation", async () => {
  const journal = stubJournal();
  const g = gate(journal);
  await assert.rejects(g.sign(MESSAGE), { code: "WITNESS_GATE_NO_OPERATION" });
  assert.equal(journal.calls.sign, 0);
});

test("an unverified authorization is refused and signs nothing", async () => {
  const journal = stubJournal();
  const g = gate(journal, deny);
  g.open(operation());
  assert.throws(() => g.authorize(H("1"), { intent: {}, result: {} }), { code: "WITNESS_GATE_QUORUM_UNVERIFIED" });
  await assert.rejects(g.sign(MESSAGE), { code: "WITNESS_GATE_QUORUM_INCOMPLETE" });
  assert.equal(journal.calls.sign, 0);
});

test("a message that differs from the authorized digest is refused", async () => {
  const journal = stubJournal();
  const g = gate(journal);
  g.open(operation());
  g.authorize(H("1"), { intent: {}, result: {} });
  await assert.rejects(g.sign(MESSAGE + "tampered"), { code: "WITNESS_GATE_MESSAGE_MISMATCH" });
  assert.equal(journal.calls.sign, 0);
});

test("a verified quorum signs once and closes the operation", async () => {
  const journal = stubJournal();
  const g = gate(journal);
  g.open(operation());
  g.authorize(H("1"), { intent: {}, result: {} });
  assert.equal(await g.sign(MESSAGE), "signature");
  assert.equal(journal.calls.sign, 1);
  assert.deepEqual(g.status(), { active: null, unresolved: null, operations: 1 });
  await assert.rejects(g.sign(MESSAGE), { code: "WITNESS_GATE_NO_OPERATION" });
});

test("an unknown outcome blocks every new operation until it is resolved", async () => {
  const journal = { async sign() { throw new Error("provider timeout"); } };
  const g = gate(journal);
  g.open(operation());
  g.authorize(H("1"), { intent: {}, result: {} });
  await assert.rejects(g.sign(MESSAGE), /provider timeout/);
  assert.equal(g.status().unresolved, H("1"));
  assert.throws(() => g.open(operation({ operationId: H("3"), messageDigest: H("4") })), { code: "WITNESS_GATE_PREVIOUS_OPERATION_UNRESOLVED" });
  assert.throws(() => g.resolve(H("1"), "unknown"), { code: "WITNESS_GATE_OUTCOME_INVALID" });
  g.resolve(H("1"), "not-signed");
  assert.equal(g.status().unresolved, null);
  const next = g.open(operation({ operationId: H("3"), messageDigest: H("4") }));
  assert.equal(next.operationId, H("3"));
});

test("one operation at a time, and identifiers cannot be reused", async () => {
  const g = gate();
  g.open(operation());
  assert.throws(() => g.open(operation({ operationId: H("3"), messageDigest: H("4") })), { code: "WITNESS_GATE_OPERATION_IN_PROGRESS" });
  g.authorize(H("1"), { intent: {}, result: {} });
  await g.sign(MESSAGE);
  assert.throws(() => g.open(operation()), { code: "WITNESS_GATE_OPERATION_REUSED" });
});

test("authorizations bound to another operation are refused", () => {
  const g = gate();
  g.open(operation());
  assert.throws(
    () => g.authorize(H("1"), { intent: { operationId: H("9") }, result: {} }),
    { code: "WITNESS_GATE_AUTHORIZATION_MISMATCH" },
  );
});

test("malformed operations are refused", () => {
  const g = gate();
  assert.throws(() => g.open({ ...operation(), extra: 1 }), { code: "WITNESS_GATE_OPERATION_INVALID" });
  assert.throws(() => g.open(operation({ operationType: "commit" })), { code: "WITNESS_GATE_OPERATION_INVALID" });
  assert.throws(() => g.open(operation({ consensusHeight: 0 })), { code: "WITNESS_GATE_OPERATION_INVALID" });
  assert.throws(() => g.open(operation({ messageDigest: "short" })), { code: "WITNESS_GATE_OPERATION_INVALID" });
  assert.throws(() => new WitnessV2SigningGate({ journal: {} }), TypeError);
});
