// Atomic PostgreSQL composition: authoritative state snapshot and freshness sequence
// are read/allocated in one transaction on the same writable primary connection.
import { createWitnessAuthorityStateIssuer } from "./witness-authority-state-issuer.js";

export function createPostgresWitnessAuthorityStateIssuer({
  pool,
  authorityId,
  keyId,
  authoritySetVersion,
  privateKey,
  readAuthoritativeState,
}) {
  if (!pool || typeof pool.connect !== "function" ||
      typeof readAuthoritativeState !== "function") {
    throw new TypeError("PostgreSQL pool and transaction-bound authoritative state reader are required");
  }

  const readAndAllocateStatementSequence = async (request) => {
    const client = await pool.connect();
    let began = false;
    let commitAttempted = false;
    let discard = false;
    try {
      const role = await client.query("SELECT pg_is_in_recovery() AS in_recovery");
      if (role.rows?.[0]?.in_recovery !== false) {
        discard = true;
        const error = new Error("WITNESS_SEQUENCE_PRIMARY_UNAVAILABLE");
        error.code = "WITNESS_SEQUENCE_PRIMARY_UNAVAILABLE";
        throw error;
      }
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      began = true;

      // Bind this process's configured identity and key-set version to the
      // immutable singleton provisioned in THIS authority database. Never let
      // constructor configuration select another authority's sequence namespace.
      const identity = await client.query(
        `SELECT authority_id, authority_key_id, authority_set_version
           FROM witness_local_authority_identity
          WHERE singleton_id = 1
          FOR SHARE`,
      );
      const configuredIdentity = identity.rows?.[0];
      if (!configuredIdentity ||
          configuredIdentity.authority_id !== authorityId ||
          configuredIdentity.authority_key_id !== keyId ||
          Number(configuredIdentity.authority_set_version) !== authoritySetVersion) {
        const error = new Error("WITNESS_AUTHORITY_DATABASE_IDENTITY_MISMATCH");
        error.code = "WITNESS_AUTHORITY_DATABASE_IDENTITY_MISMATCH";
        throw error;
      }

      // The injected reader MUST lock the validator state row first, then read
      // the exact operation and append-only audit checkpoint on this client.
      const state = await readAuthoritativeState(client, request);
      const result = await client.query(
        "SELECT witness_allocate_authority_statement_sequence($1)::text AS sequence",
        [authorityId],
      );
      const statementSequence = Number(result.rows?.[0]?.sequence);
      if (!Number.isSafeInteger(statementSequence) || statementSequence < 1) {
        const error = new Error("WITNESS_SEQUENCE_RESULT_INVALID");
        error.code = "WITNESS_SEQUENCE_RESULT_INVALID";
        throw error;
      }
      commitAttempted = true;
      await client.query("COMMIT");
      began = false;
      return Object.freeze({ state, statementSequence });
    } catch (error) {
      if (commitAttempted) {
        // The commit may have succeeded despite a lost acknowledgement. Destroy
        // the connection and force a fresh challenge/snapshot; never reuse sequence.
        discard = true;
        const unknown = new Error("WITNESS_AUTHORITY_SNAPSHOT_COMMIT_UNKNOWN");
        unknown.code = "WITNESS_AUTHORITY_SNAPSHOT_COMMIT_UNKNOWN";
        throw unknown;
      }
      if (began) {
        try { await client.query("ROLLBACK"); } catch { discard = true; }
      }
      if (error?.code === "40001" || error?.code === "40P01") {
        const retry = new Error("WITNESS_AUTHORITY_SNAPSHOT_RETRY_NEW_CHALLENGE");
        retry.code = "WITNESS_AUTHORITY_SNAPSHOT_RETRY_NEW_CHALLENGE";
        throw retry;
      }
      throw error;
    } finally {
      client.release(discard ? true : undefined);
    }
  };

  return createWitnessAuthorityStateIssuer({
    authorityId,
    keyId,
    authoritySetVersion,
    privateKey,
    readAndAllocateStatementSequence,
  });
}
