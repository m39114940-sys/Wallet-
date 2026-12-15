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
  chainId: "snn-preflight-test", validatorPublicKey: "b".repeat(64),
  signerInstanceId: "signer-preflight-01", consensusHeight: 12, consensusRound: 1,
  consensusOperationType: "prevote", operationId: "c".repeat(64), requestDigest: "d".repeat(64),
};

function emptyStore() {
  return {
    version: 1,
    authoritySetVersion: authoritySet.version,
    communityAuthorityId: authoritySet.communityAuthorityId,
    authorities: authoritySet.authorities.map((authority) => ({
      authorityId: authority.authorityId,
      authorityKeyId: authority.keyId,
      authorityPublicKey: authority.publicKey,
      authoritySetVersion: authoritySet.version,
      communityAuthorityId: authoritySet.communityAuthorityId,
      statementSequence: 0,
      statementDigest: null,
    })),
  };
}
const clone = (value) => JSON.parse(JSON.stringify(value));
function statement(index, request, sequence, changes = {}) {
  const payload = {
    protocol: "SNN-WITNESS-AUTHORITY-STATE-v1", authoritySetVersion: authoritySet.version,
    authorityId: authoritySet.authorities[index].authorityId,
    authorityKeyId: authoritySet.authorities[index].keyId, challenge: request.challenge,
    ...operation, generation: 4, journalDigest: "e".repeat(64), fenceEpoch: 2,
    signerStatus: "ACTIVE", operationPhase: "ABSENT", resultDigest: null,
    statementSequence: sequence, auditCheckpoint: `audit-${index}-${sequence}`,
    resultCode: "STATE_OK", ...changes,
  };
  const signature = sign(null, Buffer.concat([
    Buffer.from("SNN-WITNESS-AUTHORITY-STATE-v1\\n"),
    canonicalizeWitnessReceiptPayload(payload),
  ]), pairs[index].privateKey).toString("hex");
  return { payload, signature };
}
function storage(initial = emptyStore()) {
  let current = clone(initial);
  return {
    read: async () => clone(current),
    write: async ({ expected, next }) => {
      if (JSON.stringify(expected) !== JSON.stringify(current)) return false;
      current = clone(next);
      return true;
    },
    current: () => clone(current),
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
function coordinator(store, clients = clientsFor((index, request) => statement(index, request, 3))) {
  return createWitnessAuthorityPreflight({
    authoritySet, clients,
    loadHighestAcceptedSequences: store.read,
    persistHighestAcceptedSequences: store.write,
  });
}

test("preflight persists signed sequence digests and identity for every authority", async () => {
  const store = storage();
  const result = await coordinator(store, clientsFor((i, request) => statement(i, request, 3), [3])).preflight(operation);
  assert.equal(result.quorum.matchingStatements, 3);
  const saved = store.current();
  assert.equal(saved.authoritySetVersion, authoritySet.version);
  assert.equal(saved.communityAuthorityId, authoritySet.communityAuthorityId);
  for (const record of saved.authorities) {
    const authority = authoritySet.authorities.find((entry) => entry.authorityId === record.authorityId);
    assert.equal(record.authorityKeyId, authority.keyId);
    assert.equal(record.authorityPublicKey, authority.publicKey);
    if (record.statementSequence === 3) assert.match(record.statementDigest, /^[0-9a-f]{64}$/);
    else assert.equal(record.statementDigest, null);
  }
});

test("preflight rejects a checkpoint whose authority key identity changed", async () => {
  const store = emptyStore();
  store.authorities[0].authorityKeyId = "rotated-key";
  const invalid = storage(store);
  await assert.rejects(coordinator(invalid).preflight(operation),
    (error) => error.code === "WITNESS_AUTHORITY_SEQUENCE_STORE_IDENTITY_MISMATCH");
});

test("preflight rejects a checkpoint from a different authority-set version or community seat", async () => {
  for (const mutate of [
    (value) => { value.authoritySetVersion += 1; },
    (value) => { value.communityAuthorityId = "authority-2"; },
  ]) {
    const state = emptyStore(); mutate(state);
    await assert.rejects(coordinator(storage(state)).preflight(operation),
      (error) => error.code === "WITNESS_AUTHORITY_SEQUENCE_STORE_IDENTITY_MISMATCH");
  }
});

test("preflight rejects missing authority checkpoint records", async () => {
  const state = emptyStore(); state.authorities.pop();
  await assert.rejects(coordinator(storage(state)).preflight(operation),
    (error) => error.code === "WITNESS_AUTHORITY_SEQUENCE_STORE_IDENTITY_MISMATCH" ||
      error.code === "WITNESS_AUTHORITY_SEQUENCE_STORE_INCOMPLETE");
});

test("preflight halts on a conflicting fourth authority without checkpoint writes", async () => {
  const store = storage();
  let writes = 0;
  const instance = createWitnessAuthorityPreflight({
    authoritySet,
    clients: clientsFor((i, request) => statement(i, request, 1,
      i === 3 ? { generation: 5, journalDigest: "9".repeat(64) } : {})),
    loadHighestAcceptedSequences: store.read,
    persistHighestAcceptedSequences: async (value) => { writes += 1; return store.write(value); },
  });
  await assert.rejects(instance.preflight(operation), (error) => error.code === "WITNESS_AUTHORITY_STATE_CONFLICT");
  assert.equal(writes, 0);
});

test("preflight rejects invalid signatures and non-availability transport errors", async () => {
  const badSignature = coordinator(storage(), clientsFor((i, request) => {
    const item = statement(i, request, 1);
    if (i === 2) item.signature = "0".repeat(128);
    return item;
  }));
  await assert.rejects(badSignature.preflight(operation),
    (error) => error.code === "WITNESS_AUTHORITY_STATE_SIGNATURE_INVALID");

  const clients = clientsFor((i, request) => statement(i, request, 1));
  clients["authority-4"].state = async () => {
    const error = new Error("TLS pin mismatch");
    error.code = "WITNESS_AUTHORITY_TLS_PIN_MISMATCH";
    throw error;
  };
  await assert.rejects(coordinator(storage(), clients).preflight(operation),
    (error) => error.code === "WITNESS_AUTHORITY_PREFLIGHT_RESPONSE_INVALID");
});

test("preflight requires the community authority and at least three signed statements", async () => {
  const unavailable = coordinator(storage(), clientsFor((i, request) => statement(i, request, 1), [0, 1]));
  await assert.rejects(unavailable.preflight(operation),
    (error) => error.code === "WITNESS_AUTHORITY_STATE_QUORUM_NOT_REACHED");
  const noCommunity = coordinator(storage(), clientsFor((i, request) => statement(i, request, 1), [0]));
  await assert.rejects(noCommunity.preflight(operation),
    (error) => error.code === "WITNESS_COMMUNITY_AUTHORITY_REQUIRED");
});

test("checkpoint CAS prevents two concurrent preflights from both committing stale state", async () => {
  const store = storage();
  let reads = 0;
  let release;
  const bothRead = new Promise((resolve) => { release = resolve; });
  const originalRead = store.read;
  const read = async () => {
    const snapshot = await originalRead();
    reads += 1;
    if (reads === 2) release();
    await bothRead;
    return snapshot;
  };
  const instance = createWitnessAuthorityPreflight({
    authoritySet, clients: clientsFor((i, request) => statement(i, request, 1)),
    loadHighestAcceptedSequences: read, persistHighestAcceptedSequences: store.write,
  });
  const outcomes = await Promise.allSettled([instance.preflight(operation), instance.preflight(operation)]);
  assert.equal(outcomes.filter((entry) => entry.status === "fulfilled").length, 1);
  assert.equal(outcomes.find((entry) => entry.status === "rejected").reason.code,
    "WITNESS_AUTHORITY_SEQUENCE_CHECKPOINT_FAILED");
});

test("preflight fails closed when checkpoint persistence is uncertain", async () => {
  const instance = createWitnessAuthorityPreflight({
    authoritySet, clients: clientsFor((i, request) => statement(i, request, 1)),
    loadHighestAcceptedSequences: async () => emptyStore(),
    persistHighestAcceptedSequences: async () => false,
  });
  await assert.rejects(instance.preflight(operation),
    (error) => error.code === "WITNESS_AUTHORITY_SEQUENCE_CHECKPOINT_FAILED");
});

test("preflight snapshots operation identity before asynchronous storage", async () => {
  const mutable = { ...operation };
  let seen;
  const instance = createWitnessAuthorityPreflight({
    authoritySet,
    clients: clientsFor((i, request) => { seen ??= request; return statement(i, request, 1); }),
    loadHighestAcceptedSequences: async () => { mutable.chainId = "changed"; return emptyStore(); },
    persistHighestAcceptedSequences: async () => true,
  });
  await instance.preflight(mutable);
  assert.equal(seen.chainId, operation.chainId);
});

test("preflight rejects accessor-backed checkpoint records without executing getters", async () => {
  let executed = 0;
  const hostile = emptyStore();
  Object.defineProperty(hostile.authorities[0], "statementSequence", {
    enumerable: true, get() { executed += 1; throw new Error("getter executed"); },
  });
  const instance = createWitnessAuthorityPreflight({
    authoritySet, clients: clientsFor((i, request) => statement(i, request, 1)),
    loadHighestAcceptedSequences: async () => hostile,
    persistHighestAcceptedSequences: async () => true,
  });
  await assert.rejects(instance.preflight(operation),
    (error) => error.code === "WITNESS_AUTHORITY_SEQUENCE_STORE_INVALID");
  assert.equal(executed, 0);
});
