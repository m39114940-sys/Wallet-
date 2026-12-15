import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { canonicalizeWitnessReceiptPayload } from "../node/witness-authority-receipts.js";
import { createWitnessAuthorityPreflight } from "../node/witness-authority-preflight.js";

const pairs = Array.from({ length: 4 }, () => generateKeyPairSync("ed25519"));
const authoritySet = {
  version: 9,
  communityAuthorityId: "authority-1",
  authorities: pairs.map((pair, index) => ({
    authorityId: `authority-${index + 1}`,
    keyId: `key-${index + 1}`,
    publicKey: pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex"),
    revoked: false,
  })),
};
const authorityIds = authoritySet.authorities.map((entry) => entry.authorityId);
const operation = {
  chainId: "snn-preflight-test",
  validatorPublicKey: "b".repeat(64),
  signerInstanceId: "signer-preflight-01",
  consensusHeight: 12,
  consensusRound: 1,
  consensusOperationType: "prevote",
  operationId: "c".repeat(64),
  requestDigest: "d".repeat(64),
};

function statement(index, request, sequence, changes = {}) {
  const payload = {
    protocol: "SNN-WITNESS-AUTHORITY-STATE-v1",
    authoritySetVersion: authoritySet.version,
    authorityId: authoritySet.authorities[index].authorityId,
    authorityKeyId: authoritySet.authorities[index].keyId,
    challenge: request.challenge,
    ...operation,
    generation: 4,
    journalDigest: "e".repeat(64),
    fenceEpoch: 2,
    signerStatus: "ACTIVE",
    operationPhase: "ABSENT",
    resultDigest: null,
    statementSequence: sequence,
    auditCheckpoint: `audit-${index}-${sequence}`,
    resultCode: "STATE_OK",
    ...changes,
  };
  const signature = sign(null, Buffer.concat([
    Buffer.from("SNN-WITNESS-AUTHORITY-STATE-v1\n"),
    canonicalizeWitnessReceiptPayload(payload),
  ]), pairs[index].privateKey).toString("hex");
  return { payload, signature };
}

function storage(initial = Object.fromEntries(authorityIds.map((id) => [id, 0]))) {
  let current = { ...initial };
  return {
    read: async () => ({ ...current }),
    write: async ({ expected, next }) => {
      assert.deepEqual(expected, current);
      current = { ...next };
      return true;
    },
  };
}

function clientsFor(make, unavailable = []) {
  return Object.fromEntries(authorityIds.map((id, index) => [id, {
    async state(request) {
      if (unavailable.includes(index)) {
        const error = new Error("authority unavailable");
        error.code = "ECONNREFUSED";
        throw error;
      }
      return make(index, request);
    },
  }]));
}

test("preflight accepts three signed matching authorities and persists their sequence high-water marks", async () => {
  const store = storage();
  const coordinator = createWitnessAuthorityPreflight({
    authoritySet,
    clients: clientsFor((index, request) => statement(index, request, 3), [3]),
    loadHighestAcceptedSequences: store.read,
    persistHighestAcceptedSequences: store.write,
  });
  const result = await coordinator.preflight(operation);
  assert.equal(result.quorum.matchingStatements, 3);
  assert.equal(result.quorum.generation, 4);
  assert.equal(result.challenge.length, 64);
  assert.deepEqual(await store.read(), {
    "authority-1": 3, "authority-2": 3, "authority-3": 3, "authority-4": 0,
  });
});

test("preflight halts on any valid conflicting fourth authority and does not persist checkpoints", async () => {
  const store = storage();
  let writes = 0;
  const coordinator = createWitnessAuthorityPreflight({
    authoritySet,
    clients: clientsFor((index, request) => statement(index, request, 1,
      index === 3 ? { generation: 5, journalDigest: "9".repeat(64) } : {})),
    loadHighestAcceptedSequences: store.read,
    persistHighestAcceptedSequences: async (value) => { writes += 1; return store.write(value); },
  });
  await assert.rejects(coordinator.preflight(operation),
    (error) => error.code === "WITNESS_AUTHORITY_STATE_CONFLICT");
  assert.equal(writes, 0);
});

test("preflight never treats a TLS pin mismatch as an ordinary unavailable authority", async () => {
  const clients = clientsFor((index, request) => statement(index, request, 1));
  clients["authority-4"].state = async () => {
    const error = new Error("authority TLS pin mismatch");
    error.code = "WITNESS_AUTHORITY_TLS_PIN_MISMATCH";
    throw error;
  };
  const coordinator = createWitnessAuthorityPreflight({
    authoritySet,
    clients,
    loadHighestAcceptedSequences: async () => Object.fromEntries(authorityIds.map((id) => [id, 0])),
    persistHighestAcceptedSequences: async () => true,
  });
  await assert.rejects(coordinator.preflight(operation),
    (error) => error.code === "WITNESS_AUTHORITY_PREFLIGHT_RESPONSE_INVALID");
});

test("preflight rejects invalid signed statements instead of counting them as unavailable", async () => {
  const coordinator = createWitnessAuthorityPreflight({
    authoritySet,
    clients: clientsFor((index, request) => {
      const item = statement(index, request, 1);
      if (index === 2) item.signature = "0".repeat(128);
      return item;
    }),
    loadHighestAcceptedSequences: async () => Object.fromEntries(authorityIds.map((id) => [id, 0])),
    persistHighestAcceptedSequences: async () => true,
  });
  await assert.rejects(coordinator.preflight(operation),
    (error) => error.code === "WITNESS_AUTHORITY_STATE_SIGNATURE_INVALID");
});

test("preflight requires all four durable high-water entries and at least three authorities", async () => {
  let calls = 0;
  const missingStore = createWitnessAuthorityPreflight({
    authoritySet, clients: clientsFor((index, request) => statement(index, request, 1)),
    loadHighestAcceptedSequences: async () => ({ "authority-1": 0 }),
    persistHighestAcceptedSequences: async () => true,
  });
  await assert.rejects(missingStore.preflight(operation),
    (error) => error.code === "WITNESS_AUTHORITY_SEQUENCE_STORE_INCOMPLETE");

  const unavailable = createWitnessAuthorityPreflight({
    authoritySet, clients: clientsFor((index, request) => statement(index, request, 1), [0, 1]),
    loadHighestAcceptedSequences: async () => Object.fromEntries(authorityIds.map((id) => [id, 0])),
    persistHighestAcceptedSequences: async () => { calls += 1; return true; },
  });
  await assert.rejects(unavailable.preflight(operation),
    (error) => error.code === "WITNESS_AUTHORITY_STATE_QUORUM_NOT_REACHED");
  assert.equal(calls, 0);
});

test("preflight fails closed when signer-side sequence checkpoint persistence fails", async () => {
  const coordinator = createWitnessAuthorityPreflight({
    authoritySet, clients: clientsFor((index, request) => statement(index, request, 1)),
    loadHighestAcceptedSequences: async () => Object.fromEntries(authorityIds.map((id) => [id, 0])),
    persistHighestAcceptedSequences: async () => false,
  });
  await assert.rejects(coordinator.preflight(operation),
    (error) => error.code === "WITNESS_AUTHORITY_SEQUENCE_CHECKPOINT_FAILED");
});

test("preflight snapshots operation identity before asynchronous storage and network calls", async () => {
  const original = { ...operation };
  let seen;
  const coordinator = createWitnessAuthorityPreflight({
    authoritySet,
    clients: clientsFor((index, request) => {
      seen ??= request;
      return statement(index, request, 1);
    }),
    loadHighestAcceptedSequences: async () => {
      original.chainId = "mutated-chain";
      return Object.fromEntries(authorityIds.map((id) => [id, 0]));
    },
    persistHighestAcceptedSequences: async () => true,
  });
  const result = await coordinator.preflight(original);
  assert.equal(seen.chainId, operation.chainId);
  assert.equal(result.quorum.generation, 4);
});


test("concurrent preflights cannot both proceed from the same stale signer checkpoint", async () => {
  let current = Object.fromEntries(authorityIds.map((id) => [id, 0]));
  let reads = 0;
  let releaseReads;
  const bothRead = new Promise((resolve) => { releaseReads = resolve; });
  const sequence = [0, 0, 0, 0];
  const coordinator = createWitnessAuthorityPreflight({
    authoritySet,
    clients: clientsFor((index, request) => statement(index, request, ++sequence[index])),
    loadHighestAcceptedSequences: async () => {
      const snapshot = { ...current };
      reads += 1;
      if (reads === 2) releaseReads();
      await bothRead;
      return snapshot;
    },
    persistHighestAcceptedSequences: async ({ expected, next }) => {
      if (JSON.stringify(expected) !== JSON.stringify(current)) return false;
      current = { ...next };
      return true;
    },
  });
  const results = await Promise.allSettled([
    coordinator.preflight(operation),
    coordinator.preflight(operation),
  ]);
  assert.equal(results.filter((entry) => entry.status === "fulfilled").length, 1);
  const rejected = results.find((entry) => entry.status === "rejected");
  assert.equal(rejected.reason.code, "WITNESS_AUTHORITY_SEQUENCE_CHECKPOINT_FAILED");
});


test("preflight rejects accessor-backed operation fields without executing getters", async () => {
  let executed = 0;
  const hostile = { ...operation };
  Object.defineProperty(hostile, "chainId", {
    enumerable: true,
    get() { executed += 1; throw new Error("operation getter executed"); },
  });
  const store = storage();
  const coordinator = createWitnessAuthorityPreflight({
    authoritySet,
    clients: clientsFor((index, request) => statement(index, request, 1)),
    loadHighestAcceptedSequences: store.read,
    persistHighestAcceptedSequences: store.write,
  });
  await assert.rejects(coordinator.preflight(hostile),
    (error) => error.code === "WITNESS_AUTHORITY_PREFLIGHT_REQUEST_INVALID");
  assert.equal(executed, 0);
  assert.deepEqual(await store.read(), Object.fromEntries(authorityIds.map((id) => [id, 0])));
});

test("preflight rejects accessor-backed authority state responses without executing getters", async () => {
  let executed = 0;
  const store = storage();
  const coordinator = createWitnessAuthorityPreflight({
    authoritySet,
    clients: clientsFor((index, request) => {
      const response = statement(index, request, 1);
      if (index === 0) {
        Object.defineProperty(response.payload, "generation", {
          enumerable: true,
          get() { executed += 1; throw new Error("response getter executed"); },
        });
      }
      return response;
    }),
    loadHighestAcceptedSequences: store.read,
    persistHighestAcceptedSequences: store.write,
  });
  await assert.rejects(coordinator.preflight(operation),
    (error) => error.code === "WITNESS_AUTHORITY_PREFLIGHT_RESPONSE_INVALID");
  assert.equal(executed, 0);
  assert.deepEqual(await store.read(), Object.fromEntries(authorityIds.map((id) => [id, 0])));
});

test("preflight rejects accessor-backed authority client methods without executing getters", () => {
  let executed = 0;
  const clients = clientsFor((index, request) => statement(index, request, 1));
  Object.defineProperty(clients["authority-1"], "state", {
    enumerable: true,
    get() { executed += 1; throw new Error("client getter executed"); },
  });
  assert.throws(() => createWitnessAuthorityPreflight({
    authoritySet,
    clients,
    loadHighestAcceptedSequences: async () => Object.fromEntries(authorityIds.map((id) => [id, 0])),
    persistHighestAcceptedSequences: async () => true,
  }), (error) => error.code === "WITNESS_PROVIDER_METHOD_INVALID");
  assert.equal(executed, 0);
});

test("preflight rejects accessor-backed high-water checkpoint data without executing getters", async () => {
  let executed = 0;
  const hostile = Object.fromEntries(authorityIds.map((id) => [id, 0]));
  Object.defineProperty(hostile, "authority-1", {
    enumerable: true,
    get() { executed += 1; throw new Error("checkpoint getter executed"); },
  });
  const coordinator = createWitnessAuthorityPreflight({
    authoritySet,
    clients: clientsFor((index, request) => statement(index, request, 1)),
    loadHighestAcceptedSequences: async () => hostile,
    persistHighestAcceptedSequences: async () => true,
  });
  await assert.rejects(coordinator.preflight(operation),
    (error) => error.code === "WITNESS_AUTHORITY_SEQUENCE_STORE_INVALID");
  assert.equal(executed, 0);
});


test("preflight rejects hidden and symbol-keyed client-map entries", () => {
  const base = clientsFor((index, request) => statement(index, request, 1));
  const hidden = { ...base };
  Object.defineProperty(hidden, "ignored", { value: true, enumerable: false });
  assert.throws(() => createWitnessAuthorityPreflight({
    authoritySet,
    clients: hidden,
    loadHighestAcceptedSequences: async () => Object.fromEntries(authorityIds.map((id) => [id, 0])),
    persistHighestAcceptedSequences: async () => true,
  }), TypeError);

  const symbol = { ...base };
  symbol[Symbol("authority")] = base["authority-1"];
  assert.throws(() => createWitnessAuthorityPreflight({
    authoritySet,
    clients: symbol,
    loadHighestAcceptedSequences: async () => Object.fromEntries(authorityIds.map((id) => [id, 0])),
    persistHighestAcceptedSequences: async () => true,
  }), TypeError);
});

test("preflight supplies identity-bound signed-statement checkpoints to the persistence backend", async () => {
  let checkpointWrite;
  const coordinator = createWitnessAuthorityPreflight({
    authoritySet,
    clients: clientsFor((index, request) => statement(index, request, 7), [3]),
    loadHighestAcceptedSequences: async () => Object.fromEntries(authorityIds.map((id) => [id, 6])),
    persistHighestAcceptedSequences: async (value) => {
      checkpointWrite = value;
      return true;
    },
  });
  await coordinator.preflight(operation);
  assert.equal(checkpointWrite.authoritySetVersion, authoritySet.version);
  assert.equal(checkpointWrite.communityAuthorityId, authoritySet.communityAuthorityId);
  assert.deepEqual(checkpointWrite.authorityBindings.map((entry) => entry.authorityId).sort(), [...authorityIds].sort());
  assert.equal(checkpointWrite.nextCheckpoints.length, 3);
  for (const checkpoint of checkpointWrite.nextCheckpoints) {
    const authority = authoritySet.authorities.find((entry) => entry.authorityId === checkpoint.authorityId);
    assert.equal(checkpoint.version, 1);
    assert.equal(checkpoint.authoritySetVersion, authoritySet.version);
    assert.equal(checkpoint.communityAuthorityId, authoritySet.communityAuthorityId);
    assert.equal(checkpoint.authorityKeyId, authority.keyId);
    assert.equal(checkpoint.authorityPublicKey, authority.publicKey);
    assert.equal(checkpoint.statementSequence, 7);
    assert.match(checkpoint.statementDigest, /^[0-9a-f]{64}$/);
  }
});
