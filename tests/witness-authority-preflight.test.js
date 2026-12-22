import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { canonicalizeWitnessReceiptPayload } from "../node/witness-authority-receipts.js";
import { createWitnessAuthorityPreflight } from "../node/witness-authority-preflight.js";
import { witnessAuthorityStateCheckpointHash } from "../node/witness-authority-highwater-store.js";
import {
  createHighWaterFixture,
  createMemoryHighWaterAnchor,
} from "./witness-highwater-fixture.js";

const pairs = Array.from({ length: 4 }, () => generateKeyPairSync("ed25519"));
const authoritySet = {
  version: 9,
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

function sequencesOf(state) {
  return Object.fromEntries(authorityIds.map((id) => [id, state.records[id].statementSequence]));
}

test("preflight persists bound records and a new coordinator reloads them", async () => {
  const anchor = createMemoryHighWaterAnchor();
  const firstFixture = await createHighWaterFixture(authoritySet, anchor);
  const first = createWitnessAuthorityPreflight({
    authoritySet,
    clients: clientsFor((index, request) => statement(index, request, 2), [3]),
    highWaterStore: firstFixture.store,
  });
  const firstResult = await first.preflight(operation);
  assert.equal(firstResult.quorum.matchingStatements, 3);
  assert.equal(firstResult.quorum.generation, 4);
  assert.equal(firstResult.challenge.length, 64);
  const afterFirst = await firstFixture.store.load();
  assert.deepEqual(sequencesOf(afterFirst), {
    "authority-1": 2, "authority-2": 2, "authority-3": 2, "authority-4": 0,
  });
  for (const verified of firstResult.quorum.statements) {
    const record = afterFirst.records[verified.authorityId];
    assert.equal(record.authorityKeyId, verified.payload.authorityKeyId);
    assert.equal(record.authoritySetVersion, authoritySet.version);
    assert.equal(record.checkpointHash, witnessAuthorityStateCheckpointHash(verified.payload));
  }

  const reloadedFixture = await createHighWaterFixture(authoritySet, anchor);
  const reloaded = createWitnessAuthorityPreflight({
    authoritySet,
    clients: clientsFor((index, request) => statement(index, request, 4), [3]),
    highWaterStore: reloadedFixture.store,
  });
  await reloaded.preflight(operation);
  const afterReload = await reloadedFixture.store.load();
  assert.deepEqual(sequencesOf(afterReload), {
    "authority-1": 4, "authority-2": 4, "authority-3": 4, "authority-4": 0,
  });
});

test("preflight rejects a rollback statement and leaves persisted records unchanged", async () => {
  const { anchor, store } = await createHighWaterFixture(authoritySet);
  const clients = clientsFor((index, request) => statement(index, request, 3), [3]);
  const coordinator = createWitnessAuthorityPreflight({ authoritySet, clients, highWaterStore: store });
  await coordinator.preflight(operation);
  const before = anchor.snapshot();
  const callsBefore = anchor.casCalls();

  const rollbackClients = clientsFor((index, request) => statement(index, request, 2), [3]);
  const rollback = createWitnessAuthorityPreflight({
    authoritySet, clients: rollbackClients, highWaterStore: store,
  });
  await assert.rejects(rollback.preflight(operation),
    (error) => error.code === "WITNESS_AUTHORITY_STATE_REPLAY");
  assert.deepEqual(anchor.snapshot(), before);
  assert.equal(anchor.casCalls(), callsBefore, "a rejected rollback never calls the anchor");
  await assert.rejects(store.commit({
    expected: before,
    updates: [{
      authorityId: "authority-1",
      authorityKeyId: authoritySet.authorities[0].keyId,
      authoritySetVersion: authoritySet.version,
      statementSequence: 2,
      checkpointHash: before.records["authority-1"].checkpointHash,
    }],
  }), (error) => error.code === "WITNESS_AUTHORITY_HIGHWATER_ROLLBACK");
  assert.deepEqual(anchor.snapshot(), before);
});

test("preflight rejects a same-sequence conflicting statement and keeps the original checkpoint hash", async () => {
  const { anchor, store } = await createHighWaterFixture(authoritySet);
  const coordinator = createWitnessAuthorityPreflight({
    authoritySet,
    clients: clientsFor((index, request) => statement(index, request, 3), [3]),
    highWaterStore: store,
  });
  const firstResult = await coordinator.preflight(operation);
  const firstPayload = firstResult.quorum.statements
    .find((item) => item.authorityId === "authority-1").payload;
  const before = anchor.snapshot();
  const callsBefore = anchor.casCalls();

  const conflicting = createWitnessAuthorityPreflight({
    authoritySet,
    clients: clientsFor((index, request) => statement(index, request, 3, {
      generation: 9,
      journalDigest: "9".repeat(64),
      auditCheckpoint: "conflicting-audit",
    }), [3]),
    highWaterStore: store,
  });
  await assert.rejects(conflicting.preflight(operation),
    (error) => error.code === "WITNESS_AUTHORITY_STATE_REPLAY");
  assert.deepEqual(anchor.snapshot(), before);
  assert.equal(anchor.casCalls(), callsBefore);
  assert.equal(
    before.records["authority-1"].checkpointHash,
    witnessAuthorityStateCheckpointHash(firstPayload),
  );
  await assert.rejects(store.commit({
    expected: before,
    updates: [{
      authorityId: "authority-1",
      authorityKeyId: authoritySet.authorities[0].keyId,
      authoritySetVersion: authoritySet.version,
      statementSequence: 3,
      checkpointHash: witnessAuthorityStateCheckpointHash({
        ...firstPayload,
        generation: 9,
      }),
    }],
  }), (error) => error.code === "WITNESS_AUTHORITY_HIGHWATER_EQUIVOCATION");
  assert.deepEqual(anchor.snapshot(), before);
});

test("preflight rejects missing store state after initialization without contacting authorities", async () => {
  const { anchor, store } = await createHighWaterFixture(authoritySet);
  anchor.restore(null);
  let clientCalls = 0;
  const clients = clientsFor((index, request) => {
    clientCalls += 1;
    return statement(index, request, 1);
  });
  const coordinator = createWitnessAuthorityPreflight({ authoritySet, clients, highWaterStore: store });
  await assert.rejects(coordinator.preflight(operation),
    (error) => error.code === "WITNESS_AUTHORITY_HIGHWATER_NOT_INITIALIZED");
  assert.equal(clientCalls, 0, "missing checkpoint state fails before any authority request");
  await assert.rejects(store.load(),
    (error) => error.code === "WITNESS_AUTHORITY_HIGHWATER_NOT_INITIALIZED");
});

test("preflight halts on any valid conflicting fourth authority and does not persist checkpoints", async () => {
  const { anchor, store } = await createHighWaterFixture(authoritySet);
  const callsBefore = anchor.casCalls();
  const coordinator = createWitnessAuthorityPreflight({
    authoritySet,
    clients: clientsFor((index, request) => statement(index, request, 1,
      index === 3 ? { generation: 5, journalDigest: "9".repeat(64) } : {})),
    highWaterStore: store,
  });
  await assert.rejects(coordinator.preflight(operation),
    (error) => error.code === "WITNESS_AUTHORITY_STATE_CONFLICT");
  assert.equal(anchor.casCalls(), callsBefore);
  assert.deepEqual(sequencesOf(anchor.snapshot()), {
    "authority-1": 0, "authority-2": 0, "authority-3": 0, "authority-4": 0,
  });
});

test("preflight never treats a TLS pin mismatch as an ordinary unavailable authority", async () => {
  const { store } = await createHighWaterFixture(authoritySet);
  const clients = clientsFor((index, request) => statement(index, request, 1));
  clients["authority-4"].state = async () => {
    const error = new Error("authority TLS pin mismatch");
    error.code = "WITNESS_AUTHORITY_TLS_PIN_MISMATCH";
    throw error;
  };
  const coordinator = createWitnessAuthorityPreflight({ authoritySet, clients, highWaterStore: store });
  await assert.rejects(coordinator.preflight(operation),
    (error) => error.code === "WITNESS_AUTHORITY_PREFLIGHT_RESPONSE_INVALID");
});

test("preflight rejects invalid signed statements instead of counting them as unavailable", async () => {
  const { store } = await createHighWaterFixture(authoritySet);
  const coordinator = createWitnessAuthorityPreflight({
    authoritySet,
    clients: clientsFor((index, request) => {
      const item = statement(index, request, 1);
      if (index === 2) item.signature = "0".repeat(128);
      return item;
    }),
    highWaterStore: store,
  });
  await assert.rejects(coordinator.preflight(operation),
    (error) => error.code === "WITNESS_AUTHORITY_STATE_SIGNATURE_INVALID");
});

test("preflight requires all four bound records and at least three authorities", async () => {
  const { anchor, store, initialState } = await createHighWaterFixture(authoritySet);
  const missingRecord = {
    protocol: initialState.protocol,
    authoritySetVersion: authoritySet.version,
    records: { "authority-1": initialState.records["authority-1"] },
  };
  const missingStore = createWitnessAuthorityPreflight({
    authoritySet,
    clients: clientsFor((index, request) => statement(index, request, 1)),
    highWaterStore: { async load() { return missingRecord; }, async commit() { return initialState; } },
  });
  await assert.rejects(missingStore.preflight(operation),
    (error) => error.code === "WITNESS_AUTHORITY_SEQUENCE_STORE_INCOMPLETE");

  const callsBefore = anchor.casCalls();
  const unavailable = createWitnessAuthorityPreflight({
    authoritySet,
    clients: clientsFor((index, request) => statement(index, request, 1), [0, 1]),
    highWaterStore: store,
  });
  await assert.rejects(unavailable.preflight(operation),
    (error) => error.code === "WITNESS_AUTHORITY_STATE_QUORUM_NOT_REACHED");
  assert.equal(anchor.casCalls(), callsBefore);
});

test("preflight fails closed when the store cannot be loaded or committed", async () => {
  const { anchor, store } = await createHighWaterFixture(authoritySet);
  anchor.setFailureMode("false");
  const casConflict = createWitnessAuthorityPreflight({
    authoritySet,
    clients: clientsFor((index, request) => statement(index, request, 1)),
    highWaterStore: store,
  });
  await assert.rejects(casConflict.preflight(operation),
    (error) => error.code === "WITNESS_AUTHORITY_HIGHWATER_CAS_CONFLICT");

  const brokenCommit = createWitnessAuthorityPreflight({
    authoritySet,
    clients: clientsFor((index, request) => statement(index, request, 1)),
    highWaterStore: {
      load: () => store.load(),
      async commit() { throw new Error("checkpoint disk gone"); },
    },
  });
  await assert.rejects(brokenCommit.preflight(operation),
    (error) => error.code === "WITNESS_AUTHORITY_SEQUENCE_CHECKPOINT_FAILED");

  const brokenLoad = createWitnessAuthorityPreflight({
    authoritySet,
    clients: clientsFor((index, request) => statement(index, request, 1)),
    highWaterStore: {
      async load() { throw new Error("checkpoint disk gone"); },
      commit: (input) => store.commit(input),
    },
  });
  await assert.rejects(brokenLoad.preflight(operation),
    (error) => error.code === "WITNESS_AUTHORITY_SEQUENCE_STORE_UNAVAILABLE");

  const wrongCommit = createWitnessAuthorityPreflight({
    authoritySet,
    clients: clientsFor((index, request) => statement(index, request, 1)),
    highWaterStore: {
      load: () => store.load(),
      async commit({ expected }) { return expected; },
    },
  });
  await assert.rejects(wrongCommit.preflight(operation),
    (error) => error.code === "WITNESS_AUTHORITY_SEQUENCE_CHECKPOINT_FAILED");
});

test("preflight snapshots operation identity before asynchronous storage and network calls", async () => {
  const original = { ...operation };
  const { store } = await createHighWaterFixture(authoritySet);
  let seen;
  const coordinator = createWitnessAuthorityPreflight({
    authoritySet,
    clients: clientsFor((index, request) => {
      seen ??= request;
      return statement(index, request, 1);
    }),
    highWaterStore: {
      async load() {
        original.chainId = "mutated-chain";
        return store.load();
      },
      commit: (input) => store.commit(input),
    },
  });
  const result = await coordinator.preflight(original);
  assert.equal(seen.chainId, operation.chainId);
  assert.equal(result.quorum.generation, 4);
});

test("concurrent preflights cannot both proceed from the same stale signer checkpoint", async () => {
  const { anchor, store } = await createHighWaterFixture(authoritySet);
  const sequence = [0, 0, 0, 0];
  const coordinator = createWitnessAuthorityPreflight({
    authoritySet,
    clients: clientsFor((index, request) => statement(index, request, ++sequence[index])),
    highWaterStore: store,
  });
  const results = await Promise.allSettled([
    coordinator.preflight(operation),
    coordinator.preflight(operation),
  ]);
  assert.equal(results.filter((entry) => entry.status === "fulfilled").length, 1);
  const rejected = results.find((entry) => entry.status === "rejected");
  assert.equal(rejected.reason.code, "WITNESS_AUTHORITY_HIGHWATER_CAS_CONFLICT");
  assert.ok(anchor.casCalls() >= 2, "one initializing CAS and at least one rejected CAS");
});

test("preflight rejects accessor-backed operation fields without executing getters", async () => {
  let executed = 0;
  const hostile = { ...operation };
  Object.defineProperty(hostile, "chainId", {
    enumerable: true,
    get() { executed += 1; throw new Error("operation getter executed"); },
  });
  const { store } = await createHighWaterFixture(authoritySet);
  const coordinator = createWitnessAuthorityPreflight({
    authoritySet,
    clients: clientsFor((index, request) => statement(index, request, 1)),
    highWaterStore: store,
  });
  await assert.rejects(coordinator.preflight(hostile),
    (error) => error.code === "WITNESS_AUTHORITY_PREFLIGHT_REQUEST_INVALID");
  assert.equal(executed, 0);
  assert.deepEqual(sequencesOf(await store.load()), {
    "authority-1": 0, "authority-2": 0, "authority-3": 0, "authority-4": 0,
  });
});

test("preflight rejects accessor-backed authority state responses without executing getters", async () => {
  let executed = 0;
  const { store } = await createHighWaterFixture(authoritySet);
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
    highWaterStore: store,
  });
  await assert.rejects(coordinator.preflight(operation),
    (error) => error.code === "WITNESS_AUTHORITY_PREFLIGHT_RESPONSE_INVALID");
  assert.equal(executed, 0);
  assert.deepEqual(sequencesOf(await store.load()), {
    "authority-1": 0, "authority-2": 0, "authority-3": 0, "authority-4": 0,
  });
});

test("preflight rejects accessor-backed authority client methods without executing getters", async () => {
  let executed = 0;
  const { store } = await createHighWaterFixture(authoritySet);
  const clients = clientsFor((index, request) => statement(index, request, 1));
  Object.defineProperty(clients["authority-1"], "state", {
    enumerable: true,
    get() { executed += 1; throw new Error("client getter executed"); },
  });
  assert.throws(() => createWitnessAuthorityPreflight({
    authoritySet, clients, highWaterStore: store,
  }), (error) => error.code === "WITNESS_PROVIDER_METHOD_INVALID");
  assert.equal(executed, 0);
});

test("preflight rejects accessor-backed high-water checkpoint data without executing getters", async () => {
  let executed = 0;
  const { initialState } = await createHighWaterFixture(authoritySet);
  const hostileRecords = {};
  for (const id of authorityIds) hostileRecords[id] = initialState.records[id];
  Object.defineProperty(hostileRecords, "authority-1", {
    enumerable: true,
    get() { executed += 1; throw new Error("checkpoint getter executed"); },
  });
  const hostileState = {
    protocol: initialState.protocol,
    authoritySetVersion: authoritySet.version,
    records: hostileRecords,
  };
  const coordinator = createWitnessAuthorityPreflight({
    authoritySet,
    clients: clientsFor((index, request) => statement(index, request, 1)),
    highWaterStore: {
      async load() { return hostileState; },
      async commit() { return initialState; },
    },
  });
  await assert.rejects(coordinator.preflight(operation),
    (error) => error.code === "WITNESS_AUTHORITY_SEQUENCE_STORE_INVALID");
  assert.equal(executed, 0);
});

test("preflight rejects missing or accessor-backed store methods without executing getters", async () => {
  const { store } = await createHighWaterFixture(authoritySet);
  const clients = clientsFor((index, request) => statement(index, request, 1));
  assert.throws(() => createWitnessAuthorityPreflight({ authoritySet, clients, highWaterStore: {} }),
    TypeError);
  assert.throws(() => createWitnessAuthorityPreflight({ authoritySet, clients, highWaterStore: store.load }),
    TypeError);
  let executed = 0;
  const hostile = { commit: store.commit.bind(store) };
  Object.defineProperty(hostile, "load", {
    enumerable: true,
    get() { executed += 1; throw new Error("store getter executed"); },
  });
  assert.throws(() => createWitnessAuthorityPreflight({
    authoritySet, clients, highWaterStore: hostile,
  }), TypeError);
  assert.equal(executed, 0);
});

test("preflight fails closed on a lost commit acknowledgement and recovers from the committed records", async () => {
  const inner = createMemoryHighWaterAnchor();
  let loseNextResponse = false;
  const anchor = {
    read: () => inner.read(),
    async compareAndSet(input) {
      const committed = await inner.compareAndSet(input);
      if (loseNextResponse) {
        loseNextResponse = false;
        throw new Error("lost response after durable commit");
      }
      return committed;
    },
    snapshot: inner.snapshot,
    restore: inner.restore,
    casCalls: inner.casCalls,
  };
  const { store } = await createHighWaterFixture(authoritySet, anchor);
  const first = createWitnessAuthorityPreflight({
    authoritySet,
    clients: clientsFor((index, request) => statement(index, request, 1), [3]),
    highWaterStore: store,
  });
  loseNextResponse = true;
  await assert.rejects(first.preflight(operation),
    (error) => error.code === "WITNESS_AUTHORITY_HIGHWATER_CAS_FAILED");
  assert.deepEqual(sequencesOf(anchor.snapshot()), {
    "authority-1": 1, "authority-2": 1, "authority-3": 1, "authority-4": 0,
  });

  const replay = createWitnessAuthorityPreflight({
    authoritySet,
    clients: clientsFor((index, request) => statement(index, request, 1), [3]),
    highWaterStore: store,
  });
  await assert.rejects(replay.preflight(operation),
    (error) => error.code === "WITNESS_AUTHORITY_STATE_REPLAY");

  const recovered = createWitnessAuthorityPreflight({
    authoritySet,
    clients: clientsFor((index, request) => statement(index, request, 2), [3]),
    highWaterStore: store,
  });
  await recovered.preflight(operation);
  assert.deepEqual(sequencesOf(await store.load()), {
    "authority-1": 2, "authority-2": 2, "authority-3": 2, "authority-4": 0,
  });
});

test("preflight fails closed before commit and a retry succeeds with the same statement sequences", async () => {
  const { anchor, store } = await createHighWaterFixture(authoritySet);
  const initialSnapshot = anchor.snapshot();
  anchor.setFailureMode("false");
  const failed = createWitnessAuthorityPreflight({
    authoritySet,
    clients: clientsFor((index, request) => statement(index, request, 1), [3]),
    highWaterStore: store,
  });
  await assert.rejects(failed.preflight(operation),
    (error) => error.code === "WITNESS_AUTHORITY_HIGHWATER_CAS_CONFLICT");
  assert.deepEqual(anchor.snapshot(), initialSnapshot, "failed commit leaves no partial high-water update");
  anchor.setFailureMode(null);
  const retry = createWitnessAuthorityPreflight({
    authoritySet,
    clients: clientsFor((index, request) => statement(index, request, 1), [3]),
    highWaterStore: store,
  });
  await retry.preflight(operation);
  assert.deepEqual(sequencesOf(await store.load()), {
    "authority-1": 1, "authority-2": 1, "authority-3": 1, "authority-4": 0,
  });
});

test("preflight rejects hidden and symbol-keyed client-map entries", async () => {
  const { store } = await createHighWaterFixture(authoritySet);
  const base = clientsFor((index, request) => statement(index, request, 1));
  const hidden = { ...base };
  Object.defineProperty(hidden, "ignored", { value: true, enumerable: false });
  assert.throws(() => createWitnessAuthorityPreflight({
    authoritySet, clients: hidden, highWaterStore: store,
  }), TypeError);

  const symbol = { ...base };
  symbol[Symbol("authority")] = base["authority-1"];
  assert.throws(() => createWitnessAuthorityPreflight({
    authoritySet, clients: symbol, highWaterStore: store,
  }), TypeError);
});
