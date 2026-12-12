// PostgreSQL-backed monotonic statement sequence allocator for one Witness authority.
// Each authority must use its own database and a runtime role with EXECUTE-only access.
const ID = /^[A-Za-z0-9._:-]{1,128}$/;

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

export function createPostgresWitnessAuthoritySequenceAllocator({ pool, authorityId }) {
  if (!pool || typeof pool.connect !== "function" || !ID.test(authorityId ?? "")) {
    throw new TypeError("PostgreSQL pool and valid authority ID are required");
  }

  return async function allocateStatementSequence() {
    const client = await pool.connect();
    let releaseWithError = false;
    try {
      // Check the exact connection used for allocation. Never fall back to a replica.
      const role = await client.query("SELECT pg_is_in_recovery() AS in_recovery");
      if (role.rows?.[0]?.in_recovery !== false) {
        fail("WITNESS_SEQUENCE_PRIMARY_UNAVAILABLE");
      }

      // The database function performs one atomic row-locked increment. If the
      // response is lost after commit, the sequence is consumed; callers must
      // retry with a fresh challenge and accept a gap, never reuse the old value.
      const result = await client.query(
        "SELECT witness_allocate_authority_statement_sequence($1)::text AS sequence",
        [authorityId],
      );
      const sequence = Number(result.rows?.[0]?.sequence);
      if (!Number.isSafeInteger(sequence) || sequence < 1) {
        fail("WITNESS_SEQUENCE_RESULT_INVALID");
      }
      return sequence;
    } catch (error) {
      // Any query error can leave the connection/transaction outcome uncertain.
      // Destroy this pooled connection rather than returning it for reuse.
      releaseWithError = true;
      throw error;
    } finally {
      client.release(releaseWithError);
    }
  };
}
