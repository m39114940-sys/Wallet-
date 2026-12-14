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
const ZERO_AUDIT_HASH = "00".repeat(32);
const AUDIT_DOMAIN = Buffer.from("SNN-WITNESS-AUDIT-HASH-v1\n", "utf8");

function auditEventHash({
  previousAuditHash, auditSequence, chainId, validatorPublicKey, operationId,
  eventType, requestDigest, fenceEpoch, previousGeneration, resultingGeneration,
  previousJournalDigest, resultingJournalDigest, resultCode,
}) {
  const fields = [
    "SNN-WITNESS-AUDIT-v1", auditSequence, chainId, validatorPublicKey, operationId,
    eventType, requestDigest, fenceEpoch, previousGeneration, resultingGeneration,
    previousJournalDigest, resultingJournalDigest, resultCode,
  ];
  return createHash("sha256").update(Buffer.concat([
    AUDIT_DOMAIN,
    Buffer.from(previousAuditHash, "hex"),
    Buffer.from(JSON.stringify(fields), "utf8"),
  ])).digest("hex");
}

export { auditEventHash as computeWitnessLocalAuditEventHash };

function nextAudit(head, input, eventType, sequence, transition = null, resultCode = null) {
  const previousAuditHash = Buffer.from(head.audit_hash ?? Buffer.alloc(32)).toString("hex");
  const fields = {
    previousAuditHash,
    auditSequence: sequence,
    chainId: input.chainId,
    validatorPublicKey: input.validatorPublicKey,
    operationId: input.operationId,
    eventType,
    requestDigest: input.requestDigest,
    fenceEpoch: input.fenceEpoch,
    previousGeneration: transition?.previousGeneration ?? null,
    resultingGeneration: transition?.resultingGeneration ?? null,
    previousJournalDigest: transition?.previousJournalDigest ?? null,
    resultingJournalDigest: transition?.resultingJournalDigest ?? null,
    resultCode,
  };
  return Object.freeze({ ...fields, auditHash: auditEventHash(fields) });
}

function nextAuditSequence(head) {
  const current = Number(head.audit_sequence);
  if (!Number.isSafeInteger(current) || current < 0 || current >= Number.MAX_SAFE_INTEGER) {
    fail("WITNESS_LOCAL_AUDIT_SEQUENCE_EXHAUSTED");
  }
  return current + 1;
}

function verifyAuditRow(row, expectedPreviousHash, expectedSequence) {
  const previousAuditHash = Buffer.from(row.previous_audit_hash).toString("hex");
  const auditHash = Buffer.from(row.audit_hash).toString("hex");
  const fields = {
    previousAuditHash,
    auditSequence: Number(row.audit_sequence),
    chainId: row.chain_id,
    validatorPublicKey: row.validator_public_key.trim(),
    operationId: row.operation_id,
    eventType: row.event_type,
    requestDigest: Buffer.from(row.request_digest).toString("hex"),
    fenceEpoch: Number(row.fence_epoch),
    previousGeneration: row.previous_generation === null ? null : Number(row.previous_generation),
    resultingGeneration: row.resulting_generation === null ? null : Number(row.resulting_generation),
    previousJournalDigest: row.previous_journal_digest ? Buffer.from(row.previous_journal_digest).toString("hex") : null,
    resultingJournalDigest: row.resulting_journal_digest ? Buffer.from(row.resulting_journal_digest).toString("hex") : null,
    resultCode: row.result_code ?? null,
  };
  return Number(row.audit_sequence) === expectedSequence &&
    previousAuditHash === expectedPreviousHash &&
    auditEventHash(fields) === auditHash;
}

async function verifyAuditChainOnClient(client, input, knownHead = null) {
  const headResult = knownHead ? { rows: [knownHead] } : await client.query(
    `SELECT audit_sequence, audit_hash FROM witness_local_journal_head
      WHERE chain_id=$1 AND validator_public_key=$2`,
    [input.chainId, input.validatorPublicKey],
  );
  const head = headResult.rows?.[0];
  if (!head) fail("WITNESS_LOCAL_AUDIT_HEAD_NOT_FOUND");
  const auditResult = await client.query(
    `SELECT * FROM witness_local_signing_audit
      WHERE chain_id=$1 AND validator_public_key=$2 ORDER BY audit_sequence ASC`,
    [input.chainId, input.validatorPublicKey],
  );
  let previousHash = ZERO_AUDIT_HASH;
  let sequence = 0;
  for (const row of auditResult.rows) {
    sequence += 1;
    if (!verifyAuditRow(row, previousHash, sequence)) {
      return Object.freeze({ valid: false, verifiedEvents: sequence - 1,
        checkpoint: `sha256:${previousHash}`, rows: auditResult.rows });
    }
    previousHash = Buffer.from(row.audit_hash).toString("hex");
  }
  const expectedCount = Number(head.audit_sequence);
  const valid = Number.isSafeInteger(expectedCount) && expectedCount >= 0 &&
    sequence === expectedCount && previousHash === Buffer.from(head.audit_hash).toString("hex");
  return Object.freeze({ valid, verifiedEvents: sequence,
    checkpoint: `sha256:${previousHash}`, rows: auditResult.rows });
}

function assertOperationAudit(operation, auditRows) {
  const events = auditRows.filter((row) => row.operation_id === operation.operation_id);
  const phases = operation.phase === "RESERVED" ? ["RESERVED"] :
    operation.phase === "INTENT_COMMITTED" ? ["RESERVED", "INTENT_COMMITTED"] :
    operation.phase === "RESULT_COMMITTED" ? ["RESERVED", "INTENT_COMMITTED", "RESULT_COMMITTED"] : null;
  if (!phases || events.length !== phases.length ||
      events.some((row, index) => row.event_type !== phases[index])) {
    fail("WITNESS_LOCAL_OPERATION_AUDIT_BINDING_INVALID");
  }
  if (operation.phase !== "RESERVED") {
    const intent = events[1];
    const payload = operation.intent_receipt_payload;
    if (!payload || payload.auditCheckpoint !== `sha256:${Buffer.from(intent.audit_hash).toString("hex")}` ||
        payload.previousGeneration !== Number(intent.previous_generation) ||
        payload.resultingGeneration !== Number(intent.resulting_generation) ||
        payload.previousJournalDigest !== Buffer.from(intent.previous_journal_digest).toString("hex") ||
        payload.resultingJournalDigest !== Buffer.from(intent.resulting_journal_digest).toString("hex") ||
        payload.resultCode !== intent.result_code) {
      fail("WITNESS_LOCAL_INTENT_AUDIT_BINDING_INVALID");
    }
  }
  if (operation.phase === "RESULT_COMMITTED") {
    const result = events[2];
    const payload = operation.result_receipt_payload;
    if (!payload || payload.auditCheckpoint !== `sha256:${Buffer.from(result.audit_hash).toString("hex")}` ||
        payload.previousGeneration !== Number(result.previous_generation) ||
        payload.resultingGeneration !== Number(result.resulting_generation) ||
        payload.previousJournalDigest !== Buffer.from(result.previous_journal_digest).toString("hex") ||
        payload.resultingJournalDigest !== Buffer.from(result.resulting_journal_digest).toString("hex") ||
        payload.resultDigest !== Buffer.from(operation.result_digest).toString("hex") ||
        payload.resultCode !== result.result_code) {
      fail("WITNESS_LOCAL_RESULT_AUDIT_BINDING_INVALID");
    }
  }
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
           FROM witness_local_authority_identity WHERE singleton_id=1`,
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
  async function appendAudit(client, input, eventType, audit) {
    await client.query(
      `INSERT INTO witness_local_signing_audit (
         audit_sequence, chain_id, validator_public_key, operation_id, event_type,
         request_digest, fence_epoch, previous_generation, resulting_generation,
         previous_journal_digest, resulting_journal_digest, previous_audit_hash, audit_hash, result_code
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [audit.auditSequence, input.chainId, input.validatorPublicKey, input.operationId, eventType,
       Buffer.from(input.requestDigest, "hex"), input.fenceEpoch,
       audit.previousGeneration, audit.resultingGeneration,
       audit.previousJournalDigest ? Buffer.from(audit.previousJournalDigest, "hex") : null,
       audit.resultingJournalDigest ? Buffer.from(audit.resultingJournalDigest, "hex") : null,
       Buffer.from(audit.previousAuditHash, "hex"), Buffer.from(audit.auditHash, "hex"), audit.resultCode],
    );
  }
  function receiptPayload(identity, input, operationType, transition, resultDigest, audit, resultCode) {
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
      auditCheckpoint: `sha256:${audit.auditHash}`,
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
        const auditCheck = await verifyAuditChainOnClient(client, input, head);
        if (!auditCheck.valid) fail("WITNESS_LOCAL_AUDIT_CHAIN_INVALID");
        if (existing) {
          assertSame(existing, input);
          assertOperationAudit(existing, auditCheck.rows);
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
        const sequence = nextAuditSequence(head);
        const audit = nextAudit(head, input, "RESERVED", sequence);
        await appendAudit(client, input, "RESERVED", audit);
        await client.query(
          `UPDATE witness_local_journal_head SET audit_sequence=$3, audit_hash=$4
            WHERE chain_id=$1 AND validator_public_key=$2`,
          [input.chainId, input.validatorPublicKey, sequence, Buffer.from(audit.auditHash, "hex")],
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
        const auditCheck = await verifyAuditChainOnClient(client, input, head);
        if (!auditCheck.valid) fail("WITNESS_LOCAL_AUDIT_CHAIN_INVALID");
        assertOperationAudit(operation, auditCheck.rows);
        if (operation.phase === "INTENT_COMMITTED" || operation.phase === "RESULT_COMMITTED") {
          if (operation.intent_receipt_payload?.resultCode !== input.resultCode) {
            fail("WITNESS_LOCAL_RESULT_CODE_CONFLICT");
          }
          if (operation.phase === "INTENT_COMMITTED" &&
              (Number(head.generation) !== Number(operation.resulting_generation) ||
               Buffer.from(head.journal_digest).toString("hex") !==
                 Buffer.from(operation.resulting_journal_digest).toString("hex"))) {
            fail("WITNESS_LOCAL_INTENT_HEAD_MISMATCH");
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
        const sequence = nextAuditSequence(head);
        const audit = nextAudit(head, input, "INTENT_COMMITTED", sequence, {
          previousGeneration, resultingGeneration: transition.resultingGeneration,
          previousJournalDigest, resultingJournalDigest: transition.resultingJournalDigest,
        }, input.resultCode);
        const identity = await identityInTransaction(client);
        const payload = receiptPayload(identity, input, "INTENT", {
          previousGeneration, previousJournalDigest, ...transition,
        }, null, audit, input.resultCode);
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
        await appendAudit(client, input, "INTENT_COMMITTED", audit);
        await client.query(
          `UPDATE witness_local_journal_head SET generation=$3, journal_digest=$4,
             audit_sequence=$5, audit_hash=$6
            WHERE chain_id=$1 AND validator_public_key=$2`,
          [input.chainId, input.validatorPublicKey, transition.resultingGeneration,
           Buffer.from(transition.resultingJournalDigest, "hex"), sequence,
           Buffer.from(audit.auditHash, "hex")],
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
        const auditCheck = await verifyAuditChainOnClient(client, input, head);
        if (!auditCheck.valid) fail("WITNESS_LOCAL_AUDIT_CHAIN_INVALID");
        assertOperationAudit(operation, auditCheck.rows);
        if (operation.phase === "RESULT_COMMITTED") {
          if (Buffer.from(operation.result_digest).toString("hex") !== resultDigest) {
            fail("WITNESS_LOCAL_RESULT_CONFLICT");
          }
          if (operation.result_receipt_payload?.resultCode !== input.resultCode) {
            fail("WITNESS_LOCAL_RESULT_CODE_CONFLICT");
          }
          // Audit integrity and this operation's phase bindings were verified
          // above before either replaying or advancing the operation.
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
        const sequence = nextAuditSequence(head);
        const audit = nextAudit(head, input, "RESULT_COMMITTED", sequence, {
          previousGeneration, resultingGeneration: transition.resultingGeneration,
          previousJournalDigest, resultingJournalDigest: transition.resultingJournalDigest,
        }, input.resultCode);
        const identity = await identityInTransaction(client);
        const payload = receiptPayload(identity, input, "SIGNATURE_RESULT", {
          previousGeneration, previousJournalDigest, ...transition,
        }, resultDigest, audit, input.resultCode);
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
        await appendAudit(client, input, "RESULT_COMMITTED", audit);
        await client.query(
          `UPDATE witness_local_journal_head SET generation=$3, journal_digest=$4,
             audit_sequence=$5, audit_hash=$6
            WHERE chain_id=$1 AND validator_public_key=$2`,
          [input.chainId, input.validatorPublicKey, transition.resultingGeneration,
           Buffer.from(transition.resultingJournalDigest, "hex"), sequence,
           Buffer.from(audit.auditHash, "hex")],
        );
        return Object.freeze({ phase: "RESULT_COMMITTED", receiptPayload: payload });
      });
    },

    async verifyAuditChain(input) {
      validateOperation(input);
      const client = await pool.connect();
      let discard = false;
      let began = false;
      try {
        const primary = await client.query("SELECT pg_is_in_recovery() AS in_recovery");
        if (primary.rows?.[0]?.in_recovery !== false) fail("WITNESS_LOCAL_PRIMARY_UNAVAILABLE");
        // Read head and every audit row from one stable snapshot. Otherwise a
        // concurrent append between the two SELECTs could look like tampering.
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        began = true;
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
        const headResult = await client.query(
          `SELECT audit_sequence, audit_hash FROM witness_local_journal_head
            WHERE chain_id=$1 AND validator_public_key=$2`,
          [input.chainId, input.validatorPublicKey],
        );
        const head = headResult.rows?.[0];
        if (!head) fail("WITNESS_LOCAL_AUDIT_HEAD_NOT_FOUND");
        const auditResult = await client.query(
          `SELECT * FROM witness_local_signing_audit
            WHERE chain_id=$1 AND validator_public_key=$2 ORDER BY audit_sequence ASC`,
          [input.chainId, input.validatorPublicKey],
        );
        let previousHash = ZERO_AUDIT_HASH;
        let sequence = 0;
        for (const row of auditResult.rows) {
          sequence += 1;
          if (!verifyAuditRow(row, previousHash, sequence)) {
            await client.query("ROLLBACK");
            began = false;
            return Object.freeze({ valid: false, verifiedEvents: sequence - 1, checkpoint: `sha256:${previousHash}` });
          }
          previousHash = Buffer.from(row.audit_hash).toString("hex");
        }
        const expectedCount = Number(head.audit_sequence);
        const valid = Number.isSafeInteger(expectedCount) && expectedCount >= 0 &&
          sequence === expectedCount && previousHash === Buffer.from(head.audit_hash).toString("hex");
        await client.query("COMMIT");
        began = false;
        return Object.freeze({
          valid,
          verifiedEvents: sequence,
          checkpoint: `sha256:${previousHash}`,
        });
      } catch (error) {
        if (began) {
          try { await client.query("ROLLBACK"); } catch { discard = true; }
        }
        if (error?.code === "57P01" || error?.code === "08006" || error?.code === "08003") discard = true;
        throw error;
      } finally {
        client.release(discard ? true : undefined);
      }
    },
    async status(input) {
      validateOperation(input);
      // Pin identity, operation, head and the full audit chain to one primary snapshot.
      const client = await pool.connect();
      let discard = false;
      let began = false;
      try {
        const primary = await client.query("SELECT pg_is_in_recovery() AS in_recovery");
        if (primary.rows?.[0]?.in_recovery !== false) fail("WITNESS_LOCAL_PRIMARY_UNAVAILABLE");
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        began = true;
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
        // Verify the complete authority-local history before returning either
        // FOUND or NOT_FOUND. Otherwise a deleted operation row could bypass
        // audit validation and make a tampered history look like a safe miss.
        const audit = await verifyAuditChainOnClient(client, input);
        if (!audit.valid) fail("WITNESS_LOCAL_AUDIT_CHAIN_INVALID");
        const result = await client.query(
          `SELECT * FROM witness_local_signing_operations
            WHERE chain_id=$1 AND validator_public_key=$2 AND operation_id=$3`,
          [input.chainId, input.validatorPublicKey, input.operationId],
        );
        const row = result.rows[0];
        if (!row) {
          await client.query("COMMIT");
          began = false;
          return Object.freeze({ status: "NOT_FOUND", auditCheckpoint: audit.checkpoint,
            verifiedAuditEvents: audit.verifiedEvents });
        }
        assertSame(row, input);
        assertOperationAudit(row, audit.rows);
        await client.query("COMMIT");
        began = false;
        return Object.freeze({ status: "FOUND", operation: view(row),
          auditCheckpoint: audit.checkpoint, verifiedAuditEvents: audit.verifiedEvents });
      } catch (error) {
        if (began) {
          try { await client.query("ROLLBACK"); } catch { discard = true; }
        }
        if (error?.code === "57P01" || error?.code === "08006" || error?.code === "08003") discard = true;
        throw error;
      } finally {
        client.release(discard ? true : undefined);
      }
    },
  });
}
