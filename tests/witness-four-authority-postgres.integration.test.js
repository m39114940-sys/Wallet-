import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createPostgresWitnessAuthorityLocalStore } from "../node/witness-authority-postgres-local-store.js";
import { computeWitnessOperationRequestDigest } from "../node/witness-postgres-signing-ledger.js";
import {
  canonicalizeWitnessReceiptPayload,
  verifyWitnessReceiptQuorum,
} from "../node/witness-authority-receipts.js";

const urls = [1, 2, 3, 4].map((n) => process.env[`WITNESS_AUTHORITY_${n}_URL`]);

test("four isolated Witness PostgreSQL authorities produce an independently verifiable 3-of-4 quorum",
  { skip: urls.some((url) => !url) && "four dedicated authority PostgreSQL URLs are required" },
  async () => {
    const { Pool } = await import("pg");
    const pools = urls.map((connectionString) => new Pool({ connectionString, max: 4 }));
    try {
      const migrations = [];
      for (const name of [
        "001_witness_operation_ledger.sql",
        "002_witness_signing_operation_ledger.sql",
        "003_witness_authority_statement_sequence.sql",
        "004_witness_authority_local_signing_journal.sql",
        "005_witness_authority_identity_immutability.sql",
        "006_witness_authority_audit_hash_chain.sql",
      ]) {
        migrations.push(await readFile(
          new URL(`../migrations/postgresql/${name}`, import.meta.url), "utf8",
        ));
      }
      const authorities = Array.from({ length: 4 }, (_, index) => {
        const pair = generateKeyPairSync("ed25519");
        return {
          authorityId: `witness-${index + 1}`,
          keyId: `witness-key-${index + 1}-v1`,
          publicKey: pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex"),
          privateKey: pair.privateKey,
        };
      });
      const authoritySet = {
        version: 5,
        communityAuthorityId: authorities[0].authorityId,
        authorities: authorities.map(({ privateKey, ...entry }) => ({ ...entry, revoked: false })),
      };
      const validator = generateKeyPairSync("ed25519");
      const validatorPublicKey = validator.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
      const chainId = "snn-four-authority-ci";
      const signerInstanceId = "four-authority-test-signer";
      const operationId = randomBytes(32).toString("hex");
      const message = "SNN-WITNESS-v1|prevote|44|0|" + "a".repeat(64);
      const messageDigest = createHash("sha256").update(message, "utf8").digest("hex");
      const operation = {
        chainId,
        validatorPublicKey,
        signerInstanceId,
        operationId,
        operationType: "prevote",
        consensusHeight: 44,
        consensusRound: 0,
        messageDigest,
        fenceEpoch: 1,
      };
      operation.requestDigest = computeWitnessOperationRequestDigest(operation);

      const receipts = [];
      const stores = [];
      for (let index = 0; index < 4; index += 1) {
        const pool = pools[index];
        for (const migration of migrations) await pool.query(migration);
        await pool.query(
          `INSERT INTO witness_local_authority_identity
             (authority_id, authority_key_id, authority_set_version)
           VALUES ($1,$2,$3)`,
          [authorities[index].authorityId, authorities[index].keyId, authoritySet.version],
        );
        // Three authorities share a common initial journal state. The fourth
        // deliberately starts from a conflicting state to prove conflict halt.
        const initialDigest = Buffer.alloc(32, index === 3 ? 0x62 : 0x61);
        await pool.query(
          `INSERT INTO witness_validator_state (
             chain_id, validator_public_key, signer_instance_id, enrollment_status,
             generation, journal_digest, last_committed_sequence, fence_epoch
           ) VALUES ($1,$2,$3,'ENROLLED',0,$4,1,1)`,
          [chainId, validatorPublicKey, signerInstanceId, initialDigest],
        );
        await pool.query(
          `INSERT INTO witness_local_journal_head (
             chain_id, validator_public_key, signer_instance_id, generation,
             journal_digest, fence_epoch, enrollment_status, audit_sequence
           ) VALUES ($1,$2,$3,0,$4,1,'ENROLLED',0)`,
          [chainId, validatorPublicKey, signerInstanceId, initialDigest],
        );
        const store = createPostgresWitnessAuthorityLocalStore({
          pool,
          authorityId: authorities[index].authorityId,
          keyId: authorities[index].keyId,
          authoritySetVersion: authoritySet.version,
          authoritativePrimary: true,
          verifyValidatorSignature: async ({ validatorPublicKey: key, message: signedMessage, signature }) =>
            key === validatorPublicKey &&
            verify(null, Buffer.from(signedMessage, "utf8"), validator.publicKey, Buffer.from(signature, "hex")),
        });
        stores.push(store);
        const reserved = await store.reserve(operation);
        assert.equal(reserved.phase, "RESERVED");
        const committed = await store.commitIntent({ ...operation, resultCode: "INTENT_OK" });
        assert.equal(committed.phase, "INTENT_COMMITTED");
        const retriedIntent = await store.commitIntent({ ...operation, resultCode: "INTENT_OK" });
        assert.equal(retriedIntent.phase, "INTENT_COMMITTED");
        assert.deepEqual(retriedIntent.receiptPayload, committed.receiptPayload);
        const recovered = await store.status(operation);
        assert.equal(recovered.status, "FOUND");
        assert.equal(recovered.verifiedAuditEvents, 2);
        assert.equal(recovered.auditCheckpoint, committed.receiptPayload.auditCheckpoint);
        const auditCheck = await store.verifyAuditChain(operation);
        assert.equal(auditCheck.valid, true);
        assert.equal(auditCheck.verifiedEvents, 2);
        assert.equal(auditCheck.checkpoint, committed.receiptPayload.auditCheckpoint);
        const payload = committed.receiptPayload;
        const signedBytes = Buffer.concat([
          Buffer.from("SNN-WITNESS-RECEIPT-v1\n", "utf8"),
          canonicalizeWitnessReceiptPayload(payload),
        ]);
        receipts.push({
          payload,
          signature: sign(null, signedBytes, authorities[index].privateKey).toString("hex"),
        });
      }

      const expected = {
        protocol: "SNN-WITNESS-RECEIPT-v1",
        authoritySetVersion: authoritySet.version,
        chainId,
        validatorPublicKey,
        signerInstanceId,
        operationType: "INTENT",
        operationId,
        requestDigest: operation.requestDigest,
        previousGeneration: 0,
        resultingGeneration: 1,
        previousJournalDigest: "61".repeat(32),
        resultingJournalDigest: receipts[0].payload.resultingJournalDigest,
        resultDigest: null,
        fenceEpoch: 1,
        terminalStatus: "COMMITTED",
        auditCheckpoint: receipts[0].payload.auditCheckpoint,
        resultCode: "INTENT_OK",
      };
      const quorum = verifyWitnessReceiptQuorum({
        receipts: receipts.slice(0, 3),
        authoritySet,
        expected,
      });
      assert.equal(quorum.matchingReceipts, 3);
      assert.throws(
        () => verifyWitnessReceiptQuorum({ receipts: receipts.slice(0, 2), authoritySet, expected }),
        /WITNESS_QUORUM_NOT_REACHED/,
      );
      const staleAuthoritySet = { ...authoritySet, version: authoritySet.version - 1 };
      assert.throws(
        () => verifyWitnessReceiptQuorum({
          receipts: receipts.slice(0, 3), authoritySet: staleAuthoritySet, expected,
        }),
        /WITNESS_RECEIPT_PAYLOAD_INVALID/,
      );
      assert.throws(
        () => verifyWitnessReceiptQuorum({ receipts, authoritySet, expected }),
        /WITNESS_RECEIPT_OPERATION_BINDING_MISMATCH/,
      );

      // Commit an exact validator signature and prove the result receipt is
      // replayable while the audit chain is intact.
      const signature = sign(null, Buffer.from(message, "utf8"), validator.privateKey).toString("hex");
      const resultInput = { ...operation, message, signature, resultCode: "SIGNATURE_OK" };
      const resultCommitted = await stores[0].commitResult(resultInput);
      assert.equal(resultCommitted.phase, "RESULT_COMMITTED");
      const resultRetry = await stores[0].commitResult(resultInput);
      assert.deepEqual(resultRetry.receiptPayload, resultCommitted.receiptPayload);

      // A corrupted history must block a new result transition, not only
      // status reads and idempotent result-receipt replay.
      await pools[1].query("ALTER TABLE witness_local_signing_audit DISABLE TRIGGER USER");
      try {
        await pools[1].query(
          `UPDATE witness_local_signing_audit SET result_code='TAMPERED'
            WHERE chain_id=$1 AND validator_public_key=$2 AND operation_id=$3
              AND event_type='RESERVED'`,
          [chainId, validatorPublicKey, operationId],
        );
      } finally {
        await pools[1].query("ALTER TABLE witness_local_signing_audit ENABLE TRIGGER USER");
      }
      await assert.rejects(
        () => stores[1].commitResult(resultInput),
        (error) => error?.code === "WITNESS_LOCAL_AUDIT_CHAIN_INVALID",
        "a new result receipt must not be issued over corrupted history",
      );

      // A corrupted history must also block a fresh INTENT transition.
      const followupMessage = `SNN-WITNESS-v1|prevote|45|0|${"a".repeat(64)}`;
      const followupOperation = {
        ...operation,
        operationId: randomBytes(32).toString("hex"),
        consensusHeight: 45,
        messageDigest: createHash("sha256").update(followupMessage, "utf8").digest("hex"),
      };
      followupOperation.requestDigest = computeWitnessOperationRequestDigest(followupOperation);
      await stores[2].reserve(followupOperation);
      await pools[2].query("ALTER TABLE witness_local_signing_audit DISABLE TRIGGER USER");
      try {
        await pools[2].query(
          `UPDATE witness_local_signing_audit SET result_code='TAMPERED'
            WHERE chain_id=$1 AND validator_public_key=$2 AND operation_id=$3
              AND event_type='RESERVED'`,
          [chainId, validatorPublicKey, followupOperation.operationId],
        );
      } finally {
        await pools[2].query("ALTER TABLE witness_local_signing_audit ENABLE TRIGGER USER");
      }
      await assert.rejects(
        () => stores[2].commitIntent({ ...followupOperation, resultCode: "INTENT_OK" }),
        (error) => error?.code === "WITNESS_LOCAL_AUDIT_CHAIN_INVALID",
        "an intent receipt must not be issued over corrupted history",
      );

      // A corrupted history must prevent appending another reservation too.
      await pools[3].query("ALTER TABLE witness_local_signing_audit DISABLE TRIGGER USER");
      try {
        await pools[3].query(
          `UPDATE witness_local_signing_audit SET result_code='TAMPERED'
            WHERE chain_id=$1 AND validator_public_key=$2 AND operation_id=$3
              AND event_type='RESERVED'`,
          [chainId, validatorPublicKey, operationId],
        );
      } finally {
        await pools[3].query("ALTER TABLE witness_local_signing_audit ENABLE TRIGGER USER");
      }
      const reserveAfterTamper = {
        ...followupOperation,
        operationId: randomBytes(32).toString("hex"),
        consensusHeight: 46,
      };
      reserveAfterTamper.requestDigest = computeWitnessOperationRequestDigest(reserveAfterTamper);
      await assert.rejects(
        () => stores[3].reserve(reserveAfterTamper),
        (error) => error?.code === "WITNESS_LOCAL_AUDIT_CHAIN_INVALID",
        "a new reservation must not extend a corrupted audit chain",
      );

      // Simulate an administrator-level historical audit edit. Status and
      // idempotent intent/result retries must not trust the still-present operation row.
      await pools[0].query("ALTER TABLE witness_local_signing_audit DISABLE TRIGGER USER");
      try {
        await pools[0].query(
          `UPDATE witness_local_signing_audit SET result_code='TAMPERED'
            WHERE chain_id=$1 AND validator_public_key=$2 AND operation_id=$3
              AND event_type='RESERVED'`,
          [chainId, validatorPublicKey, operationId],
        );
      } finally {
        await pools[0].query("ALTER TABLE witness_local_signing_audit ENABLE TRIGGER USER");
      }
      await assert.rejects(
        () => stores[0].status(operation),
        (error) => error?.code === "WITNESS_LOCAL_AUDIT_CHAIN_INVALID",
      );
      const missingOperation = {
        ...operation,
        operationId: randomBytes(32).toString("hex"),
      };
      missingOperation.requestDigest = computeWitnessOperationRequestDigest(missingOperation);
      await assert.rejects(
        () => stores[0].status(missingOperation),
        (error) => error?.code === "WITNESS_LOCAL_AUDIT_CHAIN_INVALID",
        "a missing operation must not bypass a corrupted authority audit chain",
      );
      await assert.rejects(
        () => stores[0].commitIntent({ ...operation, resultCode: "INTENT_OK" }),
        (error) => error?.code === "WITNESS_LOCAL_AUDIT_CHAIN_INVALID",
      );
      await assert.rejects(
        () => stores[0].commitResult(resultInput),
        (error) => error?.code === "WITNESS_LOCAL_AUDIT_CHAIN_INVALID",
        "a stored result receipt must not be replayed after its audit history is altered",
      );
    } finally {
      await Promise.all(pools.map((pool) => pool.end()));
    }
  },
);
