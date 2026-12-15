// Signer-side challenge/preflight coordinator for four independent Witness authorities.
// The caller must supply rollback-resistant high-water checkpoint callbacks.
import { createHash, randomBytes } from "node:crypto";
import { canonicalizeWitnessReceiptPayload } from "./witness-authority-receipts.js";
import { verifyWitnessAuthorityStateQuorum } from "./witness-authority-state.js";
import { clonePlainData, readOwnDataProperty, readDataMethod } from "./witness-safe-record.js";

const VERIFIED_PREFLIGHT_QUORUMS = new WeakSet();

const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const OP_TYPES = new Set(["proposal", "prevote", "precommit"]);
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

function validateHighWater(input, authorityIds) {
  const value = clonePlainData(input, { code: "WITNESS_AUTHORITY_SEQUENCE_STORE_INVALID" });
  const prototype = value && typeof value === "object" ? Object.getPrototypeOf(value) : undefined;
  if (!exactKeys(value, authorityIds) ||
      (prototype !== Object.prototype && prototype !== null) ||
      authorityIds.some((id) => !Number.isSafeInteger(value[id]) || value[id] < 0)) {
    fail("WITNESS_AUTHORITY_SEQUENCE_STORE_INCOMPLETE");
  }
  return value;
}

export function createWitnessAuthorityPreflight({
  authoritySet,
  clients,
  loadHighestAcceptedSequences,
  persistHighestAcceptedSequences,
}) {
  const pinnedSet = clonePlainData(authoritySet, { code: "WITNESS_AUTHORITY_SET_INVALID" });
  if (!Array.isArray(pinnedSet.authorities) || pinnedSet.authorities.length !== 4 ||
      !clients || typeof clients !== "object" || Array.isArray(clients) ||
      (Object.getPrototypeOf(clients) !== Object.prototype && Object.getPrototypeOf(clients) !== null) ||
      typeof loadHighestAcceptedSequences !== "function" ||
      typeof persistHighestAcceptedSequences !== "function") {
    throw new TypeError("four pinned authorities, four state clients, and durable sequence checkpoint callbacks are required");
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

  return Object.freeze({
    async preflight(operation) {
      const stableOperation = validateRequest(operation);
      const challenge = randomBytes(32).toString("hex");
      const request = deepFreeze({ challenge, ...stableOperation });
      const stored = await loadHighestAcceptedSequences();
      const highestAcceptedSequences = validateHighWater(stored, authorityIds);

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
      const nextHighWater = { ...highestAcceptedSequences };
      for (const statement of quorum.statements) {
        nextHighWater[statement.authorityId] = statement.statementSequence;
      }
      // Supply the checkpoint backend with the complete pinned authority identity
      // and a digest of each exact signed statement. A numeric sequence alone cannot
      // detect authority-key rotation, set-version changes, or same-sequence equivocation.
      const authorityBindings = Object.freeze(pinnedSet.authorities.map((authority) =>
        Object.freeze({
          authorityId: authority.authorityId,
          authorityKeyId: authority.keyId,
          authorityPublicKey: authority.publicKey,
          authoritySetVersion: pinnedSet.version,
          communityAuthorityId: pinnedSet.communityAuthorityId,
        }),
      ));
      const nextCheckpoints = Object.freeze(quorum.statements.map((verified) => {
        const authority = pinnedSet.authorities.find((entry) => entry.authorityId === verified.authorityId);
        const original = statements.find((entry) => entry.payload.authorityId === verified.authorityId);
        const statementDigest = createHash("sha256")
          .update(canonicalizeWitnessReceiptPayload(original.payload))
          .update(Buffer.from(original.signature, "hex"))
          .digest("hex");
        return Object.freeze({
          version: 1,
          authorityId: verified.authorityId,
          authorityKeyId: authority.keyId,
          authorityPublicKey: authority.publicKey,
          authoritySetVersion: pinnedSet.version,
          communityAuthorityId: pinnedSet.communityAuthorityId,
          statementSequence: verified.statementSequence,
          statementDigest,
        });
      }));
      let persisted;
      try {
        persisted = await persistHighestAcceptedSequences({
          expected: highestAcceptedSequences,
          next: Object.freeze({ ...nextHighWater }),
          authoritySetVersion: pinnedSet.version,
          communityAuthorityId: pinnedSet.communityAuthorityId,
          authorityBindings,
          nextCheckpoints,
        });
      } catch {
        fail("WITNESS_AUTHORITY_SEQUENCE_CHECKPOINT_FAILED");
      }
      if (persisted !== true) fail("WITNESS_AUTHORITY_SEQUENCE_CHECKPOINT_FAILED");

      // Only the exact immutable quorum produced after signature verification and
      // durable sequence checkpointing may authorize expectation derivation.
      VERIFIED_PREFLIGHT_QUORUMS.add(quorum);
      return Object.freeze({
        challenge,
        quorum,
      });
    },
  });
}
