import test from "node:test";
import assert from "node:assert/strict";
import {
  createWitnessAuthorityHighWaterStore,
  witnessAuthorityStateCheckpointHash,
} from "../node/witness-authority-highwater-store.js";

const authoritySet = {
  version: 7,
  authorities: Array.from({ length: 4 }, (_, index) => ({
    authorityId: `authority-${index + 1}`,
    keyId: `key-${index + 1}`,
    publicKey: String(index + 1).repeat(64),
    revoked: false,
  })),
};

function payloadFor(index, sequence, changes = {}) {
  return {
    protocol: "SNN-WITNESS-AUTHORITY-STATE-v1",
    authoritySetVersion: authoritySet.version,
    authorityId: authoritySet.authorities[index].authorityId,
    authorityKeyId: authoritySet.authorities[index].keyId,
    challenge: "a".repeat(64),
    chainId: "snn-highwater-test",
    validatorPublicKey: "b".repeat(64),
    signerInstanceId: "signer-highwater-01",
    consensusHeight: 5,
    consensusRound: 0,
    consensusOperationType: "precommit",
    operationId: "c".repeat(64),
    requestDigest: "d".repeat(64),
    generation: 4,
    journalDigest: "e".repeat(64),
    fenceEpoch: 2,
    signerStatus: "ACTIVE",
    operationPhase: "RESERVED",
    resultDigest: null,
    statementSequence: sequence,
    auditCheckpoint: `audit-${index}-${sequence}`,
    resultCode: "STATE_OK",
    ...changes,
  };
}

const hashFor = (index, sequence, changes = {}) =>
  witnessAuthorityStateCheckpointHash(payloadFor(index, sequence, changes));

function update(index, sequence, checkpointHash = hashFor(index, sequence), changes = {}) {
  const authority = authoritySet.authorities[index];
  return {
    authorityId: authority.authorityId,
    authorityKeyId: authority.keyId,
    authoritySetVersion: authoritySet.version,
    statementSequence: sequence,
    checkpointHash,
    ...changes,
  };
}

function snapshot(value) {
  return value === null ? null : JSON.parse(JSON.stringify(value));
}

function makeAnchor() {
  let stored = null;
  let failureMode = null;
  let casCalls = 0;
  return {
    async read() {
      return snapshot(stored);
    },
    async compareAndSet({ expected, next }) {
      casCalls += 1;
      if (failureMode === "throw") throw new Error("anchor unavailable");
      if (failureMode === "false") return false;
      if (failureMode === "truthy") return "ok";
      if (JSON.stringify(stored) !== JSON.stringify(expected)) return false;
      stored = snapshot(next);
      return true;
    },
    snapshot: () => snapshot(stored),
    restore(value) { stored = snapshot(value); },
    setFailureMode(mode) { failureMode = mode; },
    casCalls: () => casCalls,
  };
}

function makeStore(anchor = makeAnchor()) {
  return { anchor, store: createWitnessAuthorityHighWaterStore({ authoritySet, anchor }) };
}

test("high-water store binds every authority record and advances with atomic compare-and-set", async () => {
  const { anchor, store } = makeStore();
  const initial = await store.initialize();
  assert.equal(initial.authoritySetVersion, authoritySet.version);
  for (const authority of authoritySet.authorities) {
    assert.deepEqual(initial.records[authority.authorityId], {
      authorityId: authority.authorityId,
      authorityKeyId: authority.keyId,
      authoritySetVersion: authoritySet.version,
      statementSequence: 0,
      checkpointHash: null,
    });
  }
  assert.deepEqual(await store.load(), initial, "initialization is durable and idempotent");
  assert.deepEqual(await store.initialize(), initial);

  const next = await store.commit({
    expected: initial,
    updates: [update(0, 1), update(1, 1), update(2, 1)],
  });
  assert.equal(next.records["authority-1"].statementSequence, 1);
  assert.equal(next.records["authority-1"].checkpointHash, hashFor(0, 1));
  assert.equal(next.records["authority-4"].statementSequence, 0, "unavailable fourth authority keeps its high-water mark");
  assert.deepEqual(await store.load(), next);
  assert.deepEqual(anchor.snapshot(), next);

  const second = await store.commit({
    expected: await store.load(),
    updates: [update(3, 2)],
  });
  assert.equal(second.records["authority-4"].statementSequence, 2);
  assert.equal(second.records["authority-1"].statementSequence, 1);
  assert.equal(anchor.casCalls(), 3, "one initializing CAS plus two advancing CAS calls");
});

test("missing, unreadable, or deleted anchor state fails closed", async () => {
  const { anchor, store } = makeStore();
  await assert.rejects(store.load(), (error) => error.code === "WITNESS_AUTHORITY_HIGHWATER_NOT_INITIALIZED");

  const state = await store.initialize();
  anchor.restore(null);
  await assert.rejects(store.load(), (error) => error.code === "WITNESS_AUTHORITY_HIGHWATER_NOT_INITIALIZED");
  await assert.rejects(store.commit({ expected: state, updates: [update(0, 1)] }),
    (error) => error.code === "WITNESS_AUTHORITY_HIGHWATER_CAS_CONFLICT");
  assert.equal(anchor.snapshot(), null, "an old trusted state cannot recreate a deleted checkpoint");

  const failing = makeAnchor();
  failing.read = async () => { throw new Error("read failed"); };
  const failingStore = createWitnessAuthorityHighWaterStore({ authoritySet, anchor: failing });
  await assert.rejects(failingStore.load(), (error) => error.code === "WITNESS_AUTHORITY_HIGHWATER_ANCHOR_READ_FAILED");
});

test("store rejects rollback, same-sequence equivocation, and identical replay without changing the anchor", async () => {
  const { anchor, store } = makeStore();
  const initial = await store.initialize();
  const state = await store.commit({
    expected: initial,
    updates: [update(0, 5), update(1, 5), update(2, 5)],
  });
  const callsBefore = anchor.casCalls();

  await assert.rejects(store.commit({
    expected: state,
    updates: [update(0, 4)],
  }), (error) => error.code === "WITNESS_AUTHORITY_HIGHWATER_ROLLBACK");

  await assert.rejects(store.commit({
    expected: state,
    updates: [update(0, 5, hashFor(0, 5, { generation: 9 }))],
  }), (error) => error.code === "WITNESS_AUTHORITY_HIGHWATER_EQUIVOCATION");

  await assert.rejects(store.commit({
    expected: state,
    updates: [update(0, 5)],
  }), (error) => error.code === "WITNESS_AUTHORITY_HIGHWATER_REPLAY");

  assert.equal(anchor.casCalls(), callsBefore, "rejected transitions never reach the anchor");
  assert.deepEqual(anchor.snapshot(), state);
});

test("store rejects key, version, authority, sequence, and hash binding errors", async () => {
  const { anchor, store } = makeStore();
  const initial = await store.initialize();
  const callsBefore = anchor.casCalls();
  const cases = [
    [update(0, 1, hashFor(0, 1), { authorityKeyId: "key-4" }), "WITNESS_AUTHORITY_HIGHWATER_KEY_MISMATCH"],
    [update(0, 1, hashFor(0, 1), { authoritySetVersion: 8 }), "WITNESS_AUTHORITY_HIGHWATER_VERSION_MISMATCH"],
    [update(0, 1, hashFor(0, 1), { authorityId: "authority-9" }), "WITNESS_AUTHORITY_HIGHWATER_UNKNOWN_AUTHORITY"],
    [update(0, 1, "not-a-hash"), "WITNESS_AUTHORITY_HIGHWATER_UPDATE_INVALID"],
    [update(0, 0), "WITNESS_AUTHORITY_HIGHWATER_UPDATE_INVALID"],
  ];
  for (const [badUpdate, code] of cases) {
    await assert.rejects(store.commit({ expected: initial, updates: [badUpdate] }),
      (error) => error.code === code);
  }
  await assert.rejects(store.commit({
    expected: initial,
    updates: [update(0, 1), update(0, 2)],
  }), (error) => error.code === "WITNESS_AUTHORITY_HIGHWATER_DUPLICATE_AUTHORITY");
  await assert.rejects(store.commit({ expected: initial, updates: [] }),
    (error) => error.code === "WITNESS_AUTHORITY_HIGHWATER_UPDATE_INVALID");
  assert.equal(anchor.casCalls(), callsBefore);
  assert.deepEqual(anchor.snapshot(), initial);
});

test("store rejects stored authority identity or authority-set version changes", async () => {
  const { anchor, store } = makeStore();
  const initial = await store.initialize();

  const changedKey = snapshot(initial);
  changedKey.records["authority-1"].authorityKeyId = "key-rotated";
  anchor.restore(changedKey);
  await assert.rejects(store.load(),
    (error) => error.code === "WITNESS_AUTHORITY_HIGHWATER_STATE_IDENTITY_MISMATCH");

  const changedRecordVersion = snapshot(initial);
  changedRecordVersion.records["authority-1"].authoritySetVersion = 8;
  anchor.restore(changedRecordVersion);
  await assert.rejects(store.load(),
    (error) => error.code === "WITNESS_AUTHORITY_HIGHWATER_STATE_IDENTITY_MISMATCH");

  const changedSetVersion = snapshot(initial);
  changedSetVersion.authoritySetVersion = 8;
  anchor.restore(changedSetVersion);
  await assert.rejects(store.load(),
    (error) => error.code === "WITNESS_AUTHORITY_HIGHWATER_STATE_INVALID");

  const changedRecordIdentity = snapshot(initial);
  changedRecordIdentity.records["authority-1"].authorityId = "authority-2";
  anchor.restore(changedRecordIdentity);
  await assert.rejects(store.load(),
    (error) => error.code === "WITNESS_AUTHORITY_HIGHWATER_STATE_IDENTITY_MISMATCH");
});

test("concurrent writers from the same expected high-water state produce exactly one winner", async () => {
  const anchor = makeAnchor();
  const first = createWitnessAuthorityHighWaterStore({ authoritySet, anchor });
  const second = createWitnessAuthorityHighWaterStore({ authoritySet, anchor });
  const initial = await first.initialize();
  const expectedA = await first.load();
  const expectedB = await second.load();
  assert.deepEqual(expectedA, expectedB);
  assert.deepEqual(expectedA, initial);

  const results = await Promise.allSettled([
    first.commit({ expected: expectedA, updates: [update(0, 1)] }),
    second.commit({ expected: expectedB, updates: [update(0, 1, hashFor(0, 1, { challenge: "f".repeat(64) }))] }),
  ]);
  const fulfilled = results.filter((entry) => entry.status === "fulfilled");
  const rejected = results.filter((entry) => entry.status === "rejected");
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.code, "WITNESS_AUTHORITY_HIGHWATER_CAS_CONFLICT");
  assert.deepEqual(await first.load(), fulfilled[0].value);
  await assert.rejects(first.commit({ expected: initial, updates: [update(1, 1)] }),
    (error) => error.code === "WITNESS_AUTHORITY_HIGHWATER_CAS_CONFLICT");
});

test("compare-and-set false, uncertain, or thrown outcomes fail closed", async () => {
  const { anchor, store } = makeStore();
  const initial = await store.initialize();
  for (const [mode, code] of [
    ["false", "WITNESS_AUTHORITY_HIGHWATER_CAS_CONFLICT"],
    ["truthy", "WITNESS_AUTHORITY_HIGHWATER_CAS_CONFLICT"],
    ["throw", "WITNESS_AUTHORITY_HIGHWATER_CAS_FAILED"],
  ]) {
    anchor.setFailureMode(mode);
    await assert.rejects(store.commit({ expected: initial, updates: [update(0, 1)] }),
      (error) => error.code === code);
    assert.deepEqual(anchor.snapshot(), initial, "failed CAS never changes stored state");
  }
});

test("stale anchor restore is rejected with a trusted state and cannot advance signing state", async () => {
  const anchor = makeAnchor();
  const store = createWitnessAuthorityHighWaterStore({ authoritySet, anchor });
  const initial = await store.initialize();
  const state1 = await store.commit({
    expected: initial,
    updates: [update(0, 1), update(1, 1), update(2, 1)],
  });
  const state2 = await store.commit({
    expected: state1,
    updates: [update(0, 2), update(1, 2), update(2, 2)],
  });
  const oldBackup = anchor.snapshot();
  const restored = await store.commit({
    expected: state2,
    updates: [update(0, 3)],
  });
  anchor.restore(oldBackup); // simulate restoring an older anchor backup (state2)

  await assert.rejects(store.load({ trustedState: restored }),
    (error) => error.code === "WITNESS_AUTHORITY_HIGHWATER_STALE_RESTORE");
  await assert.rejects(store.commit({ expected: restored, updates: [update(0, 4)] }),
    (error) => error.code === "WITNESS_AUTHORITY_HIGHWATER_CAS_CONFLICT");
  assert.deepEqual(anchor.snapshot(), state2, "a stale restore cannot be silently advanced");

  const conflictingTrusted = snapshot(state2);
  conflictingTrusted.records["authority-1"].checkpointHash = hashFor(0, 2, { generation: 99 });
  await assert.rejects(store.load({ trustedState: conflictingTrusted }),
    (error) => error.code === "WITNESS_AUTHORITY_HIGHWATER_EQUIVOCATION");
});

test("checkpoint hash binds the exact canonical state payload", () => {
  const base = payloadFor(0, 1);
  const hash = witnessAuthorityStateCheckpointHash(base);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(witnessAuthorityStateCheckpointHash({ ...base }), hash);
  for (const changes of [
    { generation: 5 },
    { journalDigest: "f".repeat(64) },
    { fenceEpoch: 3 },
    { operationPhase: "INTENT_COMMITTED" },
    { resultDigest: "9".repeat(64), operationPhase: "RESULT_COMMITTED" },
    { challenge: "f".repeat(64) },
    { statementSequence: 2 },
    { auditCheckpoint: "audit-other" },
  ]) {
    assert.notEqual(witnessAuthorityStateCheckpointHash({ ...base, ...changes }), hash);
  }
  const hostile = { ...base };
  Object.defineProperty(hostile, "generation", {
    enumerable: true,
    get() { throw new Error("getter executed"); },
  });
  assert.throws(() => witnessAuthorityStateCheckpointHash(hostile),
    (error) => error.code === "WITNESS_AUTHORITY_STATE_PAYLOAD_INVALID");
});

test("accessor-backed updates, expected state, and options fail without executing getters", async () => {
  const { anchor, store } = makeStore();
  const initial = await store.initialize();
  let executed = 0;

  const hostileUpdate = update(0, 1);
  Object.defineProperty(hostileUpdate, "checkpointHash", {
    enumerable: true,
    get() { executed += 1; throw new Error("getter executed"); },
  });
  await assert.rejects(store.commit({ expected: initial, updates: [hostileUpdate] }),
    (error) => error.code === "WITNESS_AUTHORITY_HIGHWATER_UPDATE_INVALID");

  const hostileExpected = { ...initial };
  Object.defineProperty(hostileExpected, "records", {
    enumerable: true,
    get() { executed += 1; throw new Error("getter executed"); },
  });
  await assert.rejects(store.commit({ expected: hostileExpected, updates: [update(0, 1)] }),
    (error) => error.code === "WITNESS_AUTHORITY_HIGHWATER_STATE_INVALID");

  const hostileOptions = {};
  Object.defineProperty(hostileOptions, "trustedState", {
    enumerable: true,
    get() { executed += 1; throw new Error("getter executed"); },
  });
  await assert.rejects(store.load(hostileOptions),
    (error) => error.code === "WITNESS_AUTHORITY_HIGHWATER_REQUEST_INVALID");
  assert.equal(executed, 0);
  assert.deepEqual(anchor.snapshot(), initial);
});

test("store requires four unique pinned authorities and a full anchor interface", () => {
  const anchor = makeAnchor();
  const duplicate = { ...authoritySet, authorities: authoritySet.authorities.map((entry, index) => index === 3 ? { ...entry, authorityId: "authority-1" } : entry) };
  assert.throws(() => createWitnessAuthorityHighWaterStore({ authoritySet: duplicate, anchor }),
    (error) => error.code === "WITNESS_AUTHORITY_SET_INVALID");
  const revoked = { ...authoritySet, authorities: authoritySet.authorities.map((entry, index) => index === 2 ? { ...entry, revoked: true } : entry) };
  assert.throws(() => createWitnessAuthorityHighWaterStore({ authoritySet: revoked, anchor }),
    (error) => error.code === "WITNESS_AUTHORITY_SET_INVALID");
  assert.throws(() => createWitnessAuthorityHighWaterStore({ authoritySet, anchor: {} }), TypeError);

  let executed = 0;
  const hostileAnchor = { read: async () => null };
  Object.defineProperty(hostileAnchor, "compareAndSet", {
    enumerable: true,
    get() { executed += 1; throw new Error("getter executed"); },
  });
  assert.throws(() => createWitnessAuthorityHighWaterStore({ authoritySet, anchor: hostileAnchor }), TypeError);
  assert.equal(executed, 0);
});
