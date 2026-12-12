// PostgreSQL transaction adapter for per-consensus-signature Witness operations.
// Requires a pg-compatible Pool connected to the authoritative writable primary.
// This module does not provision PostgreSQL or enable signer authorization by itself.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

const HASH = /^[0-9a-f]{64}$/;
const CHAIN_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const OP_TYPES = new Set(["proposal", "prevote", "precommit"]);
const PHASES = new Set(["INTENT_PENDING", "INTENT_COMMITTED", "COMMITTED", "REJECTED"]);

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function plainObject(value) {
  return value !== null && typeof value === "object" &&
    !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

function validateIdentity(input) {
  if (!plainObject(input) ||
      !CHAIN_ID.test(input.chainId ?? "") ||
      !HASH.test(input.validatorPublicKey ?? "") ||
      !/^[A-Za-z0-9._:-]{1,128}$/.test(input.signerInstanceId ?? "")) {
    fail("WITNESS_OPERATION_IDENTITY_INVALID");
  }
}

function operationRequestDigestFields(input) {
  return [
    "SNN-WITNESS-OPERATION-v1",
    input.chainId,
    input.validatorPublicKey,
    input.signerInstanceId,
    input.operationId,
    input.operationType,
    input.consensusHeight,
    input.consensusRound,
    input.messageDigest,
    input.fenceEpoch,
  ];
}

export function computeWitnessOperationRequestDigest(input) {
  validateIdentity(input);
  if (!HASH.test(input.operationId ?? "") ||
      !OP_TYPES.has(input.operationType) ||
      !Number.isSafeInteger(input.consensusHeight) || input.consensusHeight < 1 ||
      !Number.isSafeInteger(input.consensusRound) || input.consensusRound < 0 ||
      !HASH.test(input.messageDigest ?? "") ||
      !Number.isSafeInteger(input.fenceEpoch) || input.fenceEpoch < 1) {
    fail("WITNESS_OPERATION_REQUEST_INVALID");
  }
  return createHash("sha256")
    .update(JSON.stringify(operationRequestDigestFields(input)), "utf8")
    .digest("hex");
}

function validateOperation(input) {
  if (!HASH.test(input?.requestDigest ?? "")) fail("WITNESS_OPERATION_REQUEST_INVALID");
  const expectedDigest = computeWitnessOperationRequestDigest(input);
  if (input.requestDigest !== expectedDigest) {
    fail("WITNESS_OPERATION_REQUEST_DIGEST_INVALID");
  }
}

function validateReceiptBundle(bundle) {
  if (!plainObject(bundle) || !Array.isArray(bundle.receipts) ||
      bundle.receipts.length < 3 || bundle.receipts.length > 4) {
    fail("WITNESS_RECEIPT_BUNDLE_INVALID");
  }
  return bundle;
}

function validateExpectedReceipt(expected, operation, receiptOperationType, resultDigest = null) {
  if (!plainObject(expected) || expected.terminalStatus !== "COMMITTED") {
    // A signed REJECTED receipt is authentic evidence of rejection, never
    // authorization to advance the signing ledger into a committed phase.
    fail("WITNESS_RECEIPT_EXPECTATION_INVALID");
  }
  const required = [
    "authoritySetVersion", "previousGeneration", "resultingGeneration",
    "previousJournalDigest", "resultingJournalDigest",
    "resultCode", "terminalStatus",
  ];
  for (const key of required) {
    if (!Object.hasOwn(expected, key)) fail("WITNESS_RECEIPT_EXPECTATION_INVALID");
  }
  return {
    ...expected,
    protocol: "SNN-WITNESS-RECEIPT-v1",
    chainId: operation.chain_id,
    validatorPublicKey: operation.validator_public_key.trim(),
    signerInstanceId: operation.signer_instance_id,
    operationType: receiptOperationType,
    resultDigest,
    operationId: operation.operation_id,
    requestDigest: Buffer.from(operation.request_digest).toString("hex"),
    fenceEpoch: Number(operation.fence_epoch),
  };
}

function operationView(row) {
  if (!row) return null;
  return Object.freeze({
    chainId: row.chain_id,
    validatorPublicKey: row.validator_public_key.trim(),
    signerInstanceId: row.signer_instance_id,
    operationId: row.operation_id,
    operationType: row.operation_type,
    consensusHeight: Number(row.consensus_height),
    consensusRound: Number(row.consensus_round),
    requestDigest: Buffer.from(row.request_digest).toString("hex"),
    messageDigest: Buffer.from(row.message_digest).toString("hex"),
    phase: row.phase,
    fenceEpoch: Number(row.fence_epoch),
    intentReceipt: row.intent_receipt,
    signature: row.signature ? Buffer.from(row.signature).toString("hex") : null,
    resultReceipt: row.result_receipt,
    rejectionCode: row.rejection_code,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  });
}

export function createPostgresWitnessSigningLedger({
  pool,
  verifyReceiptQuorum,
  verifySignature,
  authoritativePrimary = false,
}) {
  if (!pool || typeof pool.connect !== "function" || typeof pool.query !== "function") {
    throw new TypeError("a pg-compatible Pool is required");
  }
  if (typeof verifyReceiptQuorum !== "function") {
    throw new TypeError("a mandatory signed-receipt quorum verifier is required");
  }
  if (typeof verifySignature !== "function") {
    throw new TypeError("a mandatory validator signature verifier is required");
  }
  if (authoritativePrimary !== true) {
    throw new TypeError("status lookup requires an explicitly configured authoritative primary");
  }

  async function withTransaction(work) {
    const client = await pool.connect();
    let began = false;
    let commitAttempted = false;
    let discardClient = false;
    try {
      await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
      began = true;
      const result = await work(client);
      commitAttempted = true;
      await client.query("COMMIT");
      began = false;
      return result;
    } catch (error) {
      if (commitAttempted) {
        // COMMIT may have reached PostgreSQL even when its acknowledgement was
        // lost. Never return a connection with an unknown transaction state to
        // the pool; the caller must resolve the outcome by the SAME operation ID.
        discardClient = true;
        fail("WITNESS_COMMIT_OUTCOME_UNKNOWN");
      }
      if (began) {
        try { await client.query("ROLLBACK"); } catch { discardClient = true; }
      }
      if (error?.code === "40001" || error?.code === "40P01") {
        fail("WITNESS_TRANSACTION_RETRY_SAME_OPERATION_ID");
      }
      throw error;
    } finally {
      client.release(discardClient ? true : undefined);
    }
  }

  async function withStatusBarrier(work) {
    const client = await pool.connect();
    let began = false;
    let commitAttempted = false;
    let discardClient = false;
    try {
      // READ COMMITTED gives the operation SELECT a fresh snapshot after the
      // validator-row lock has waited out any in-flight adapter transaction.
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      began = true;
      const result = await work(client);
      commitAttempted = true;
      await client.query("COMMIT");
      began = false;
      return result;
    } catch (error) {
      if (commitAttempted) {
        discardClient = true;
      } else if (began) {
        try { await client.query("ROLLBACK"); } catch { discardClient = true; }
      }
      throw error;
    } finally {
      client.release(discardClient ? true : undefined);
    }
  }

  async function lockValidatorForStatus(client, input) {
    const result = await client.query(
      `SELECT chain_id, validator_public_key, signer_instance_id
         FROM witness_validator_state
        WHERE chain_id = $1 AND validator_public_key = $2
        FOR UPDATE`,
      [input.chainId, input.validatorPublicKey],
    );
    const state = result.rows[0];
    if (!state || state.signer_instance_id !== input.signerInstanceId) {
      fail("WITNESS_OPERATION_IDENTITY_INVALID");
    }
  }

  async function lockValidator(client, input) {
    // Universal lock order: validator row first, operation row second.
    const result = await client.query(
      `SELECT chain_id, validator_public_key, signer_instance_id,
              enrollment_status, fence_epoch
         FROM witness_validator_state
        WHERE chain_id = $1 AND validator_public_key = $2
        FOR UPDATE`,
      [input.chainId, input.validatorPublicKey],
    );
    const state = result.rows[0];
    if (!state || state.enrollment_status !== "ENROLLED" ||
        state.signer_instance_id !== input.signerInstanceId ||
        Number(state.fence_epoch) !== input.fenceEpoch) {
      fail("WITNESS_SIGNING_FENCE_OR_ENROLLMENT_INVALID");
    }
    return state;
  }

  async function lockOperation(client, input) {
    const result = await client.query(
      `SELECT * FROM witness_signing_operations
        WHERE chain_id = $1 AND validator_public_key = $2 AND operation_id = $3
        FOR UPDATE`,
      [input.chainId, input.validatorPublicKey, input.operationId],
    );
    return result.rows[0] ?? null;
  }

  function assertSameRequest(row, input) {
    if (row.signer_instance_id !== input.signerInstanceId ||
        row.operation_type !== input.operationType ||
        Number(row.consensus_height) !== input.consensusHeight ||
        Number(row.consensus_round) !== input.consensusRound ||
        Buffer.from(row.request_digest).toString("hex") !== input.requestDigest ||
        Buffer.from(row.message_digest).toString("hex") !== input.messageDigest ||
        Number(row.fence_epoch) !== input.fenceEpoch) {
      fail("WITNESS_OPERATION_ID_REUSE_CONFLICT");
    }
  }

  async function verifyBundle(bundle, expected, receiptOperationType, resultDigest = null) {
    validateReceiptBundle(bundle);
    const result = await verifyReceiptQuorum({
      receipts: bundle.receipts,
      authoritySet: bundle.authoritySet,
      expected: validateExpectedReceipt(expected, bundle.operation, receiptOperationType, resultDigest),
    });
    if (!result || result.threshold !== 3 || result.matchingReceipts < 3 ||
        !Array.isArray(result.authorityIds) || result.authorityIds.length < 3) {
      fail("WITNESS_QUORUM_NOT_REACHED");
    }
    return { receipts: bundle.receipts, verification: result };
  }

  return Object.freeze({
    async reserve(input) {
      validateOperation(input);
      return withTransaction(async (client) => {
        await lockValidator(client, input);
        const existing = await lockOperation(client, input);
        if (existing) {
          assertSameRequest(existing, input);
          return operationView(existing);
        }

        const inserted = await client.query(
          `INSERT INTO witness_signing_operations (
             chain_id, validator_public_key, signer_instance_id, operation_id,
             operation_type, consensus_height, consensus_round, request_digest,
             message_digest, phase, fence_epoch
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'INTENT_PENDING',$10)
           ON CONFLICT DO NOTHING
           RETURNING *`,
          [input.chainId, input.validatorPublicKey, input.signerInstanceId,
            input.operationId, input.operationType, input.consensusHeight,
            input.consensusRound, Buffer.from(input.requestDigest, "hex"),
            Buffer.from(input.messageDigest, "hex"), input.fenceEpoch],
        );
        if (inserted.rows[0]) {
          await client.query(
            `INSERT INTO witness_signing_audit (
               chain_id, validator_public_key, operation_id, event_type,
               request_digest, fence_epoch
             ) VALUES ($1,$2,$3,'RESERVED',$4,$5)`,
            [input.chainId, input.validatorPublicKey, input.operationId,
              Buffer.from(input.requestDigest, "hex"), input.fenceEpoch],
          );
          return operationView(inserted.rows[0]);
        }

        const byId = await lockOperation(client, input);
        if (byId) {
          assertSameRequest(byId, input);
          return operationView(byId);
        }
        const byTuple = await client.query(
          `SELECT operation_id FROM witness_signing_operations
            WHERE chain_id = $1 AND validator_public_key = $2
              AND consensus_height = $3 AND consensus_round = $4
              AND operation_type = $5
            FOR UPDATE`,
          [input.chainId, input.validatorPublicKey, input.consensusHeight,
            input.consensusRound, input.operationType],
        );
        if (byTuple.rows.length) fail("WITNESS_CONSENSUS_TUPLE_ALREADY_RESERVED");
        fail("WITNESS_OPERATION_RESERVATION_CONFLICT");
      });
    },

    async commitIntent({ operation, receiptBundle, expectedReceipt }) {
      validateOperation(operation);
      if (!plainObject(receiptBundle)) fail("WITNESS_RECEIPT_BUNDLE_INVALID");
      return withTransaction(async (client) => {
        await lockValidator(client, operation);
        const row = await lockOperation(client, operation);
        if (!row) fail("WITNESS_OPERATION_NOT_FOUND");
        assertSameRequest(row, operation);
        const verified = await verifyBundle({
          ...receiptBundle, operation: row,
        }, expectedReceipt, "INTENT");
        if (row.phase === "INTENT_COMMITTED" || row.phase === "COMMITTED") {
          if (!isDeepStrictEqual(row.intent_receipt, verified)) {
            fail("WITNESS_INTENT_RETRY_CONFLICT");
          }
          return operationView(row);
        }
        if (row.phase !== "INTENT_PENDING") fail("WITNESS_OPERATION_TERMINAL");
        const updated = await client.query(
          `UPDATE witness_signing_operations
              SET phase = 'INTENT_COMMITTED', intent_receipt = $4::jsonb,
                  updated_at = clock_timestamp()
            WHERE chain_id = $1 AND validator_public_key = $2 AND operation_id = $3
            RETURNING *`,
          [operation.chainId, operation.validatorPublicKey, operation.operationId,
            JSON.stringify(verified)],
        );
        await client.query(
          `INSERT INTO witness_signing_audit (
             chain_id, validator_public_key, operation_id, event_type,
             request_digest, fence_epoch
           ) VALUES ($1,$2,$3,'INTENT_COMMITTED',$4,$5)`,
          [operation.chainId, operation.validatorPublicKey, operation.operationId,
            Buffer.from(operation.requestDigest, "hex"), operation.fenceEpoch],
        );
        return operationView(updated.rows[0]);
      });
    },

    async commitResult({ operation, message, signature, receiptBundle, expectedReceipt }) {
      validateOperation(operation);
      if (typeof message !== "string" ||
          createHash("sha256").update(message, "utf8").digest("hex") !== operation.messageDigest ||
          typeof signature !== "string" || !/^[0-9a-f]{128}$/.test(signature)) {
        fail("WITNESS_SIGNATURE_INVALID");
      }
      let signatureValid = false;
      try {
        signatureValid = await verifySignature({
          validatorPublicKey: operation.validatorPublicKey,
          message,
          signature,
        });
      } catch {}
      if (signatureValid !== true) fail("WITNESS_SIGNATURE_INVALID");
      if (!plainObject(receiptBundle)) fail("WITNESS_RECEIPT_BUNDLE_INVALID");
      return withTransaction(async (client) => {
        await lockValidator(client, operation);
        const row = await lockOperation(client, operation);
        if (!row) fail("WITNESS_OPERATION_NOT_FOUND");
        assertSameRequest(row, operation);
        const verified = await verifyBundle({
          ...receiptBundle, operation: row,
        }, expectedReceipt, "SIGNATURE_RESULT",
        createHash("sha256").update(Buffer.from(signature, "hex")).digest("hex"));
        if (row.phase === "COMMITTED") {
          if (Buffer.from(row.signature).toString("hex") !== signature ||
              !isDeepStrictEqual(row.result_receipt, verified)) {
            fail("WITNESS_RESULT_RETRY_CONFLICT");
          }
          return operationView(row);
        }
        if (row.phase !== "INTENT_COMMITTED") {
          fail("WITNESS_INTENT_NOT_COMMITTED");
        }
        const updated = await client.query(
          `UPDATE witness_signing_operations
              SET phase = 'COMMITTED', signature = $4,
                  result_receipt = $5::jsonb, completed_at = clock_timestamp(),
                  updated_at = clock_timestamp()
            WHERE chain_id = $1 AND validator_public_key = $2 AND operation_id = $3
            RETURNING *`,
          [operation.chainId, operation.validatorPublicKey, operation.operationId,
            Buffer.from(signature, "hex"), JSON.stringify(verified)],
        );
        await client.query(
          `INSERT INTO witness_signing_audit (
             chain_id, validator_public_key, operation_id, event_type,
             request_digest, fence_epoch
           ) VALUES ($1,$2,$3,'RESULT_COMMITTED',$4,$5)`,
          [operation.chainId, operation.validatorPublicKey, operation.operationId,
            Buffer.from(operation.requestDigest, "hex"), operation.fenceEpoch],
        );
        return operationView(updated.rows[0]);
      });
    },

    async status(input) {
      validateOperation(input);
      // The barrier waits for adapter transactions holding the validator row,
      // then reads the operation with a fresh READ COMMITTED statement snapshot.
      // A NOT_FOUND result permits only an exact retry using this SAME operation ID;
      // it never authorizes a replacement ID or private-key invocation.
      return withStatusBarrier(async (client) => {
        await lockValidatorForStatus(client, input);
        const result = await client.query(
          `SELECT * FROM witness_signing_operations
            WHERE chain_id = $1 AND validator_public_key = $2 AND operation_id = $3`,
          [input.chainId, input.validatorPublicKey, input.operationId],
        );
        const row = result.rows[0];
        if (!row) {
          return Object.freeze({
            status: "NOT_FOUND",
            authoritative: true,
            retrySameOperationIdOnly: true,
            mayGenerateReplacementId: false,
          });
        }
        assertSameRequest(row, input);
        if (!PHASES.has(row.phase)) fail("WITNESS_OPERATION_PHASE_INVALID");
        return Object.freeze({
          status: "FOUND",
          authoritative: true,
          operation: operationView(row),
          mayGenerateReplacementId: false,
        });
      });
    },
  });
}
