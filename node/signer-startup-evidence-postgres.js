// PostgreSQL store for the startup-evidence gate (node/signer-startup-evidence-gate.js).
// Implements the gate's contract on the table created by migrations/postgresql/007_witness_startup_evidence.sql.
//
// The pool is injected and must be pg-compatible (pool.connect() returning a client with query/release).
// This module does not import a driver. appendIfPrior runs in one transaction and takes a
// transaction-scoped advisory lock keyed by the scope, so two openers for the same scope are
// serialized in the database itself, not only in this process.
import { startupEvidenceDigest } from "./signer-startup-evidence-gate.js";

const HEX64 = /^[0-9a-f]{64}$/;

function coded(code, cause) {
  const error = new Error(code);
  error.code = code;
  if (cause) error.cause = cause;
  return error;
}

function scopeOf(record) {
  return record.chainId + "|" + record.validator + "|" + record.signerInstanceId;
}

export function createPostgresEvidenceStore(pool) {
  if (!pool || typeof pool.query !== "function" || typeof pool.connect !== "function") {
    throw coded("EVIDENCE_STORE_POOL_INVALID");
  }

  return {
    async latest(scope) {
      const result = await pool.query(
        "SELECT record FROM witness_startup_evidence WHERE scope_key = $1 ORDER BY signer_generation DESC LIMIT 1",
        [scope],
      );
      return result.rows.length === 0 ? null : result.rows[0].record;
    },

    async appendIfPrior(expectedPriorDigest, record) {
      if (expectedPriorDigest !== null && !HEX64.test(expectedPriorDigest)) {
        throw coded("EVIDENCE_STORE_INPUT_INVALID");
      }
      const scope = scopeOf(record);
      const evidenceDigest = startupEvidenceDigest(record);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [scope]);
        const current = await client.query(
          "SELECT record FROM witness_startup_evidence WHERE scope_key = $1 ORDER BY signer_generation DESC LIMIT 1",
          [scope],
        );
        const priorDigest = current.rows.length === 0 ? null : startupEvidenceDigest(current.rows[0].record);
        if (priorDigest !== expectedPriorDigest) {
          throw coded("PRIOR_MISMATCH");
        }
        await client.query(
          `INSERT INTO witness_startup_evidence
             (scope_key, chain_id, validator_hex, signer_instance_id, signer_generation, signer_record_count,
              witness_height, reconciliation_digest, signer_digest, evidence_digest, record)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [
            scope,
            record.chainId,
            record.validator,
            record.signerInstanceId,
            record.signerGeneration,
            record.signerRecordCount,
            record.witnessHeight,
            record.reconciliationDigest,
            record.signerDigest,
            evidenceDigest,
            JSON.stringify(record),
          ],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        if (error && error.code === "PRIOR_MISMATCH") throw error;
        throw coded("EVIDENCE_STORE_WRITE_FAILED", error);
      } finally {
        client.release();
      }
    },
  };
}
