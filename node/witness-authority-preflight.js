// Signer-side challenge/preflight coordinator for four independent Witness authorities.
// The caller must supply a bound high-water checkpoint store backed by an independent anchor.
import { randomBytes } from "node:crypto";
import { witnessAuthorityStateCheckpointHash } from "./witness-authority-highwater-store.js";
import { verifyWitnessAuthorityStateQuorum } from "./witness-authority-state.js";
import {
  clonePlainData, readOwnDataProperty, readDataMethod,
} from "./witness-safe-record.js";

const VERIFIED_PREFLIGHT_QUORUMS = new WeakSet();

const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const OP_TYPES = new Set(["proposal", "prevote", "precommit"]);
const HIGHWATER_PROTOCOL = "SNN-WITNESS-AUTHORITY-HIGHWATER-v1";
const HIGHWATER_KEYS = ["protocol", "authoritySetVersion", "records"];
const HIGHWATER_RECORD_KEYS = [
  "authorityId", "authorityKeyId", "authoritySetVersion",
  "statementSequence", "checkpointHash",
];
const UNAVAILABLE = new Set([
  "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH",
  "ENETUNREACH", "EAI_AGAIN", "WITNESS_UNAVAILABLE",
  "WITNESS_PRIMARY_UNAVAILABLE", "WITNESS_SEQUENCE_PRIMARY_UNAVAILABLE",
]);
const REQUEST_KEYS = [
  "chainId", "validatorPublicKey", "signerInstanceId", "consensusHeight",
  "consensusRound", "consensusOperationType", "operationId", "requestDigest",
];

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

export function assertVerifiedWitnessPreflightQuorum(quorum) {
  if (!quorum || typeof quorum !== "object" || !VERIFIED_PREFLIGHT_QUORUMS.has(quorum)) {
    fail("WITNESS_TRANSITION_PREFLIGHT_UNVERIFIED");
  }
}

function deepFreeze(value, seen = new WeakSet()) {
  if (value && typeof value === "object" && !seen.has(value)) {
    seen.add(value);
    for (const child of Object.values(value)) deepFreeze(child, seen);
    Object.freeze(value);
  }
  return value;
}

function exactKeys(value, keys) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.some((key) => typeof key !== "string")) return false;
  const actual = ownKeys.slice().sort();
  if (actual.join("|") !== [...keys].sort().join("|")) return false;
  return actual.every((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor?.enumerable === true && "value" in descriptor;
  });
}

function validateRequest(input) {
  const operation = clonePlainData(input, { code: "WITNESS_AUTHORITY_PREFLIGHT_REQUEST_INVALID" });
  if (!exactKeys(operation, REQUEST_KEYS) ||
      !ID.test(operation.chainId ?? "") ||
      !HASH.test(operation.validatorPublicKey ?? "") ||
      !ID.test(operation.signerInstanceId ?? "") ||
      !Number.isSafeInteger(operation.consensusHeight) || operation.consensusHeight < 1 ||
      !Number.isSafeInteger(operation.consensusRound) || operation.consensusRound < 0 ||
      !OP_TYPES.has(operation.consensusOperationType) ||
      !HASH.test(operation.operationId ?? "") ||
      !HASH.test(operation.requestDigest ?? "")) {
    fail("WITNESS_AUTHORITY_PREFLIGHT_REQUEST_INVALID");
  }
  return operation;
}

function validateStoredState(input, authoritySet, authorityIds) {
  let value;
  try {
    value = clonePlainData(input, { code: "WITNESS_AUTHORITY_SEQUENCE_STORE_INVALID" });
  } catch {
    fail("WITNESS_AUTHORITY_SEQUENCE_STORE_INVALID");
  }
  const prototype = value && typeof value === "object" ? Object.getPrototypeOf(value) : undefined;
  if (!exactKeys(value, HIGHWATER_KEYS) ||
      (prototype !== Object.prototype && prototype !== null) ||
      value.protocol !== HIGHWATER_PROTOCOL ||
      value.authoritySetVersion !== authoritySet.version ||
      !value.records || typeof value.records !== "object" || Array.isArray(value.records)) {
    fail("WITNESS_AUTHORITY_SEQUENCE_STORE_INVALID");
  }
  if (!exactKeys(value.records, authorityIds)) {
    fail("WITNESS_AUTHORITY_SEQUENCE_STORE_INCOMPLETE");
  }
  const authorityById = new Map(authoritySet.authorities.map((entry) => [entry.authorityId, entry]));
  for (const id of authorityIds) {
    const record = value.records[id];
    if (!exactKeys(record, HIGHWATER_RECORD_KEYS)) {
      fail("WITNESS_AUTHORITY_SEQUENCE_STORE_INVALID");
    }
    const authority = authorityById.get(id);
    if (record.authorityId !== id ||
        record.authorityKeyId !== authority.keyId ||
        record.authoritySetVersion !== authoritySet.version) {
      fail("WITNESS_AUTHORITY_SEQUENCE_STORE_IDENTITY_MISMATCH");
    }
    if (!Number.isSafeInteger(record.statementSequence) || record.statementSequence < 0) {
      fail("WITNESS_AUTHORITY_SEQUENCE_STORE_INVALID");
    }
    if (record.statementSequence === 0) {
      if (record.checkpointHash !== null) fail("WITNESS_AUTHORITY_SEQUENCE_STORE_INVALID");
    } else if (typeof record.checkpointHash !== "string" || !HASH.test(record.checkpointHash)) {
      fail("WITNESS_AUTHORITY_SEQUENCE_STORE_INVALID");
    }
  }
  return value;
}

function storeError(error, fallbackCode) {
  if (typeof error?.code === "string" && error.code.startsWith("WITNESS_AUTHORITY_HIGHWATER_")) {
    return error;
  }
  const wrapped = new Error(fallbackCode);
  wrapped.code = fallbackCode;
  return wrapped;
}

export function createWitnessAuthorityPreflight({
  authoritySet,
  clients,
  highWaterStore,
}) {
  const pinnedSet = clonePlainData(authoritySet, { code: "WITNESS_AUTHORITY_SET_INVALID" });
  if (!Array.isArray(pinnedSet.authorities) || pinnedSet.authorities.length !== 4 ||
      !clients || typeof clients !== "object" || Array.isArray(clients) ||
      (Object.getPrototypeOf(clients) !== Object.prototype && Object.getPrototypeOf(clients) !== null) ||
      !highWaterStore || typeof highWaterStore !== "object" || Array.isArray(highWaterStore)) {
    throw new TypeError("four pinned authorities, four state clients, and a bound high-water store are required");
  }
  if (!Number.isSafeInteger(pinnedSet.version) || pinnedSet.version < 1) {
    throw new TypeError("authority set version must be a positive safe integer");
  }
  const authorityIds = pinnedSet.authorities.map((entry) => entry.authorityId).sort();
  if (authorityIds.some((id) => typeof id !== "string" || !ID.test(id)) ||
      new Set(authorityIds).size !== 4 || !exactKeys(clients, authorityIds)) {
    throw new TypeError("state clients must map exactly to four unique pinned authority IDs");
  }
  const pinnedClients = Object.freeze(Object.fromEntries(authorityIds.map((id) => {
    const client = readOwnDataProperty(clients, id, "WITNESS_AUTHORITY_STATE_CLIENT_INVALID");
    return [id, Object.freeze({ state: readDataMethod(client, "state") })];
  })));
  let loadHighWater;
  let commitHighWater;
  try {
    loadHighWater = readDataMethod(highWaterStore, "load", "WITNESS_AUTHORITY_HIGHWATER_STORE_INVALID");
    commitHighWater = readDataMethod(highWaterStore, "commit", "WITNESS_AUTHORITY_HIGHWATER_STORE_INVALID");
  } catch {
    throw new TypeError("high-water store must expose load() and commit()");
  }

  return Object.freeze({
    async preflight(operation) {
      const stableOperation = validateRequest(operation);
      const challenge = randomBytes(32).toString("hex");
      const request = deepFreeze({ challenge, ...stableOperation });

      let stored;
      try {
        stored = await loadHighWater();
      } catch (error) {
        throw storeError(error, "WITNESS_AUTHORITY_SEQUENCE_STORE_UNAVAILABLE");
      }
      const expectedState = validateStoredState(stored, pinnedSet, authorityIds);
      const highestAcceptedSequences = Object.freeze(Object.fromEntries(
        authorityIds.map((id) => [id, expectedState.records[id].statementSequence]),
      ));

      const responses = await Promise.allSettled(authorityIds.map((id) =>
        pinnedClients[id].state(request),
      ));
      const statements = [];
      for (let index = 0; index < responses.length; index += 1) {
        const response = responses[index];
        if (response.status === "fulfilled") {
          statements.push(clonePlainData(response.value, { code: "WITNESS_AUTHORITY_PREFLIGHT_RESPONSE_INVALID" }));
          continue;
        }
        if (!UNAVAILABLE.has(response.reason?.code)) {
          fail("WITNESS_AUTHORITY_PREFLIGHT_RESPONSE_INVALID");
        }
      }

      const quorum = verifyWitnessAuthorityStateQuorum({
        statements,
        authoritySet: pinnedSet,
        expected: {
          protocol: "SNN-WITNESS-AUTHORITY-STATE-v1",
          authoritySetVersion: pinnedSet.version,
          ...request,
        },
        highestAcceptedSequences,
      });
      const updates = Object.freeze(quorum.statements.map((verified) => Object.freeze({
        authorityId: verified.authorityId,
        authorityKeyId: verified.payload.authorityKeyId,
        authoritySetVersion: verified.authoritySetVersion,
        statementSequence: verified.statementSequence,
        checkpointHash: witnessAuthorityStateCheckpointHash(verified.payload),
      })));
      let committed;
      try {
        committed = await commitHighWater({ expected: expectedState, updates });
      } catch (error) {
        throw storeError(error, "WITNESS_AUTHORITY_SEQUENCE_CHECKPOINT_FAILED");
      }
      let committedState;
      try {
        committedState = validateStoredState(committed, pinnedSet, authorityIds);
      } catch {
        fail("WITNESS_AUTHORITY_SEQUENCE_CHECKPOINT_FAILED");
      }
      const updatedById = new Map(updates.map((entry) => [entry.authorityId, entry]));
      for (const id of authorityIds) {
        const before = expectedState.records[id];
        const after = committedState.records[id];
        const updated = updatedById.get(id);
        if (updated) {
          if (after.statementSequence !== updated.statementSequence ||
              after.checkpointHash !== updated.checkpointHash) {
            fail("WITNESS_AUTHORITY_SEQUENCE_CHECKPOINT_FAILED");
          }
        } else if (after.statementSequence !== before.statementSequence ||
                   after.checkpointHash !== before.checkpointHash) {
          fail("WITNESS_AUTHORITY_SEQUENCE_CHECKPOINT_FAILED");
        }
      }

      // Only the exact immutable quorum produced after signature verification and
      // durable bound checkpointing may authorize expectation derivation.
      VERIFIED_PREFLIGHT_QUORUMS.add(quorum);
      return Object.freeze({
        challenge,
        quorum,
      });
    },
  });
}
