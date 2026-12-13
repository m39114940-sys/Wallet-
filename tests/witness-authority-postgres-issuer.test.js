import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { createPostgresWitnessAuthorityStateIssuer } from "../node/witness-authority-postgres-issuer.js";

const pair = generateKeyPairSync("ed25519");
const request = {
  challenge: "a".repeat(64), chainId: "snn-testnet", validatorPublicKey: "b".repeat(64),
  signerInstanceId: "signer-01", consensusHeight: 12, consensusRound: 2,
  consensusOperationType: "precommit", operationId: "c".repeat(64), requestDigest: "d".repeat(64),
};
const state = {
  chainId: request.chainId, validatorPublicKey: request.validatorPublicKey,
  signerInstanceId: request.signerInstanceId, operationId: request.operationId,
  requestDigest: request.requestDigest, consensusHeight: request.consensusHeight,
  consensusRound: request.consensusRound, consensusOperationType: request.consensusOperationType,
  generation: 21, journalDigest: "e".repeat(64), fenceEpoch: 7,
  signerStatus: "ACTIVE", operationPhase: "INTENT_COMMITTED", resultDigest: null,
  auditCheckpoint: "audit-seq-21", resultCode: "STATE_OK",
};

function makePool({ inRecovery = false, failCommit = false } = {}) {
  const calls = [];
  let released;
  const client = {
    async query(sql, values) {
      calls.push({ sql, values });
      if (sql.includes("pg_is_in_recovery")) return { rows: [{ in_recovery: inRecovery }] };
      if (sql.includes("FROM witness_local_authority_identity")) {
        return { rows: [{ authority_id: "authority-1", authority_key_id: "key-1", authority_set_version: "4" }] };
      }
      if (sql.startsWith("SELECT witness_allocate_authority_statement_sequence")) {
        return { rows: [{ sequence: "42" }] };
      }
      if (sql === "COMMIT" && failCommit) throw new Error("simulated lost COMMIT acknowledgement");
      return { rows: [] };
    },
    release(error) { released = error ?? false; },
  };
  return {
    calls,
    get released() { return released; },
    async connect() { return client; },
  };
}

test("state read and sequence allocation share one primary transaction", async () => {
  const pool = makePool();
  const issuer = createPostgresWitnessAuthorityStateIssuer({
    pool, authorityId: "authority-1", keyId: "key-1", authoritySetVersion: 4,
    privateKey: pair.privateKey,
    readAuthoritativeState: async (client, input) => {
      assert.equal(input.operationId, request.operationId);
      assert.ok(pool.calls.some((call) => call.sql.startsWith("BEGIN")));
      return state;
    },
  });
  const statement = await issuer.issue(request);
  const sql = pool.calls.map((call) => call.sql);
  assert.ok(sql.findIndex((entry) => entry.startsWith("BEGIN")) >= 0);
  assert.ok(sql.findIndex((entry) => entry.startsWith("BEGIN")) <
    sql.findIndex((entry) => entry.startsWith("SELECT witness_allocate_authority_statement_sequence")));
  assert.equal(sql.at(-1), "COMMIT");
  assert.equal(statement.payload.statementSequence, 42);
  assert.equal(pool.released, false);
});

test("replica connection cannot issue an authority state statement", async () => {
  const pool = makePool({ inRecovery: true });
  const issuer = createPostgresWitnessAuthorityStateIssuer({
    pool, authorityId: "authority-1", keyId: "key-1", authoritySetVersion: 4,
    privateKey: pair.privateKey, readAuthoritativeState: async () => state,
  });
  await assert.rejects(issuer.issue(request),
    (error) => error.code === "WITNESS_SEQUENCE_PRIMARY_UNAVAILABLE");
  assert.equal(pool.calls.length, 1);
  assert.equal(pool.released, true);
});

test("ambiguous snapshot commit destroys the connection and returns no statement", async () => {
  const pool = makePool({ failCommit: true });
  const issuer = createPostgresWitnessAuthorityStateIssuer({
    pool, authorityId: "authority-1", keyId: "key-1", authoritySetVersion: 4,
    privateKey: pair.privateKey, readAuthoritativeState: async () => state,
  });
  await assert.rejects(issuer.issue(request),
    (error) => error.code === "WITNESS_AUTHORITY_SNAPSHOT_COMMIT_UNKNOWN");
  assert.equal(pool.released, true);
});

test("database identity mismatch fails closed before state read or sequence allocation", async () => {
  const pool = makePool();
  let stateRead = false;
  const issuer = createPostgresWitnessAuthorityStateIssuer({
    pool, authorityId: "attacker-selected-authority", keyId: "key-1", authoritySetVersion: 4,
    privateKey: pair.privateKey,
    readAuthoritativeState: async () => { stateRead = true; return state; },
  });
  await assert.rejects(issuer.issue(request),
    (error) => error.code === "WITNESS_AUTHORITY_DATABASE_IDENTITY_MISMATCH");
  assert.equal(stateRead, false);
  assert.equal(pool.calls.some((call) => call.sql.startsWith("SELECT witness_allocate_authority_statement_sequence")), false);
  assert.equal(pool.calls.at(-1).sql, "ROLLBACK");
  assert.equal(pool.released, false);
});

test("database key ID and authority-set version are part of the identity binding", async () => {
  for (const config of [
    { authorityId: "authority-1", keyId: "wrong-key", authoritySetVersion: 4 },
    { authorityId: "authority-1", keyId: "key-1", authoritySetVersion: 5 },
  ]) {
    const pool = makePool();
    const issuer = createPostgresWitnessAuthorityStateIssuer({
      pool, ...config, privateKey: pair.privateKey,
      readAuthoritativeState: async () => state,
    });
    await assert.rejects(issuer.issue(request),
      (error) => error.code === "WITNESS_AUTHORITY_DATABASE_IDENTITY_MISMATCH");
    assert.equal(pool.calls.some((call) => call.sql.startsWith("SELECT witness_allocate_authority_statement_sequence")), false);
  }
});
