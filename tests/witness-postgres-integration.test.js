import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  canonicalizeWitnessReceiptPayload,
  verifyWitnessReceiptQuorum,
} from "../node/witness-authority-receipts.js";
import { createPostgresWitnessSigningLedger, computeWitnessOperationRequestDigest } from "../node/witness-postgres-signing-ledger.js";
import { createPostgresWitnessAuthoritySequenceAllocator } from "../node/witness-authority-postgres-sequence.js";
import { createPostgresWitnessAuthorityStateIssuer } from "../node/witness-authority-postgres-issuer.js";
import {
  createPostgresWitnessAuthorityLocalStore,
  computeWitnessLocalAuditEventHash,
} from "../node/witness-authority-postgres-local-store.js";
import { verifyWitnessAuthorityStateStatement } from "../node/witness-authority-state.js";

const databaseUrl = process.env.WITNESS_POSTGRES_URL;

function withRequestDigest(operation) {
  return { ...operation, requestDigest: computeWitnessOperationRequestDigest(operation) };
}

test("PostgreSQL migrations and signing ledger enforce real database invariants",
  { skip: !databaseUrl && "WITNESS_POSTGRES_URL is not configured (dedicated disposable database required)" },
  async () => {
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: databaseUrl, max: 8 });
    try {
      const migration001 = await readFile(
        new URL("../migrations/postgresql/001_witness_operation_ledger.sql", import.meta.url), "utf8",
      );
      const migration002 = await readFile(
        new URL("../migrations/postgresql/002_witness_signing_operation_ledger.sql", import.meta.url), "utf8",
      );
      const migration003 = await readFile(
        new URL("../migrations/postgresql/003_witness_authority_statement_sequence.sql", import.meta.url), "utf8",
      );
      const migration004 = await readFile(
        new URL("../migrations/postgresql/004_witness_authority_local_signing_journal.sql", import.meta.url), "utf8",
      );
      const migration005 = await readFile(
        new URL("../migrations/postgresql/005_witness_authority_identity_immutability.sql", import.meta.url), "utf8",
      );
      const migration006 = await readFile(
        new URL("../migrations/postgresql/006_witness_authority_audit_hash_chain.sql", import.meta.url), "utf8",
      );

      // CI supplies a fresh, disposable PostgreSQL database. Fail rather than
      // silently reusing an old schema or concealing a non-idempotent migration.
      await pool.query(migration001);
      await pool.query(migration002);
      await pool.query(migration003);
      await pool.query(migration004);
      await pool.query(migration005);
      await pool.query(migration006);

      // Provision exactly one immutable identity for this disposable authority DB.
      await pool.query(
        `INSERT INTO witness_local_authority_identity
          (authority_id, authority_key_id, authority_set_version)
         VALUES ('preflight-authority-1', 'preflight-key-1', 5)`,
      );

      // The authority-local sequence allocator must be atomic under concurrent
      // requests, independent across authority IDs, and never reuse a value.
      const allocateAuthoritySequence = createPostgresWitnessAuthoritySequenceAllocator({
        pool, authorityId: "authority-sequence-test",
      });
      const allocated = await Promise.all(Array.from({ length: 12 }, () => allocateAuthoritySequence()));
      const sequenceValues = allocated.sort((a, b) => a - b);
      assert.deepEqual(sequenceValues, Array.from({ length: 12 }, (_, index) => index + 1));
      assert.equal(await allocateAuthoritySequence(), 13);
      const allocateIndependentSequence = createPostgresWitnessAuthoritySequenceAllocator({
        pool, authorityId: "authority-sequence-other",
      });
      assert.equal(await allocateIndependentSequence(), 1);
      await assert.rejects(
        pool.query("SELECT witness_allocate_authority_statement_sequence($1)", ["invalid authority id"]),
        /WITNESS_AUTHORITY_ID_INVALID/,
      );
      await assert.rejects(
        pool.query("UPDATE witness_authority_statement_sequence SET statement_sequence = 1 WHERE authority_id = $1", ["authority-sequence-test"]),
        /WITNESS_AUTHORITY_SEQUENCE_MUST_INCREMENT_BY_ONE/,
      );
      await assert.rejects(
        pool.query("DELETE FROM witness_authority_statement_sequence WHERE authority_id = $1", ["authority-sequence-test"]),
        /WITNESS_AUTHORITY_SEQUENCE_TOMBSTONE_REQUIRED/,
      );
      await assert.rejects(
        pool.query("TRUNCATE witness_authority_statement_sequence"),
        /WITNESS_AUTHORITY_SEQUENCE_TRUNCATE_FORBIDDEN/,
      );
      await pool.query(
        "INSERT INTO witness_authority_statement_sequence (authority_id, statement_sequence) VALUES ($1, $2)",
        ["authority-sequence-exhausted", 9007199254740991],
      );
      const exhaustedAllocator = createPostgresWitnessAuthoritySequenceAllocator({
        pool, authorityId: "authority-sequence-exhausted",
      });
      await assert.rejects(exhaustedAllocator(), /WITNESS_AUTHORITY_SEQUENCE_EXHAUSTED/);

      // Exercise the complete issuer -> PostgreSQL sequence -> Ed25519 verifier
      // composition against this real primary, not a mocked sequence callback.
      const preflightPairs = Array.from({ length: 4 }, () => generateKeyPairSync("ed25519"));
      const preflightAuthoritySet = {
        version: 5,
        authorities: preflightPairs.map((pair, index) => ({
          authorityId: `preflight-authority-${index + 1}`,
          keyId: `preflight-key-${index + 1}`,
          publicKey: pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex"),
          revoked: false,
        })),
      };
      const preflightRequest = {
        challenge: randomBytes(32).toString("hex"),
        chainId: "snn-preflight-integration",
        validatorPublicKey: "b".repeat(64),
        signerInstanceId: "ci-preflight-signer",
        consensusHeight: 12,
        consensusRound: 0,
        consensusOperationType: "prevote",
        operationId: randomBytes(32).toString("hex"),
        requestDigest: createHash("sha256").update("preflight-integration-request").digest("hex"),
      };
      const mismatchedPreflightIssuer = createPostgresWitnessAuthorityStateIssuer({
        pool,
        authorityId: "attacker-selected-authority",
        keyId: "preflight-key-1",
        authoritySetVersion: preflightAuthoritySet.version,
        privateKey: preflightPairs[0].privateKey,
        readAuthoritativeState: async () => {
          throw new Error("state reader must not run for a mismatched database identity");
        },
      });
      await assert.rejects(
        mismatchedPreflightIssuer.issue(preflightRequest),
        (error) => error.code === "WITNESS_AUTHORITY_DATABASE_IDENTITY_MISMATCH",
      );

      const preflightIssuer = createPostgresWitnessAuthorityStateIssuer({
        pool,
        authorityId: "preflight-authority-1",
        keyId: "preflight-key-1",
        authoritySetVersion: preflightAuthoritySet.version,
        privateKey: preflightPairs[0].privateKey,
        readAuthoritativeState: async (_client, identity) => ({
          ...identity,
          generation: 4,
          journalDigest: "e".repeat(64),
          fenceEpoch: 2,
          signerStatus: "ACTIVE",
          operationPhase: "ABSENT",
          resultDigest: null,
          auditCheckpoint: "integration-audit-checkpoint",
          resultCode: "STATE_OK",
        }),
      });
      const preflightStatement = await preflightIssuer.issue(preflightRequest);
      const preflightVerified = verifyWitnessAuthorityStateStatement({
        statement: preflightStatement,
        authoritySet: preflightAuthoritySet,
        expected: {
          protocol: "SNN-WITNESS-AUTHORITY-STATE-v1",
          authoritySetVersion: preflightAuthoritySet.version,
          ...preflightRequest,
        },
        highestAcceptedSequence: 0,
      });
      assert.equal(preflightVerified.authorityId, "preflight-authority-1");
      assert.equal(preflightVerified.statementSequence, 1);

      const validatorKeys = generateKeyPairSync("ed25519");
      const validatorPublicKey = validatorKeys.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
      const chainId = "snn-witness-integration";
      const signerInstanceId = "ci-signer-01";
      const fenceEpoch = 1;
      await pool.query(
        `INSERT INTO witness_validator_state (
          chain_id, validator_public_key, signer_instance_id, enrollment_status,
          generation, journal_digest, last_committed_sequence, fence_epoch
        ) VALUES ($1,$2,$3,'ENROLLED',0,$4,1,$5)`,
        [chainId, validatorPublicKey, signerInstanceId, Buffer.alloc(32, 0x11), fenceEpoch],
      );

      // Exercise one authority's own durable journal independently of the
      // signer-side quorum ledger: local transitions commit with matching
      // append-only audit entries and advance the local journal head.
      // Verify migration 005 against a live PostgreSQL engine, not source-text matching.
      await assert.rejects(
        pool.query(`UPDATE witness_local_authority_identity
          SET authority_key_id = 'attacker-selected-key' WHERE authority_id = 'preflight-authority-1'`),
        /WITNESS_LOCAL_AUTHORITY_IDENTITY_IMMUTABLE/,
      );
      await assert.rejects(
        pool.query(`DELETE FROM witness_local_authority_identity
          WHERE authority_id = 'preflight-authority-1'`),
        /WITNESS_LOCAL_AUTHORITY_IDENTITY_IMMUTABLE/,
      );
      await assert.rejects(
        pool.query("TRUNCATE witness_local_authority_identity"),
        /WITNESS_LOCAL_AUTHORITY_IDENTITY_IMMUTABLE/,
      );

      // Runtime principal receives read-only identity access. This is a
      // privilege-boundary test, distinct from trigger tests run as the
      // migration owner/superuser above.
      await pool.query("CREATE ROLE witness_runtime_ci NOLOGIN");
      await pool.query("GRANT SELECT ON witness_local_authority_identity TO witness_runtime_ci");
      const runtimeClient = await pool.connect();
      try {
        await runtimeClient.query("SET ROLE witness_runtime_ci");
        const identityRead = await runtimeClient.query(
          "SELECT authority_id, authority_key_id, authority_set_version FROM witness_local_authority_identity",
        );
        assert.equal(identityRead.rows.length, 1);
        await assert.rejects(
          runtimeClient.query("UPDATE witness_local_authority_identity SET authority_key_id = 'runtime-write'"),
          (error) => error.code === "42501",
        );
        await assert.rejects(
          runtimeClient.query("DELETE FROM witness_local_authority_identity"),
          (error) => error.code === "42501",
        );
        await assert.rejects(
          runtimeClient.query("TRUNCATE witness_local_authority_identity"),
          (error) => error.code === "42501",
        );
      } finally {
        await runtimeClient.query("RESET ROLE");
        runtimeClient.release();
      }

      // The adapter must work through a dedicated NOLOGIN role with only the
      // column-level writes needed for reserve/intent/result transitions.
      await pool.query("CREATE ROLE witness_local_adapter_ci NOLOGIN");
      await pool.query("GRANT witness_local_adapter_runtime TO witness_local_adapter_ci");
      const runtimePool = {
        query: (...args) => pool.query(...args),
        connect: async () => {
          const client = await pool.connect();
          await client.query("SET ROLE witness_local_adapter_ci");
          const release = client.release.bind(client);
          client.release = (error) => {
            client.query("RESET ROLE").then(
              () => release(error),
              () => release(true),
            );
          };
          return client;
        },
      };
      const limitedRuntime = await runtimePool.connect();
      try {
        await assert.rejects(
          limitedRuntime.query("UPDATE witness_local_authority_identity SET authority_key_id='runtime-forbidden'"),
          (error) => error.code === "42501",
        );
        await assert.rejects(
          limitedRuntime.query("DELETE FROM witness_local_signing_audit"),
          (error) => error.code === "42501",
        );
        await assert.rejects(
          limitedRuntime.query("TRUNCATE witness_local_signing_audit"),
          (error) => error.code === "42501",
        );
      } finally {
        limitedRuntime.release();
      }
      await pool.query(
        `INSERT INTO witness_local_journal_head (
          chain_id, validator_public_key, signer_instance_id, generation,
          journal_digest, fence_epoch, enrollment_status, audit_sequence
        ) VALUES ($1,$2,$3,0,$4,$5,'ENROLLED',0)`,
        [chainId, validatorPublicKey, signerInstanceId, Buffer.alloc(32, 0x11), fenceEpoch],
      );
      const localOperationId = randomBytes(32).toString("hex");
      const localRequestDigest = randomBytes(32);
      const localMessageDigest = randomBytes(32);
      const localIntentDigest = Buffer.alloc(32, 0x22);
      const localResultJournalDigest = Buffer.alloc(32, 0x33);
      const localResultDigest = Buffer.alloc(32, 0x44);
      const localClient = await pool.connect();
      try {
        await localClient.query("BEGIN");
        await localClient.query(
          `INSERT INTO witness_local_signing_operations (
            chain_id, validator_public_key, operation_id, signer_instance_id,
            operation_type, consensus_height, consensus_round, request_digest,
            message_digest, fence_epoch, phase
          ) VALUES ($1,$2,$3,$4,'prevote',900,0,$5,$6,$7,'RESERVED')`,
          [chainId, validatorPublicKey, localOperationId, signerInstanceId,
            localRequestDigest, localMessageDigest, fenceEpoch],
        );
        const audit1Previous = "00".repeat(32);
        const audit1Hash = computeWitnessLocalAuditEventHash({
          previousAuditHash: audit1Previous, auditSequence: 1, chainId, validatorPublicKey,
          operationId: localOperationId, eventType: "RESERVED",
          requestDigest: localRequestDigest.toString("hex"), fenceEpoch,
          previousGeneration: null, resultingGeneration: null,
          previousJournalDigest: null, resultingJournalDigest: null,
        });
        await localClient.query(
          `INSERT INTO witness_local_signing_audit (
            audit_sequence, chain_id, validator_public_key, operation_id,
            event_type, request_digest, fence_epoch, previous_audit_hash, audit_hash
          ) VALUES (1,$1,$2,$3,'RESERVED',$4,$5,$6,$7)`,
          [chainId, validatorPublicKey, localOperationId, localRequestDigest, fenceEpoch,
            Buffer.from(audit1Previous, "hex"), Buffer.from(audit1Hash, "hex")],
        );
        await localClient.query(
          `UPDATE witness_local_journal_head SET audit_sequence=1, audit_hash=$3
            WHERE chain_id=$1 AND validator_public_key=$2`,
          [chainId, validatorPublicKey, Buffer.from(audit1Hash, "hex")],
        );
        await localClient.query("COMMIT");

        await localClient.query("BEGIN");
        await localClient.query(
          `UPDATE witness_local_signing_operations SET
            phase='INTENT_COMMITTED', previous_generation=0, resulting_generation=1,
            previous_journal_digest=$4, resulting_journal_digest=$5,
            intent_receipt_payload=$6::jsonb
           WHERE chain_id=$1 AND validator_public_key=$2 AND operation_id=$3`,
          [chainId, validatorPublicKey, localOperationId, Buffer.alloc(32, 0x11),
            localIntentDigest, JSON.stringify({ receipt: "intent-local", resultCode: "INTENT_LOCAL" })],
        );
        const audit2Hash = computeWitnessLocalAuditEventHash({
          previousAuditHash: audit1Hash, auditSequence: 2, chainId, validatorPublicKey,
          operationId: localOperationId, eventType: "INTENT_COMMITTED",
          requestDigest: localRequestDigest.toString("hex"), fenceEpoch,
          previousGeneration: 0, resultingGeneration: 1,
          previousJournalDigest: Buffer.alloc(32, 0x11).toString("hex"),
          resultingJournalDigest: localIntentDigest.toString("hex"),
          resultCode: "INTENT_LOCAL",
        });
        await localClient.query(
          `INSERT INTO witness_local_signing_audit (
            audit_sequence, chain_id, validator_public_key, operation_id,
            event_type, request_digest, fence_epoch, previous_generation,
            resulting_generation, previous_journal_digest, resulting_journal_digest,
            previous_audit_hash, audit_hash, result_code
          ) VALUES (2,$1,$2,$3,'INTENT_COMMITTED',$4,$5,0,1,$6,$7,$8,$9,'INTENT_LOCAL')`,
          [chainId, validatorPublicKey, localOperationId, localRequestDigest, fenceEpoch,
            Buffer.alloc(32, 0x11), localIntentDigest, Buffer.from(audit1Hash, "hex"),
            Buffer.from(audit2Hash, "hex")],
        );
        await localClient.query(
          `UPDATE witness_local_journal_head SET generation=1,
            journal_digest=$3, audit_sequence=2, audit_hash=$4
            WHERE chain_id=$1 AND validator_public_key=$2`,
          [chainId, validatorPublicKey, localIntentDigest, Buffer.from(audit2Hash, "hex")],
        );
        await localClient.query("COMMIT");

        await localClient.query("BEGIN");
        await localClient.query(
          `UPDATE witness_local_signing_operations SET
            phase='RESULT_COMMITTED', previous_generation=1, resulting_generation=2,
            previous_journal_digest=$4, resulting_journal_digest=$5,
            result_digest=$6, result_receipt_payload=$7::jsonb,
            completed_at=clock_timestamp()
           WHERE chain_id=$1 AND validator_public_key=$2 AND operation_id=$3`,
          [chainId, validatorPublicKey, localOperationId, localIntentDigest,
            localResultJournalDigest, localResultDigest, JSON.stringify({ receipt: "result-local", resultCode: "RESULT_LOCAL" })],
        );
        const audit3Hash = computeWitnessLocalAuditEventHash({
          previousAuditHash: audit2Hash, auditSequence: 3, chainId, validatorPublicKey,
          operationId: localOperationId, eventType: "RESULT_COMMITTED",
          requestDigest: localRequestDigest.toString("hex"), fenceEpoch,
          previousGeneration: 1, resultingGeneration: 2,
          previousJournalDigest: localIntentDigest.toString("hex"),
          resultingJournalDigest: localResultJournalDigest.toString("hex"),
          resultCode: "RESULT_LOCAL",
        });
        await localClient.query(
          `INSERT INTO witness_local_signing_audit (
            audit_sequence, chain_id, validator_public_key, operation_id,
            event_type, request_digest, fence_epoch, previous_generation,
            resulting_generation, previous_journal_digest, resulting_journal_digest,
            previous_audit_hash, audit_hash, result_code
          ) VALUES (3,$1,$2,$3,'RESULT_COMMITTED',$4,$5,1,2,$6,$7,$8,$9,'RESULT_LOCAL')`,
          [chainId, validatorPublicKey, localOperationId, localRequestDigest, fenceEpoch,
            localIntentDigest, localResultJournalDigest, Buffer.from(audit2Hash, "hex"),
            Buffer.from(audit3Hash, "hex")],
        );
        await localClient.query(
          `UPDATE witness_local_journal_head SET generation=2,
            journal_digest=$3, audit_sequence=3, audit_hash=$4
            WHERE chain_id=$1 AND validator_public_key=$2`,
          [chainId, validatorPublicKey, localResultJournalDigest, Buffer.from(audit3Hash, "hex")],
        );
        await localClient.query("COMMIT");
      } catch (error) {
        await localClient.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        localClient.release();
      }
      const localHead = await pool.query(
        `SELECT generation, journal_digest, audit_sequence
          FROM witness_local_journal_head WHERE chain_id=$1 AND validator_public_key=$2`,
        [chainId, validatorPublicKey],
      );
      assert.equal(Number(localHead.rows[0].generation), 2);
      assert.equal(localHead.rows[0].journal_digest.toString("hex"), localResultJournalDigest.toString("hex"));
      assert.equal(Number(localHead.rows[0].audit_sequence), 3);
      const localAudit = await pool.query(
        `SELECT event_type FROM witness_local_signing_audit
          WHERE chain_id=$1 AND validator_public_key=$2 AND operation_id=$3
          ORDER BY audit_sequence`,
        [chainId, validatorPublicKey, localOperationId],
      );
      assert.deepEqual(localAudit.rows.map((row) => row.event_type),
        ["RESERVED", "INTENT_COMMITTED", "RESULT_COMMITTED"]);
      await assert.rejects(
        pool.query(
          `UPDATE witness_local_signing_operations SET phase='RESERVED'
            WHERE chain_id=$1 AND validator_public_key=$2 AND operation_id=$3`,
          [chainId, validatorPublicKey, localOperationId],
        ),
        /WITNESS_LOCAL_PHASE_TRANSITION_INVALID/,
      );
      await assert.rejects(
        pool.query("TRUNCATE witness_local_signing_audit"),
        /WITNESS_LOCAL_TRUNCATE_FORBIDDEN/,
      );

      const authorities = Array.from({ length: 4 }, (_, index) => {
        const pair = generateKeyPairSync("ed25519");
        return {
          authorityId: `witness-${index + 1}`,
          keyId: `key-${index + 1}-v1`,
          publicKey: pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex"),
          privateKey: pair.privateKey,
        };
      });
      const authoritySet = {
        version: 1,
        authorities: authorities.map(({ privateKey, ...authority }) => ({ ...authority, revoked: false })),
      };
      const domain = Buffer.from("SNN-WITNESS-RECEIPT-v1\n", "utf8");
      const receiptBundle = (expected) => ({
        authoritySet,
        receipts: authorities.slice(0, 3).map((authority) => {
          const payload = {
            protocol: "SNN-WITNESS-RECEIPT-v1",
            authoritySetVersion: authoritySet.version,
            authorityId: authority.authorityId,
            authorityKeyId: authority.keyId,
            chainId: expected.chainId,
            validatorPublicKey: expected.validatorPublicKey,
            signerInstanceId: expected.signerInstanceId,
            operationType: expected.operationType,
            operationId: expected.operationId,
            requestDigest: expected.requestDigest,
            previousGeneration: expected.previousGeneration,
            resultingGeneration: expected.resultingGeneration,
            previousJournalDigest: expected.previousJournalDigest,
            resultingJournalDigest: expected.resultingJournalDigest,
            resultDigest: expected.resultDigest ?? null,
            fenceEpoch: expected.fenceEpoch,
            terminalStatus: expected.terminalStatus,
            resultCode: expected.resultCode,
            auditCheckpoint: "sha256:" + "c".repeat(64),
          };
          const bytes = Buffer.concat([domain, canonicalizeWitnessReceiptPayload(payload)]);
          return { payload, signature: sign(null, bytes, authority.privateKey).toString("hex") };
        }),
      });
      const message = "SNN-VOTE-v1|snn-witness-integration|prevote|7|0|" + "e".repeat(64);
      const messageDigest = createHash("sha256").update(message, "utf8").digest("hex");
      const operation = withRequestDigest({
        chainId,
        validatorPublicKey,
        signerInstanceId,
        operationId: randomBytes(32).toString("hex"),
        operationType: "prevote",
        consensusHeight: 7,
        consensusRound: 0,
        messageDigest,
        fenceEpoch,
      });
      const expectedReceipt = {
        authoritySetVersion: 1,
        previousGeneration: 4,
        resultingGeneration: 5,
        previousJournalDigest: "a".repeat(64),
        resultingJournalDigest: "b".repeat(64),
        terminalStatus: "COMMITTED",
        resultCode: "ACCEPTED",
      };
      const ledger = createPostgresWitnessSigningLedger({
        pool,
        authoritativePrimary: true,
        verifyReceiptQuorum: verifyWitnessReceiptQuorum,
        verifySignature: async ({ validatorPublicKey: keyHex, message: signedMessage, signature }) => {
          const publicKey = Buffer.concat([
            Buffer.from("302a300506032b6570032100", "hex"),
            Buffer.from(keyHex, "hex"),
          ]);
          const { createPublicKey } = await import("node:crypto");
          return verify(
            null,
            Buffer.from(signedMessage, "utf8"),
            createPublicKey({ key: publicKey, format: "der", type: "spki" }),
            Buffer.from(signature, "hex"),
          );
        },
      });

      const reserved = await ledger.reserve(operation);
      assert.equal(reserved.phase, "INTENT_PENDING");
      assert.equal((await ledger.reserve(operation)).operationId, operation.operationId);

      const conflictingTuple = withRequestDigest({ ...operation, operationId: randomBytes(32).toString("hex") });
      await assert.rejects(
        ledger.reserve(conflictingTuple),
        (error) => error.code === "WITNESS_CONSENSUS_TUPLE_ALREADY_RESERVED",
      );

      const intentExpected = {
        ...expectedReceipt,
        protocol: "SNN-WITNESS-RECEIPT-v1",
        chainId,
        validatorPublicKey,
        signerInstanceId,
        operationType: "INTENT",
        operationId: operation.operationId,
        requestDigest: operation.requestDigest,
        fenceEpoch,
      };
      const intent = await ledger.commitIntent({
        operation,
        receiptBundle: receiptBundle(intentExpected),
        expectedReceipt,
      });
      assert.equal(intent.phase, "INTENT_COMMITTED");

      const validatorSignature = sign(null, Buffer.from(message, "utf8"), validatorKeys.privateKey).toString("hex");
      const resultExpected = {
        ...intentExpected,
        operationType: "SIGNATURE_RESULT",
        resultDigest: createHash("sha256").update(Buffer.from(validatorSignature, "hex")).digest("hex"),
      };
      const forgedResultExpected = { ...resultExpected, resultDigest: "9".repeat(64) };
      await assert.rejects(
        ledger.commitResult({
          operation,
          message,
          signature: validatorSignature,
          receiptBundle: receiptBundle(forgedResultExpected),
          expectedReceipt,
        }),
        (error) => error.message === "WITNESS_RECEIPT_OPERATION_BINDING_MISMATCH",
      );
      const stillIntent = await ledger.status(operation);
      assert.equal(stillIntent.operation.phase, "INTENT_COMMITTED",
        "a signed receipt for a different signature digest must not advance the result state");

      const committed = await ledger.commitResult({
        operation,
        message,
        signature: validatorSignature,
        receiptBundle: receiptBundle(resultExpected),
        expectedReceipt,
      });
      assert.equal(committed.phase, "COMMITTED");
      assert.equal(committed.signature, validatorSignature);

      const status = await ledger.status(operation);
      assert.equal(status.status, "FOUND");
      assert.equal(status.operation.phase, "COMMITTED");
      assert.equal(status.operation.signature, validatorSignature);

      const audit = await pool.query(
        `SELECT event_type FROM witness_signing_audit
          WHERE chain_id = $1 AND validator_public_key = $2 AND operation_id = $3
          ORDER BY audit_id`,
        [chainId, validatorPublicKey, operation.operationId],
      );
      assert.deepEqual(audit.rows.map((row) => row.event_type),
        ["RESERVED", "INTENT_COMMITTED", "RESULT_COMMITTED"]);

      await assert.rejects(
        pool.query(
          `DELETE FROM witness_signing_audit
            WHERE chain_id = $1 AND validator_public_key = $2 AND operation_id = $3`,
          [chainId, validatorPublicKey, operation.operationId],
        ),
        /WITNESS_SIGNING_AUDIT_APPEND_ONLY/,
      );
      await assert.rejects(
        pool.query(
          `DELETE FROM witness_signing_operations
            WHERE chain_id = $1 AND validator_public_key = $2 AND operation_id = $3`,
          [chainId, validatorPublicKey, operation.operationId],
        ),
        /WITNESS_SIGNING_TOMBSTONE_REQUIRED/,
      );

      // The deferred constraint trigger must roll back a pending row whose
      // matching RESERVED audit event is missing at transaction commit.
      const missingAuditId = randomBytes(32).toString("hex");
      const rawClient = await pool.connect();
      try {
        await rawClient.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
        await rawClient.query(
          `INSERT INTO witness_signing_operations (
            chain_id, validator_public_key, signer_instance_id, operation_id,
            operation_type, consensus_height, consensus_round, request_digest,
            message_digest, phase, fence_epoch
          ) VALUES ($1,$2,$3,$4,'proposal',8,0,$5,$6,'INTENT_PENDING',$7)`,
          [chainId, validatorPublicKey, signerInstanceId, missingAuditId,
            Buffer.alloc(32, 0x31), Buffer.alloc(32, 0x32), fenceEpoch],
        );
        await assert.rejects(
          rawClient.query("COMMIT"),
          /WITNESS_SIGNING_RESERVATION_AUDIT_MISSING/,
        );
        await rawClient.query("ROLLBACK");
      } finally {
        rawClient.release();
      }
      const missingAuditRow = await pool.query(
        `SELECT count(*)::int AS count FROM witness_signing_operations
          WHERE chain_id = $1 AND validator_public_key = $2 AND operation_id = $3`,
        [chainId, validatorPublicKey, missingAuditId],
      );
      assert.equal(missingAuditRow.rows[0].count, 0);

      // Two independent connections race to reserve the same consensus tuple
      // with different operation IDs. The unique tuple constraint must allow
      // exactly one winner; a loser may only retry its own ID and must not sign.
      const raceBase = {
        ...operation,
        operationType: "precommit",
        consensusHeight: 9,
        consensusRound: 0,
      };
      const raceA = withRequestDigest({
        ...raceBase,
        operationId: randomBytes(32).toString("hex"),
        messageDigest: createHash("sha256").update("race-message-a").digest("hex"),
      });
      const raceB = withRequestDigest({
        ...raceBase,
        operationId: randomBytes(32).toString("hex"),
        messageDigest: createHash("sha256").update("race-message-b").digest("hex"),
      });
      const raced = await Promise.allSettled([ledger.reserve(raceA), ledger.reserve(raceB)]);
      assert.equal(raced.filter((entry) => entry.status === "fulfilled").length, 1);
      assert.equal(raced.filter((entry) => entry.status === "rejected").length, 1);
      const raceRows = await pool.query(
        `SELECT count(*)::int AS count FROM witness_signing_operations
          WHERE chain_id = $1 AND validator_public_key = $2
            AND consensus_height = 9 AND consensus_round = 0 AND operation_type = 'precommit'`,
        [chainId, validatorPublicKey],
      );
      assert.equal(raceRows.rows[0].count, 1);

      // Concurrent exact retries of one stable operation ID may receive a
      // serialization-retry response, but they must converge on one row when
      // the caller retries the SAME ID after resolving the first outcome.
      const sameOperation = withRequestDigest({
        ...operation,
        operationId: randomBytes(32).toString("hex"),
        operationType: "proposal",
        consensusHeight: 12,
        messageDigest: createHash("sha256").update("same-operation-message").digest("hex"),
      });
      const sameIdRace = await Promise.allSettled([
        ledger.reserve(sameOperation),
        ledger.reserve(sameOperation),
      ]);
      assert.ok(sameIdRace.some((entry) => entry.status === "fulfilled"),
        "at least one exact operation reservation must commit");
      const sameIdRetry = await ledger.reserve(sameOperation);
      assert.equal(sameIdRetry.operationId, sameOperation.operationId);
      const sameIdRows = await pool.query(
        `SELECT count(*)::int AS count FROM witness_signing_operations
          WHERE chain_id = $1 AND validator_public_key = $2 AND operation_id = $3`,
        [chainId, validatorPublicKey, sameOperation.operationId],
      );
      assert.equal(sameIdRows.rows[0].count, 1);

      // A cryptographically valid but explicitly REJECTED receipt must
      // never be accepted as proof that a signing intent was committed.
      const rejectedOperation = withRequestDigest({
        ...operation,
        operationId: randomBytes(32).toString("hex"),
        operationType: "proposal",
        consensusHeight: 10,
        messageDigest: createHash("sha256").update("rejected-intent-message").digest("hex"),
      });
      await ledger.reserve(rejectedOperation);
      const rejectedReceipt = {
        ...expectedReceipt,
        terminalStatus: "REJECTED",
        resultCode: "DENIED",
      };
      const rejectedIntentExpected = {
        ...rejectedReceipt,
        protocol: "SNN-WITNESS-RECEIPT-v1",
        chainId,
        validatorPublicKey,
        signerInstanceId,
        operationType: "INTENT",
        operationId: rejectedOperation.operationId,
        requestDigest: rejectedOperation.requestDigest,
        fenceEpoch,
      };
      await assert.rejects(
        ledger.commitIntent({
          operation: rejectedOperation,
          receiptBundle: receiptBundle(rejectedIntentExpected),
          expectedReceipt: rejectedReceipt,
        }),
        (error) => error.code === "WITNESS_RECEIPT_EXPECTATION_INVALID",
      );
      const rejectedStatus = await ledger.status(rejectedOperation);
      assert.equal(rejectedStatus.operation.phase, "INTENT_PENDING");

      await pool.query(
        `UPDATE witness_validator_state SET fence_epoch = 2
          WHERE chain_id = $1 AND validator_public_key = $2`,
        [chainId, validatorPublicKey],
      );
      await assert.rejects(
        ledger.reserve(withRequestDigest({ ...operation, operationId: randomBytes(32).toString("hex"),
          consensusHeight: 8, messageDigest: createHash("sha256").update("next-message").digest("hex") })),
        (error) => error.code === "WITNESS_SIGNING_FENCE_OR_ENROLLMENT_INVALID",
      );

      // Exercise the real authority-local adapter (not hand-written SQL transitions)
      // on a second validator identity in this disposable PostgreSQL primary.
      const localValidatorKeys = generateKeyPairSync("ed25519");
      const localValidatorPublicKey = localValidatorKeys.publicKey
        .export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
      const localChainId = "snn-local-store-adapter";
      const localSignerId = "ci-local-store-signer";
      const localFenceEpoch = 1;
      const initialJournalDigest = Buffer.alloc(32, 0x51);
      await pool.query(
        `INSERT INTO witness_validator_state (
          chain_id, validator_public_key, signer_instance_id, enrollment_status,
          generation, journal_digest, last_committed_sequence, fence_epoch
        ) VALUES ($1,$2,$3,'ENROLLED',0,$4,1,$5)`,
        [localChainId, localValidatorPublicKey, localSignerId, initialJournalDigest, localFenceEpoch],
      );
      await pool.query(
        `INSERT INTO witness_local_journal_head (
          chain_id, validator_public_key, signer_instance_id, generation,
          journal_digest, fence_epoch, enrollment_status, audit_sequence
        ) VALUES ($1,$2,$3,0,$4,$5,'ENROLLED',0)`,
        [localChainId, localValidatorPublicKey, localSignerId, initialJournalDigest, localFenceEpoch],
      );
      const localMessage = "SNN-LOCAL-STORE-v1|prevote|101|0|" + "d".repeat(64);
      const localOperation = withRequestDigest({
        chainId: localChainId,
        validatorPublicKey: localValidatorPublicKey,
        signerInstanceId: localSignerId,
        operationId: randomBytes(32).toString("hex"),
        operationType: "prevote",
        consensusHeight: 101,
        consensusRound: 0,
        messageDigest: createHash("sha256").update(localMessage, "utf8").digest("hex"),
        fenceEpoch: localFenceEpoch,
      });
      const localStore = createPostgresWitnessAuthorityLocalStore({
        pool: runtimePool,
        authorityId: "preflight-authority-1",
        keyId: "preflight-key-1",
        authoritySetVersion: 5,
        authoritativePrimary: true,
        verifyValidatorSignature: async ({ validatorPublicKey, message, signature }) =>
          validatorPublicKey === localValidatorPublicKey &&
          verify(null, Buffer.from(message, "utf8"), localValidatorKeys.publicKey, Buffer.from(signature, "hex")),
      });
      const concurrentReservations = await Promise.all([
        localStore.reserve(localOperation),
        localStore.reserve(localOperation),
        localStore.reserve(localOperation),
      ]);
      assert.ok(concurrentReservations.every((entry) => entry.operationId === localOperation.operationId));
      const localReserved = await localStore.reserve(localOperation);
      assert.equal(localReserved.phase, "RESERVED");
      assert.equal((await localStore.reserve(localOperation)).operationId, localOperation.operationId);
      const conflictingLocalRetry = withRequestDigest({
        ...localOperation,
        messageDigest: createHash("sha256").update("different-message", "utf8").digest("hex"),
      });
      await assert.rejects(
        localStore.reserve(conflictingLocalRetry),
        (error) => error.code === "WITNESS_LOCAL_OPERATION_ID_REUSE_CONFLICT",
      );
      // Simulate a lost COMMIT acknowledgement after PostgreSQL has committed.
      // Recovery must query/retry the SAME operation ID and must not advance twice.
      let loseNextCommitAck = false;
      const ackLossPool = {
        query: (...args) => runtimePool.query(...args),
        connect: async () => {
          const client = await runtimePool.connect();
          const originalQuery = client.query.bind(client);
          client.query = async (...args) => {
            const result = await originalQuery(...args);
            if (loseNextCommitAck && String(args[0]).trim().toUpperCase() === "COMMIT") {
              loseNextCommitAck = false;
              throw new Error("simulated connection loss after server COMMIT");
            }
            return result;
          };
          return client;
        },
      };
      const ackLossStore = createPostgresWitnessAuthorityLocalStore({
        pool: ackLossPool,
        authorityId: "preflight-authority-1",
        keyId: "preflight-key-1",
        authoritySetVersion: 5,
        authoritativePrimary: true,
        verifyValidatorSignature: async ({ validatorPublicKey, message, signature }) =>
          validatorPublicKey === localValidatorPublicKey &&
          verify(null, Buffer.from(message, "utf8"), localValidatorKeys.publicKey, Buffer.from(signature, "hex")),
      });
      loseNextCommitAck = true;
      await assert.rejects(
        ackLossStore.commitIntent({ ...localOperation, resultCode: "INTENT_OK" }),
        (error) => error.code === "WITNESS_LOCAL_COMMIT_OUTCOME_UNKNOWN",
      );
      // Reconstruct the adapter as if the authority process restarted after
      // losing the COMMIT acknowledgement. Recovery is database-backed, not
      // dependent on the original in-memory adapter instance.
      const restartedAfterLostAckStore = createPostgresWitnessAuthorityLocalStore({
        pool: ackLossPool,
        authorityId: "preflight-authority-1",
        keyId: "preflight-key-1",
        authoritySetVersion: 5,
        authoritativePrimary: true,
        verifyValidatorSignature: async ({ validatorPublicKey, message, signature }) =>
          validatorPublicKey === localValidatorPublicKey &&
          verify(null, Buffer.from(message, "utf8"), localValidatorKeys.publicKey, Buffer.from(signature, "hex")),
      });
      const recoveredAfterLostAck = await restartedAfterLostAckStore.status(localOperation);
      assert.equal(recoveredAfterLostAck.status, "FOUND");
      assert.equal(recoveredAfterLostAck.operation.phase, "INTENT_COMMITTED");
      const localIntent = await restartedAfterLostAckStore.commitIntent({ ...localOperation, resultCode: "INTENT_OK" });
      assert.equal(localIntent.phase, "INTENT_COMMITTED");
      await assert.rejects(
        ackLossStore.commitIntent({ ...localOperation, resultCode: "DIFFERENT_INTENT_CODE" }),
        (error) => error.code === "WITNESS_LOCAL_RESULT_CODE_CONFLICT",
      );
      assert.equal(localIntent.receiptPayload.operationType, "INTENT");
      assert.equal(localIntent.receiptPayload.resultingGeneration, 1);
      const localSignature = sign(null, Buffer.from(localMessage, "utf8"), localValidatorKeys.privateKey).toString("hex");
      const localResult = await ackLossStore.commitResult({
        ...localOperation,
        message: localMessage,
        signature: localSignature,
        resultCode: "SIGNATURE_OK",
      });
      assert.equal(localResult.phase, "RESULT_COMMITTED");
      assert.equal(localResult.receiptPayload.operationType, "SIGNATURE_RESULT");
      assert.equal(localResult.receiptPayload.resultingGeneration, 2);
      assert.equal(localResult.receiptPayload.resultDigest,
        createHash("sha256").update(Buffer.from(localSignature, "hex")).digest("hex"));
      assert.deepEqual(
        await localStore.commitResult({
          ...localOperation, message: localMessage, signature: localSignature, resultCode: "SIGNATURE_OK",
        }),
        localResult,
      );
      await assert.rejects(
        ackLossStore.commitResult({
          ...localOperation, message: localMessage, signature: localSignature, resultCode: "DIFFERENT_RESULT_CODE",
        }),
        (error) => error.code === "WITNESS_LOCAL_RESULT_CODE_CONFLICT",
      );
      const localStatus = await ackLossStore.status(localOperation);
      assert.equal(localStatus.status, "FOUND");
      assert.equal(localStatus.operation.phase, "RESULT_COMMITTED");
      const wrongIdentityReadStore = createPostgresWitnessAuthorityLocalStore({
        pool,
        authorityId: "attacker-selected-authority",
        keyId: "attacker-selected-key",
        authoritySetVersion: 5,
        authoritativePrimary: true,
        verifyValidatorSignature: async () => true,
      });
      await assert.rejects(
        wrongIdentityReadStore.status(localOperation),
        (error) => error.code === "WITNESS_LOCAL_DATABASE_IDENTITY_MISMATCH",
      );
      const localFinalHead = await pool.query(
        `SELECT generation, journal_digest, audit_sequence FROM witness_local_journal_head
          WHERE chain_id=$1 AND validator_public_key=$2`,
        [localChainId, localValidatorPublicKey],
      );
      assert.equal(Number(localFinalHead.rows[0].generation), 2);
      assert.equal(Number(localFinalHead.rows[0].audit_sequence), 3);
      const localAdapterAudit = await pool.query(
        `SELECT event_type FROM witness_local_signing_audit
          WHERE chain_id=$1 AND validator_public_key=$2 AND operation_id=$3
          ORDER BY audit_sequence`,
        [localChainId, localValidatorPublicKey, localOperation.operationId],
      );
      assert.deepEqual(localAdapterAudit.rows.map((row) => row.event_type),
        ["RESERVED", "INTENT_COMMITTED", "RESULT_COMMITTED"]);
      const verifiedAudit = await ackLossStore.verifyAuditChain(localOperation);
      assert.equal(verifiedAudit.valid, true);
      assert.equal(verifiedAudit.verifiedEvents, 3);
      assert.equal(verifiedAudit.checkpoint, localResult.receiptPayload.auditCheckpoint);
      const auditHashes = await pool.query(
        `SELECT previous_audit_hash, audit_hash FROM witness_local_signing_audit
          WHERE chain_id=$1 AND validator_public_key=$2 ORDER BY audit_sequence`,
        [localChainId, localValidatorPublicKey],
      );
      assert.equal(Buffer.from(auditHashes.rows[0].previous_audit_hash).toString("hex"), "00".repeat(32));
      assert.notEqual(
        Buffer.from(auditHashes.rows[0].audit_hash).toString("hex"),
        Buffer.from(auditHashes.rows[1].audit_hash).toString("hex"),
      );
      // Simulate a database-owner-level tamper: disable user triggers, alter an
      // earlier audit hash, then verify the chain detects the broken link.
      await pool.query("ALTER TABLE witness_local_signing_audit DISABLE TRIGGER USER");
      try {
        await pool.query(
          `UPDATE witness_local_signing_audit SET audit_hash=decode(repeat('ab',32),'hex')
            WHERE chain_id=$1 AND validator_public_key=$2 AND audit_sequence=1`,
          [localChainId, localValidatorPublicKey],
        );
      } finally {
        await pool.query("ALTER TABLE witness_local_signing_audit ENABLE TRIGGER USER");
      }
      const tamperedAudit = await ackLossStore.verifyAuditChain(localOperation);
      assert.equal(tamperedAudit.valid, false);
      // An exact RESULT retry is still an authority transition read: it must
      // re-validate the complete audit chain before replaying its saved receipt.
      await assert.rejects(
        ackLossStore.commitResult({
          ...localOperation,
          message: localMessage,
          signature: localSignature,
          resultCode: "SIGNATURE_OK",
        }),
        (error) => error.code === "WITNESS_LOCAL_AUDIT_CHAIN_INVALID",
      );
      await assert.rejects(
        ackLossStore.reserve(localOperation),
        (error) => error.code === "WITNESS_LOCAL_AUDIT_CHAIN_INVALID",
      );
      await assert.rejects(
        ackLossStore.commitIntent({ ...localOperation, resultCode: "INTENT_OK" }),
        (error) => error.code === "WITNESS_LOCAL_AUDIT_CHAIN_INVALID",
      );
      await assert.rejects(
        ackLossStore.status(localOperation),
        (error) => error.code === "WITNESS_LOCAL_AUDIT_CHAIN_INVALID",
      );
    } finally {
      await pool.end();
    }
  },
);
