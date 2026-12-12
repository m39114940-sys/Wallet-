import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { computeWitnessOperationRequestDigest, createPostgresWitnessSigningLedger } from "../node/witness-postgres-signing-ledger.js";

const signingMessage = "SNN-VOTE-v1|snn-testnet|prevote|12|0|"+ "e".repeat(64);
const messageDigest = createHash("sha256").update(signingMessage, "utf8").digest("hex");

const inputFields = {
  chainId: "snn-testnet",
  validatorPublicKey: "a".repeat(64),
  signerInstanceId: "signer-01",
  operationId: "b".repeat(64),
  operationType: "prevote",
  consensusHeight: 12,
  consensusRound: 0,
  messageDigest,
  fenceEpoch: 3,
};
const input = {
  ...inputFields,
  requestDigest: computeWitnessOperationRequestDigest(inputFields),
};

function rowFromInput(value, phase = "INTENT_PENDING") {
  return {
    chain_id: value.chainId,
    validator_public_key: value.validatorPublicKey,
    signer_instance_id: value.signerInstanceId,
    operation_id: value.operationId,
    operation_type: value.operationType,
    consensus_height: value.consensusHeight,
    consensus_round: value.consensusRound,
    request_digest: Buffer.from(value.requestDigest, "hex"),
    message_digest: Buffer.from(value.messageDigest, "hex"),
    phase,
    fence_epoch: value.fenceEpoch,
    intent_receipt: null,
    signature: null,
    result_receipt: null,
    rejection_code: null,
    created_at: new Date(0),
    updated_at: new Date(0),
    completed_at: null,
  };
}

class FakePool {
  constructor() {
    this.state = {
      chain_id: input.chainId,
      validator_public_key: input.validatorPublicKey,
      signer_instance_id: input.signerInstanceId,
      enrollment_status: "ENROLLED",
      fence_epoch: input.fenceEpoch,
    };
    this.operations = new Map();
    this.audit = [];
    this.statements = [];
    this.failCommit = false;
    this.releaseArgs = [];
    this.clients = [];
  }
  async connect() {
    const client = {
      query: async (sql, params = []) => this.query(sql, params),
      release: (destroy) => { this.releaseArgs.push(destroy); },
    };
    this.clients.push(client);
    return client;
  }
  async query(sql, params = []) {
    const normalized = sql.replace(/\s+/g, " ").trim();
    this.statements.push(normalized);
    if (normalized.startsWith("BEGIN") || normalized === "ROLLBACK") return { rows: [] };
    if (normalized === "COMMIT") {
      if (this.failCommit) {
        this.failCommit = false;
        throw new Error("simulated lost COMMIT acknowledgement");
      }
      return { rows: [] };
    }
    if (normalized.includes("FROM witness_validator_state")) return { rows: [this.state] };
    if (normalized.startsWith("SELECT * FROM witness_signing_operations")) {
      const found = this.operations.get(params[2]);
      return { rows: found ? [{ ...found }] : [] };
    }
    if (normalized.startsWith("SELECT operation_id FROM witness_signing_operations")) {
      return { rows: [] };
    }
    if (normalized.startsWith("INSERT INTO witness_signing_operations")) {
      const value = {
        chainId: params[0], validatorPublicKey: params[1], signerInstanceId: params[2],
        operationId: params[3], operationType: params[4], consensusHeight: params[5],
        consensusRound: params[6], requestDigest: Buffer.from(params[7]).toString("hex"),
        messageDigest: Buffer.from(params[8]).toString("hex"), fenceEpoch: params[9],
      };
      const row = rowFromInput(value);
      this.operations.set(value.operationId, row);
      return { rows: [{ ...row }] };
    }
    if (normalized.startsWith("UPDATE witness_signing_operations")) {
      const row = this.operations.get(params[2]);
      if (normalized.includes("INTENT_COMMITTED")) {
        row.phase = "INTENT_COMMITTED";
        row.intent_receipt = JSON.parse(params[3]);
      } else {
        row.phase = "COMMITTED";
        row.signature = Buffer.from(params[3]);
        row.result_receipt = JSON.parse(params[4]);
        row.completed_at = new Date(1);
      }
      row.updated_at = new Date(1);
      return { rows: [{ ...row }] };
    }
    if (normalized.startsWith("INSERT INTO witness_signing_audit")) {
      this.audit.push({ event: normalized.includes("'RESERVED'") ? "RESERVED" :
        normalized.includes("'INTENT_COMMITTED'") ? "INTENT_COMMITTED" : "RESULT_COMMITTED" });
      return { rows: [] };
    }
    throw new Error("unexpected SQL in fake pool: " + normalized);
  }
}

const expectedReceipt = {
  authoritySetVersion: 1,
  previousGeneration: 4,
  resultingGeneration: 5,
  previousJournalDigest: "e".repeat(64),
  resultingJournalDigest: "f".repeat(64),
  terminalStatus: "COMMITTED",
  resultCode: "ACCEPTED",
  resultDigest: null,
};
const authoritySet = { version: 1, authorities: [] };
const receiptBundle = (operationType) => ({
  authoritySet,
  receipts: [{ payload: { operationType } }, { payload: {} }, { payload: {} }],
});
const verifier = async ({ receipts, authoritySet: set, expected: binding }) => {
  assert.equal(receipts.length, 3);
  assert.equal(set.version, 1);
  assert.equal(binding.operationId, input.operationId);
  assert.equal(binding.chainId, input.chainId);
  assert.equal(binding.validatorPublicKey, input.validatorPublicKey);
  assert.equal(binding.signerInstanceId, input.signerInstanceId);
  assert.equal(binding.requestDigest, input.requestDigest);
  assert.equal(binding.fenceEpoch, input.fenceEpoch);
  if (binding.operationType === "SIGNATURE_RESULT") {
    assert.equal(binding.resultDigest,
      createHash("sha256").update(Buffer.from("9".repeat(128), "hex")).digest("hex"));
  } else {
    assert.equal(binding.resultDigest, null);
  }
  return { threshold: 3, matchingReceipts: 3, authorityIds: ["a", "b", "c"] };
};

test("reserve locks validator state before operation and records RESERVED atomically", async () => {
  const pool = new FakePool();
  const ledger = createPostgresWitnessSigningLedger({
    pool, verifyReceiptQuorum: verifier, verifySignature: async () => true, authoritativePrimary: true,
  });
  const result = await ledger.reserve(input);
  assert.equal(result.phase, "INTENT_PENDING");
  assert.deepEqual(pool.audit, [{ event: "RESERVED" }]);
  const stateLock = pool.statements.findIndex((sql) => sql.includes("FROM witness_validator_state"));
  const operationLock = pool.statements.findIndex((sql) => sql.includes("FROM witness_signing_operations"));
  assert.ok(stateLock >= 0 && operationLock > stateLock);
  assert.equal(pool.statements.at(-1), "COMMIT");
});

test("reserve retry with the same operation identity is idempotent", async () => {
  const pool = new FakePool();
  const ledger = createPostgresWitnessSigningLedger({
    pool, verifyReceiptQuorum: verifier, verifySignature: async () => true, authoritativePrimary: true,
  });
  await ledger.reserve(input);
  const result = await ledger.reserve(input);
  assert.equal(result.operationId, input.operationId);
  assert.equal(pool.audit.length, 1);
});

test("intent and result require a verified quorum and preserve the exact signature", async () => {
  const pool = new FakePool();
  const ledger = createPostgresWitnessSigningLedger({
    pool, verifyReceiptQuorum: verifier, verifySignature: async () => true, authoritativePrimary: true,
  });
  await ledger.reserve(input);
  const intent = await ledger.commitIntent({
    operation: input, receiptBundle: receiptBundle("INTENT"), expectedReceipt,
  });
  assert.equal(intent.phase, "INTENT_COMMITTED");
  const signature = "9".repeat(128);
  const committed = await ledger.commitResult({
    operation: input, message: signingMessage, signature, receiptBundle: receiptBundle("SIGNATURE_RESULT"), expectedReceipt,
  });
  assert.equal(committed.phase, "COMMITTED");
  assert.equal(committed.signature, signature);
  assert.deepEqual(pool.audit.map((event) => event.event),
    ["RESERVED", "INTENT_COMMITTED", "RESULT_COMMITTED"]);
});

test("lost COMMIT acknowledgement returns unknown outcome, never a false success", async () => {
  const pool = new FakePool();
  const ledger = createPostgresWitnessSigningLedger({
    pool, verifyReceiptQuorum: verifier, verifySignature: async () => true, authoritativePrimary: true,
  });
  pool.failCommit = true;
  await assert.rejects(ledger.reserve(input), (error) =>
    error.code === "WITNESS_COMMIT_OUTCOME_UNKNOWN");
  assert.equal(pool.releaseArgs[0], true, "a connection with an ambiguous COMMIT must be discarded");
  const status = await ledger.status(input);
  assert.equal(pool.clients.length, 2, "status resolution must acquire a fresh connection");
  assert.equal(status.status, "FOUND");
  assert.equal(status.operation.phase, "INTENT_PENDING");
  assert.equal(status.mayGenerateReplacementId, false);
});

test("status lookup cannot be configured without an authoritative primary", () => {
  assert.throws(() => createPostgresWitnessSigningLedger({
    pool: new FakePool(), verifyReceiptQuorum: verifier,
    verifySignature: async () => true,
  }), /authoritative primary/);
});

test("fence mismatch prevents reservation before operation insert", async () => {
  const pool = new FakePool();
  pool.state.fence_epoch += 1;
  const ledger = createPostgresWitnessSigningLedger({
    pool, verifyReceiptQuorum: verifier, verifySignature: async () => true, authoritativePrimary: true,
  });
  await assert.rejects(ledger.reserve(input), (error) =>
    error.code === "WITNESS_SIGNING_FENCE_OR_ENROLLMENT_INVALID");
  assert.equal(pool.operations.size, 0);
});

test("result rejects a signature when the supplied message digest does not match", async () => {
  const pool = new FakePool();
  const ledger = createPostgresWitnessSigningLedger({
    pool, verifyReceiptQuorum: verifier, verifySignature: async () => true, authoritativePrimary: true,
  });
  await ledger.reserve(input);
  await ledger.commitIntent({
    operation: input, receiptBundle: receiptBundle("INTENT"), expectedReceipt,
  });
  await assert.rejects(ledger.commitResult({
    operation: input, message: signingMessage + "changed", signature: "9".repeat(128),
    receiptBundle: receiptBundle("SIGNATURE_RESULT"), expectedReceipt,
  }), (error) => error.code === "WITNESS_SIGNATURE_INVALID");
  assert.equal(pool.operations.get(input.operationId).phase, "INTENT_COMMITTED");
});

test("same operation ID cannot be reused with a different request digest", async () => {
  const pool = new FakePool();
  const ledger = createPostgresWitnessSigningLedger({
    pool, verifyReceiptQuorum: verifier, verifySignature: async () => true, authoritativePrimary: true,
  });
  await ledger.reserve(input);
  const conflictingRequest = {
    ...input,
    messageDigest: "7".repeat(64),
  };
  conflictingRequest.requestDigest = computeWitnessOperationRequestDigest(conflictingRequest);
  await assert.rejects(ledger.reserve(conflictingRequest),
    (error) => error.code === "WITNESS_OPERATION_ID_REUSE_CONFLICT");
  assert.equal(pool.audit.length, 1);
});

test("exact intent and result retries return the stored terminal operation", async () => {
  const pool = new FakePool();
  const ledger = createPostgresWitnessSigningLedger({
    pool, verifyReceiptQuorum: verifier, verifySignature: async () => true, authoritativePrimary: true,
  });
  await ledger.reserve(input);
  const intentArgs = {
    operation: input, receiptBundle: receiptBundle("INTENT"), expectedReceipt,
  };
  const firstIntent = await ledger.commitIntent(intentArgs);
  const retryIntent = await ledger.commitIntent(intentArgs);
  assert.equal(retryIntent.phase, firstIntent.phase);
  const resultArgs = {
    operation: input, message: signingMessage, signature: "9".repeat(128),
    receiptBundle: receiptBundle("SIGNATURE_RESULT"), expectedReceipt,
  };
  const firstResult = await ledger.commitResult(resultArgs);
  const retryResult = await ledger.commitResult(resultArgs);
  assert.equal(retryResult.signature, firstResult.signature);
  assert.deepEqual(pool.audit.map((event) => event.event),
    ["RESERVED", "INTENT_COMMITTED", "RESULT_COMMITTED"]);
});

test("result refuses a signature rejected by the independent verifier", async () => {
  const pool = new FakePool();
  const ledger = createPostgresWitnessSigningLedger({
    pool, verifyReceiptQuorum: verifier, verifySignature: async () => false, authoritativePrimary: true,
  });
  await ledger.reserve(input);
  await ledger.commitIntent({
    operation: input, receiptBundle: receiptBundle("INTENT"), expectedReceipt,
  });
  await assert.rejects(ledger.commitResult({
    operation: input, message: signingMessage, signature: "9".repeat(128),
    receiptBundle: receiptBundle("SIGNATURE_RESULT"), expectedReceipt,
  }), (error) => error.code === "WITNESS_SIGNATURE_INVALID");
  assert.equal(pool.operations.get(input.operationId).phase, "INTENT_COMMITTED");
});

test("NOT_FOUND after the validator lock barrier permits only the same operation ID", async () => {
  const pool = new FakePool();
  const ledger = createPostgresWitnessSigningLedger({
    pool, verifyReceiptQuorum: verifier, verifySignature: async () => true, authoritativePrimary: true,
  });
  const status = await ledger.status(input);
  assert.equal(status.status, "NOT_FOUND");
  assert.equal(status.authoritative, true);
  assert.equal(status.retrySameOperationIdOnly, true);
  assert.equal(status.mayGenerateReplacementId, false);
  assert.ok(pool.statements.some((sql) => sql.startsWith("BEGIN ISOLATION LEVEL READ COMMITTED")));
  assert.ok(pool.statements.findIndex((sql) => sql.includes("FROM witness_validator_state")) <
    pool.statements.findIndex((sql) => sql.includes("FROM witness_signing_operations")));
});

test("status remains readable after validator fencing changes", async () => {
  const pool = new FakePool();
  const ledger = createPostgresWitnessSigningLedger({
    pool, verifyReceiptQuorum: verifier, verifySignature: async () => true, authoritativePrimary: true,
  });
  await ledger.reserve(input);
  pool.state.fence_epoch += 1;
  const status = await ledger.status(input);
  assert.equal(status.status, "FOUND");
  assert.equal(status.operation.phase, "INTENT_PENDING");
});

test("intent transition stays pending when the quorum verifier rejects the receipt set", async () => {
  const pool = new FakePool();
  const ledger = createPostgresWitnessSigningLedger({
    pool,
    verifyReceiptQuorum: async () => ({ threshold: 3, matchingReceipts: 2, authorityIds: ["a", "b"] }),
    verifySignature: async () => true,
    authoritativePrimary: true,
  });
  await ledger.reserve(input);
  await assert.rejects(ledger.commitIntent({
    operation: input, receiptBundle: receiptBundle("INTENT"), expectedReceipt,
  }), (error) => error.code === "WITNESS_QUORUM_NOT_REACHED");
  assert.equal(pool.operations.get(input.operationId).phase, "INTENT_PENDING");
  assert.deepEqual(pool.audit.map((event) => event.event), ["RESERVED"]);
});


test("Witness request digest matches the published fixed-order SHA-256 vector", () => {
  assert.equal(input.requestDigest,
    "a7f079be09b38812c3da5d11545677b3093ceacd9fbd794b06e133b257575cf9");
});

test("request digest is recomputed from every security-critical operation field", async () => {
  const pool = new FakePool();
  const ledger = createPostgresWitnessSigningLedger({
    pool, verifyReceiptQuorum: verifier, verifySignature: async () => true, authoritativePrimary: true,
  });
  await assert.rejects(ledger.reserve({
    ...input, fenceEpoch: input.fenceEpoch + 1,
  }), (error) => error.code === "WITNESS_OPERATION_REQUEST_DIGEST_INVALID");
  await assert.rejects(ledger.reserve({
    ...input, consensusHeight: input.consensusHeight + 1,
  }), (error) => error.code === "WITNESS_OPERATION_REQUEST_DIGEST_INVALID");
  await assert.rejects(ledger.reserve({
    ...input, signerInstanceId: "signer-02",
  }), (error) => error.code === "WITNESS_OPERATION_REQUEST_DIGEST_INVALID");
  assert.equal(pool.operations.size, 0, "invalid digest bindings must be rejected before database mutation");
});

test("request digest rejects stale bindings for every remaining operation identity field", async (t) => {
  const mutations = [
    ["chainId", "snn-other-testnet"],
    ["validatorPublicKey", "c".repeat(64)],
    ["operationId", "d".repeat(64)],
    ["operationType", "precommit"],
    ["consensusRound", input.consensusRound + 1],
    ["messageDigest", "8".repeat(64)],
  ];
  for (const [field, value] of mutations) {
    await t.test(field, async () => {
      const pool = new FakePool();
      const ledger = createPostgresWitnessSigningLedger({
        pool, verifyReceiptQuorum: verifier, verifySignature: async () => true, authoritativePrimary: true,
      });
      await assert.rejects(ledger.reserve({
        ...input,
        [field]: value,
      }), (error) => error.code === "WITNESS_OPERATION_REQUEST_DIGEST_INVALID");
      assert.equal(pool.operations.size, 0, `${field} tampering must be rejected before mutation`);
      assert.equal(pool.audit.length, 0);
    });
  }
});
