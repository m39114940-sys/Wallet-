// Authority-local PostgreSQL state machine for one independently operated Witness.
// This adapter has no peer/quorum dependency. Receipts are returned only after the
// local transaction commits; callers sign the persisted payload after this method.
// It deliberately does not replace the signer-side witness-postgres-signing-ledger.
import { createHash } from "node:crypto";
import { computeWitnessOperationRequestDigest } from "./witness-postgres-signing-ledger.js";
import { computeWitnessAuthorityTransitionDigest } from "./witness-authority-transition.js";

const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const TYPES = new Set(["proposal", "prevote", "precommit"]);

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}
function plain(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype;
}
function validateOperation(input) {
  if (!plain(input) || !ID.test(input.chainId ?? "") ||
      !HASH.test(input.validatorPublicKey ?? "") ||
      !ID.test(input.signerInstanceId ?? "") ||
      !HASH.test(input.operationId ?? "") ||
      !TYPES.has(input.operationType) ||
      !Number.isSafeInteger(input.consensusHeight) || input.consensusHeight < 1 ||
      !Number.isSafeInteger(input.consensusRound) || input.consensusRound < 0 ||
      !HASH.test(input.messageDigest ?? "") ||
      !Number.isSafeInteger(input.fenceEpoch) || input.fenceEpoch < 1) {
    fail("WITNESS_LOCAL_OPERATION_INVALID");
  }
  const digest = computeWitnessOperationRequestDigest(input);
  if (input.requestDigest !== digest) fail("WITNESS_LOCAL_REQUEST_DIGEST_INVALID");
}
function view(row) {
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
    fenceEpoch: Number(row.fence_epoch),
    phase: row.phase,
    previousGeneration: row.previous_generation === null ? null : Number(row.previous_generation),
    resultingGeneration: row.resulting_generation === null ? null : Number(row.resulting_generation),
    previousJournalDigest: row.previous_journal_digest ? Buffer.from(row.previous_journal_digest).toString("hex") : null,
    resultingJournalDigest: row.resulting_journal_digest ? Buffer.from(row.resulting_journal_digest).toString("hex") : null,
    resultDigest: row.result_digest ? Buffer.from(row.result_digest).toString("hex") : null,
    intentReceiptPayload: row.intent_receipt_payload,
    resultReceiptPayload: row.result_receipt_payload,
    rejectionReceiptPayload: row.rejection_receipt_payload,
    rejectionCode: row.rejection_code,
    createdAt: row.created_at,
    completedAt: row.completed_at,
  });
}
function assertSame(row, input) {
  const current = view(row);
  for (const key of ["chainId","validatorPublicKey","signerInstanceId","operationId",
    "operationType","consensusHeight","consensusRound","requestDigest","messageDigest","fenceEpoch"]) {
    if (current[key] !== input[key]) fail("WITNESS_LOCAL_OPERATION_ID_REUSE_CONFLICT");
  }
}
function checkpoint(chainId, validatorPublicKey, sequence) {
  return `local-audit:${chainId}:${validatorPublicKey}:${sequence}`;
}

export function createPostgresWitnessAuthorityLocalStore({
  pool, authorityId, keyId, authoritySetVersion, verifyValidatorSignature, authoritativePrimary = false,
}) {
  if (!pool || typeof pool.connect !== "function" || typeof pool.query !== "function" ||
      !ID.test(authorityId ?? "") || !ID.test(keyId ?? "") ||
      !Number.isSafeInteger(authoritySetVersion) || authoritySetVersion < 1 ||
      typeof verifyValidatorSignature !== "function" || authoritativePrimary !== true) {
    throw new TypeError("authoritative PostgreSQL primary and pinned authority identity are required");
  }

  async function withTransaction(work) {
    const client = await pool.connect();
    let began = false;
    let commitAttempted = false;
    let discard = false;
    try {
      const primary = await client.query("SELECT pg_is_in_recovery() AS in_recovery");
      if (primary.rows?.[0]?.in_recovery !== false) fail("WITNESS_LOCAL_PRIMARY_UNAVAILABLE");
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      began = true;
      const identity = await client.query(
        `SELECT authority_id, authority_key_id, authority_set_version
           FROM witness_local_authority_identity WHERE singleton_id=1 FOR SHARE`,
      );
      const configured = identity.rows?.[0];
      if (!configured || configured.authority_id !== authorityId ||
          configured.authority_key_id !== keyId ||
          Number(configured.authority_set_version) !== authoritySetVersion) {
        fail("WITNESS_LOCAL_DATABASE_IDENTITY_MISMATCH");
      }
      const result = await work(client);
      commitAttempted = true;
      await client.query("COMMIT");
      began = false;
      return result;
    } catch (error) {
      if (commitAttempted) {
        discard = true;
        fail("WITNESS_LOCAL_COMMIT_OUTCOME_UNKNOWN");
      }
      if (began) {
        try { await client.query("ROLLBACK"); } catch { discard = true; }
      }
      if (error?.code === "40001" || error?.code === "40P01") {
        fail("WITNESS_LOCAL_RETRY_SAME_OPERATION_ID");
      }
      throw error;
    } finally {
      client.release(discard ? true : undefined);
    }
  }

  async function lockHead(client, input) {
    const result = await client.query(
      `SELECT * FROM witness_local_journal_head
        WHERE chain_id=$1 AND validator_public_key=$2 FOR UPDATE`,
      [input.chainId, input.validatorPublicKey],
    );
    const head = result.rows[0];
    if (!head || head.enrollment_status !== "ENROLLED" ||
        head.signer_instance_id !== input.signerInstanceId ||
        Number(head.fence_epoch) !== input.fenceEpoch) {
      fail("WITNESS_LOCAL_FENCE_OR_ENROLLMENT_INVALID");
    }
    return head;
  }
  async function lockOperation(client, input) {
    const result = await client.query(
      `SELECT * FROM witness_local_signing_operations
        WHERE chain_id=$1 AND validator_public_key=$2 AND operation_id=$3 FOR UPDATE`,
      [input.chainId, input.validatorPublicKey, input.operationId],
    );
    return result.rows[0] ?? null;
  }
  async function appendAudit(client, input, eventType, sequence, transition = null) {
    await client.query(
      `INSERT INTO witness_local_signing_audit (
         audit_sequence, chain_id, validator_public_key, operation_id, event_type,
         request_digest, fence_epoch, previous_generation, resulting_generation,
         previous_journal_digest, resulting_journal_digest
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [sequence, input.chainId, input.validatorPublicKey, input.operationId, eventType,
       Buffer.from(input.requestDigest, "hex"), input.fenceEpoch,
       transition?.previousGeneration ?? null, transition?.resultingGeneration ?? null,
       transition?.previousJournalDigest ? Buffer.from(transition.previousJournalDigest, "hex") : null,
       transition?.resultingJournalDigest ? Buffer.from(transition.resultingJournalDigest, "hex") : null],
    );
  }
  function receiptPayload(identity, input, operationType, transition, resultDigest, sequence, resultCode) {
    return Object.freeze({
      protocol: "SNN-WITNESS-RECEIPT-v1",
      authoritySetVersion,
      authorityId: identity.authority_id,
      authorityKeyId: identity.authority_key_id,
      chainId: input.chainId,
      validatorPublicKey: input.validatorPublicKey,
      signerInstanceId: input.signerInstanceId,
      operationType,
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      previousGeneration: transition.previousGeneration,
      resultingGeneration: transition.resultingGeneration,
      previousJournalDigest: transition.previousJournalDigest,
      resultingJournalDigest: transition.resultingJournalDigest,
      resultDigest,
      fenceEpoch: input.fenceEpoch,
      terminalStatus: "COMMITTED",
      resultCode,
      auditCheckpoint: checkpoint(input.chainId, input.validatorPublicKey, sequence),
    });
  }
  async function identityInTransaction(client) {
    const result = await client.query(
      "SELECT authority_id, authority_key_id, authority_set_version FROM witness_local_authority_identity WHERE singleton_id=1",
    );
    return result.rows[0];
  }

  return Object.freeze({
    async reserve(input) {
      validateOperation(input);
      return withTransaction(async (client) => {
        const head = await lockHead(client, input); // universal lock order: head -> operation -> audit
        const existing = await lockOperation(client, input);
        if (existing) {
          assertSame(existing, input);
          return view(existing);
        }
        const inserted = await client.query(
          `INSERT INTO witness_local_signing_operations (
             chain_id, validator_public_key, operation_id, signer_instance_id,
             operation_type, consensus_height, consensus_round, request_digest,
             message_digest, fence_epoch, phase
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'RESERVED')
           RETURNING *`,
          [input.chainId, input.validatorPublicKey, input.operationId, input.signerInstanceId,
           input.operationType, input.consensusHeight, input.consensusRound,
           Buffer.from(input.requestDigest, "hex"), Buffer.from(input.messageDigest, "hex"), input.fenceEpoch],
        );
        const sequence = Number(head.audit_sequence) + 1;
        await appendAudit(client, input, "RESERVED", sequence);
        await client.query(
          `UPDATE witness_local_journal_head SET audit_sequence=$3
            WHERE chain_id=$1 AND validator_public_key=$2`,
          [input.chainId, input.validatorPublicKey, sequence],
        );
        return view(inserted.rows[0]);
      });
    },

    async commitIntent(input) {
      validateOperation(input);
      if (!plain(input) || typeof input.resultCode !== "string" ||
          !/^[A-Z0-9_:-]{1,128}$/.test(input.resultCode)) fail("WITNESS_LOCAL_RESULT_CODE_INVALID");
      return withTransaction(async (client) => {
        const head = await lockHead(client, input);
        const operation = await lockOperation(client, input);
        if (!operation) fail("WITNESS_LOCAL_OPERATION_NOT_FOUND");
        assertSame(operation, input);
        if (operation.phase === "INTENT_COMMITTED" || operation.phase === "RESULT_COMMITTED") {
          if (operation.intent_receipt_payload?.resultCode !== input.resultCode) {
            fail("WITNESS_LOCAL_RESULT_CODE_CONFLICT");
          }
          return Object.freeze({ phase: operation.phase, receiptPayload: operation.intent_receipt_payload });
        }
        if (operation.phase !== "RESERVED") fail("WITNESS_LOCAL_PHASE_CONFLICT");
        const previousGeneration = Number(head.generation);
        const previousJournalDigest = Buffer.from(head.journal_digest).toString("hex");
        const transition = computeWitnessAuthorityTransitionDigest({
          chainId: input.chainId, validatorPublicKey: input.validatorPublicKey,
          signerInstanceId: input.signerInstanceId, operationId: input.operationId,
          requestDigest: input.requestDigest, consensusOperationType: input.operationType,
          consensusHeight: input.consensusHeight, consensusRound: input.consensusRound,
          fenceEpoch: input.fenceEpoch, phase: "INTENT_COMMITTED",
          previousGeneration, previousJournalDigest, resultDigest: null,
        });
        const sequence = Number(head.audit_sequence) + 1;
        const identity = await identityInTransaction(client);
        const payload = receiptPayload(identity, input, "INTENT", {
          previousGeneration, previousJournalDigest, ...transition,
        }, null, sequence, input.resultCode);
        await client.query(
          `UPDATE witness_local_signing_operations SET phase='INTENT_COMMITTED',
             previous_generation=$4, resulting_generation=$5,
             previous_journal_digest=$6, resulting_journal_digest=$7,
             intent_receipt_payload=$8::jsonb
           WHERE chain_id=$1 AND validator_public_key=$2 AND operation_id=$3`,
          [input.chainId, input.validatorPublicKey, input.operationId,
           previousGeneration, transition.resultingGeneration,
           Buffer.from(previousJournalDigest, "hex"), Buffer.from(transition.resultingJournalDigest, "hex"),
           JSON.stringify(payload)],
        );
        await appendAudit(client, input, "INTENT_COMMITTED", sequence, {
          previousGeneration, resultingGeneration: transition.resultingGeneration,
          previousJournalDigest, resultingJournalDigest: transition.resultingJournalDigest,
        });
        await client.query(
          `UPDATE witness_local_journal_head SET generation=$3, journal_digest=$4, audit_sequence=$5
            WHERE chain_id=$1 AND validator_public_key=$2`,
          [input.chainId, input.validatorPublicKey, transition.resultingGeneration,
           Buffer.from(transition.resultingJournalDigest, "hex"), sequence],
        );
        return Object.freeze({ phase: "INTENT_COMMITTED", receiptPayload: payload });
      });
    },

    async commitResult(input) {
      validateOperation(input);
      if (!plain(input) || !/^[0-9a-f]{128}$/.test(input.signature ?? "") ||
          typeof input.message !== "string" ||
          createHash("sha256").update(input.message, "utf8").digest("hex") !== input.messageDigest ||
          typeof input.resultCode !== "string" || !/^[A-Z0-9_:-]{1,128}$/.test(input.resultCode)) {
        fail("WITNESS_LOCAL_RESULT_INVALID");
      }
      const signatureBytes = Buffer.from(input.signature, "hex");
      const verified = await verifyValidatorSignature({
        validatorPublicKey: input.validatorPublicKey, message: input.message, signature: input.signature,
      });
      if (verified !== true) fail("WITNESS_LOCAL_VALIDATOR_SIGNATURE_INVALID");
      const resultDigest = createHash("sha256").update(signatureBytes).digest("hex");
      return withTransaction(async (client) => {
        const head = await lockHead(client, input);
        const operation = await lockOperation(client, input);
        if (!operation) fail("WITNESS_LOCAL_OPERATION_NOT_FOUND");
        assertSame(operation, input);
        if (operation.phase === "RESULT_COMMITTED") {
          if (Buffer.from(operation.result_digest).toString("hex") !== resultDigest) {
            fail("WITNESS_LOCAL_RESULT_CONFLICT");
          }
          if (operation.result_receipt_payload?.resultCode !== input.resultCode) {
            fail("WITNESS_LOCAL_RESULT_CODE_CONFLICT");
          }
          return Object.freeze({ phase: operation.phase, receiptPayload: operation.result_receipt_payload });
        }
        if (operation.phase !== "INTENT_COMMITTED") fail("WITNESS_LOCAL_PHASE_CONFLICT");
        const previousGeneration = Number(head.generation);
        const previousJournalDigest = Buffer.from(head.journal_digest).toString("hex");
        if (previousGeneration !== Number(operation.resulting_generation) ||
            previousJournalDigest !== Buffer.from(operation.resulting_journal_digest).toString("hex")) {
          fail("WITNESS_LOCAL_INTENT_HEAD_MISMATCH");
        }
        const transition = computeWitnessAuthorityTransitionDigest({
          chainId: input.chainId, validatorPublicKey: input.validatorPublicKey,
          signerInstanceId: input.signerInstanceId, operationId: input.operationId,
          requestDigest: input.requestDigest, consensusOperationType: input.operationType,
          consensusHeight: input.consensusHeight, consensusRound: input.consensusRound,
          fenceEpoch: input.fenceEpoch, phase: "RESULT_COMMITTED",
          previousGeneration, previousJournalDigest, resultDigest,
        });
        const sequence = Number(head.audit_sequence) + 1;
        const identity = await identityInTransaction(client);
        const payload = receiptPayload(identity, input, "SIGNATURE_RESULT", {
          previousGeneration, previousJournalDigest, ...transition,
        }, resultDigest, sequence, input.resultCode);
        await client.query(
          `UPDATE witness_local_signing_operations SET phase='RESULT_COMMITTED',
             previous_generation=$4, resulting_generation=$5,
             previous_journal_digest=$6, resulting_journal_digest=$7,
             result_digest=$8, result_receipt_payload=$9::jsonb,
             completed_at=clock_timestamp()
           WHERE chain_id=$1 AND validator_public_key=$2 AND operation_id=$3`,
          [input.chainId, input.validatorPublicKey, input.operationId,
           previousGeneration, transition.resultingGeneration,
           Buffer.from(previousJournalDigest, "hex"), Buffer.from(transition.resultingJournalDigest, "hex"),
           Buffer.from(resultDigest, "hex"), JSON.stringify(payload)],
        );
        await appendAudit(client, input, "RESULT_COMMITTED", sequence, {
          previousGeneration, resultingGeneration: transition.resultingGeneration,
          previousJournalDigest, resultingJournalDigest: transition.resultingJournalDigest,
        });
        await client.query(
          `UPDATE witness_local_journal_head SET generation=$3, journal_digest=$4, audit_sequence=$5
            WHERE chain_id=$1 AND validator_public_key=$2`,
          [input.chainId, input.validatorPublicKey, transition.resultingGeneration,
           Buffer.from(transition.resultingJournalDigest, "hex"), sequence],
        );
        return Object.freeze({ phase: "RESULT_COMMITTED", receiptPayload: payload });
      });
    },

    async status(input) {
      validateOperation(input);
      // Use one pinned connection for the primary-role check and lookup. A pool
      // or failover proxy must not route the two reads to different servers.
      const client = await pool.connect();
      let discard = false;
      try {
        const primary = await client.query("SELECT pg_is_in_recovery() AS in_recovery");
        if (primary.rows?.[0]?.in_recovery !== false) fail("WITNESS_LOCAL_PRIMARY_UNAVAILABLE");
        const identity = await client.query(
          `SELECT authority_id, authority_key_id, authority_set_version
             FROM witness_local_authority_identity WHERE singleton_id=1`,
        );
        const configured = identity.rows?.[0];
        if (!configured || configured.authority_id !== authorityId ||
            configured.authority_key_id !== keyId ||
            Number(configured.authority_set_version) !== authoritySetVersion) {
          fail("WITNESS_LOCAL_DATABASE_IDENTITY_MISMATCH");
        }
        const result = await client.query(
          `SELECT * FROM witness_local_signing_operations
            WHERE chain_id=$1 AND validator_public_key=$2 AND operation_id=$3`,
          [input.chainId, input.validatorPublicKey, input.operationId],
        );
        const row = result.rows[0];
        if (!row) return Object.freeze({ status: "NOT_FOUND" });
        assertSame(row, input);
        return Object.freeze({ status: "FOUND", operation: view(row) });
      } catch (error) {
        if (error?.code === "57P01" || error?.code === "08006" || error?.code === "08003") discard = true;
        throw error;
      } finally {
        client.release(discard ? true : undefined);
      }
    },
  });
}
