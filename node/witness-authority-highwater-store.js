// Signer-side high-water checkpoint store for four pinned Witness v2 authorities.
// Each accepted authority state statement is bound to the authority ID, authority key ID,
// authority-set version, statement sequence, and hash of the exact signed state payload.
//
// Atomic compare-and-set and rollback resistance come from the injected anchor. An ordinary
// file, database row, or authority database is not a rollback-resistant trust anchor.
// Production signing stays disabled until an independent monotonic anchor is provisioned.
import { createHash } from "node:crypto";
import { canonicalizeWitnessReceiptPayload } from "./witness-authority-receipts.js";
import { clonePlainData, readDataMethod, readOwnDataProperties } from "./witness-safe-record.js";

const PROTOCOL = "SNN-WITNESS-AUTHORITY-HIGHWATER-v1";
const CHECKPOINT_DOMAIN = Buffer.from("SNN-WITNESS-AUTHORITY-STATE-CHECKPOINT-v1\n", "utf8");
const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const SET_KEYS = ["version", "authorities"];
const AUTHORITY_KEYS = ["authorityId", "keyId", "publicKey", "revoked"];
const STATE_KEYS = ["protocol", "authoritySetVersion", "records"];
const RECORD_KEYS = [
  "authorityId", "authorityKeyId", "authoritySetVersion",
  "statementSequence", "checkpointHash",
];

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function exactKeys(value, keys) {
  return value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).sort().join("|") === keys.slice().sort().join("|");
}

function validateAuthoritySet(input) {
  const set = clonePlainData(input, { code: "WITNESS_AUTHORITY_SET_INVALID" });
  if (!exactKeys(set, SET_KEYS) ||
      !Number.isSafeInteger(set.version) || set.version < 1 ||
      !Array.isArray(set.authorities) || set.authorities.length !== 4) {
    fail("WITNESS_AUTHORITY_SET_INVALID");
  }
  const ids = new Set();
  const keyIds = new Set();
  const publicKeys = new Set();
  const byId = new Map();
  for (const authority of set.authorities) {
    if (!exactKeys(authority, AUTHORITY_KEYS) ||
        !ID.test(authority.authorityId ?? "") ||
        !ID.test(authority.keyId ?? "") ||
        !HASH.test(authority.publicKey ?? "") ||
        authority.revoked !== false ||
        ids.has(authority.authorityId) ||
        keyIds.has(authority.keyId) ||
        publicKeys.has(authority.publicKey)) {
      fail("WITNESS_AUTHORITY_SET_INVALID");
    }
    ids.add(authority.authorityId);
    keyIds.add(authority.keyId);
    publicKeys.add(authority.publicKey);
    byId.set(authority.authorityId, Object.freeze({
      authorityId: authority.authorityId,
      keyId: authority.keyId,
    }));
  }
  return Object.freeze({
    version: set.version,
    authorityIds: Object.freeze([...byId.keys()].sort()),
    byId,
  });
}

// Hash the exact canonical signed state payload. A changed challenge, operation,
// generation, journal digest, fence, phase, result digest, sequence, or audit checkpoint
// produces a different checkpoint hash.
export function witnessAuthorityStateCheckpointHash(payload) {
  let snapshot;
  let bytes;
  try {
    snapshot = clonePlainData(payload, { code: "WITNESS_AUTHORITY_STATE_PAYLOAD_INVALID" });
    if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
      fail("WITNESS_AUTHORITY_STATE_PAYLOAD_INVALID");
    }
    bytes = canonicalizeWitnessReceiptPayload(snapshot);
  } catch {
    fail("WITNESS_AUTHORITY_STATE_PAYLOAD_INVALID");
  }
  return createHash("sha256").update(CHECKPOINT_DOMAIN).update(bytes).digest("hex");
}

function createInitialState(pinned) {
  const records = {};
  for (const id of pinned.authorityIds) {
    records[id] = Object.freeze({
      authorityId: id,
      authorityKeyId: pinned.byId.get(id).keyId,
      authoritySetVersion: pinned.version,
      statementSequence: 0,
      checkpointHash: null,
    });
  }
  return Object.freeze({
    protocol: PROTOCOL,
    authoritySetVersion: pinned.version,
    records: Object.freeze(records),
  });
}

function validateState(input, pinned) {
  const state = clonePlainData(input, { code: "WITNESS_AUTHORITY_HIGHWATER_STATE_INVALID" });
  if (!exactKeys(state, STATE_KEYS) ||
      state.protocol !== PROTOCOL ||
      state.authoritySetVersion !== pinned.version ||
      !state.records || typeof state.records !== "object" || Array.isArray(state.records)) {
    fail("WITNESS_AUTHORITY_HIGHWATER_STATE_INVALID");
  }
  const recordIds = Object.keys(state.records).sort();
  if (recordIds.join("|") !== pinned.authorityIds.join("|")) {
    fail("WITNESS_AUTHORITY_HIGHWATER_STATE_INVALID");
  }
  const records = {};
  for (const id of pinned.authorityIds) {
    const record = state.records[id];
    if (!exactKeys(record, RECORD_KEYS)) {
      fail("WITNESS_AUTHORITY_HIGHWATER_STATE_INVALID");
    }
    const authority = pinned.byId.get(id);
    if (record.authorityId !== id ||
        record.authorityKeyId !== authority.keyId ||
        record.authoritySetVersion !== pinned.version) {
      fail("WITNESS_AUTHORITY_HIGHWATER_STATE_IDENTITY_MISMATCH");
    }
    if (!Number.isSafeInteger(record.statementSequence) || record.statementSequence < 0) {
      fail("WITNESS_AUTHORITY_HIGHWATER_STATE_INVALID");
    }
    if (record.statementSequence === 0) {
      if (record.checkpointHash !== null) fail("WITNESS_AUTHORITY_HIGHWATER_STATE_INVALID");
    } else if (typeof record.checkpointHash !== "string" || !HASH.test(record.checkpointHash)) {
      fail("WITNESS_AUTHORITY_HIGHWATER_STATE_INVALID");
    }
    records[id] = Object.freeze({
      authorityId: id,
      authorityKeyId: authority.keyId,
      authoritySetVersion: pinned.version,
      statementSequence: record.statementSequence,
      checkpointHash: record.checkpointHash,
    });
  }
  return Object.freeze({
    protocol: PROTOCOL,
    authoritySetVersion: pinned.version,
    records: Object.freeze(records),
  });
}

export function createWitnessAuthorityHighWaterStore({ authoritySet, anchor }) {
  const pinned = validateAuthoritySet(authoritySet);
  let readAnchor;
  let compareAndSetAnchor;
  try {
    readAnchor = readDataMethod(anchor, "read", "WITNESS_AUTHORITY_HIGHWATER_ANCHOR_INVALID");
    compareAndSetAnchor = readDataMethod(
      anchor, "compareAndSet", "WITNESS_AUTHORITY_HIGHWATER_ANCHOR_INVALID",
    );
  } catch {
    throw new TypeError("a high-water anchor with read() and compareAndSet() is required");
  }
  const initial = createInitialState(pinned);

  async function readStored() {
    let raw;
    try {
      raw = await readAnchor();
    } catch {
      fail("WITNESS_AUTHORITY_HIGHWATER_ANCHOR_READ_FAILED");
    }
    if (raw === null || raw === undefined) return null;
    return validateState(raw, pinned);
  }

  async function compareAndSet(expected, next) {
    let committed;
    try {
      committed = await compareAndSetAnchor({ expected, next });
    } catch {
      fail("WITNESS_AUTHORITY_HIGHWATER_CAS_FAILED");
    }
    if (committed !== true) fail("WITNESS_AUTHORITY_HIGHWATER_CAS_CONFLICT");
    return next;
  }

  return Object.freeze({
    // Persist the all-zero high-water state once. A missing anchor state is never
    // silently treated as zero after initialization: deletion or restore to empty fails closed.
    async initialize() {
      const stored = await readStored();
      if (stored !== null) return stored;
      return compareAndSet(null, initial);
    },

    // options.trustedState is an independently trusted prior checkpoint. If the anchor
    // itself was restored to an older state, any lower sequence or same-sequence hash change
    // is rejected as a stale restore or equivocation. Authorization to proceed still requires
    // a deployed monotonic anchor and an explicit caller-side trusted state source.
    async load(options = undefined) {
      let trustedState = null;
      if (options !== undefined && options !== null) {
        const request = readOwnDataProperties(
          options, [], ["trustedState"], "WITNESS_AUTHORITY_HIGHWATER_REQUEST_INVALID",
        );
        if (request.trustedState !== null && request.trustedState !== undefined) {
          trustedState = validateState(request.trustedState, pinned);
        }
      }
      const stored = await readStored();
      if (stored === null) fail("WITNESS_AUTHORITY_HIGHWATER_NOT_INITIALIZED");
      if (trustedState !== null) {
        for (const id of pinned.authorityIds) {
          const current = stored.records[id];
          const trusted = trustedState.records[id];
          if (current.statementSequence < trusted.statementSequence) {
            fail("WITNESS_AUTHORITY_HIGHWATER_STALE_RESTORE");
          }
          if (current.statementSequence === trusted.statementSequence &&
              current.checkpointHash !== trusted.checkpointHash) {
            fail("WITNESS_AUTHORITY_HIGHWATER_EQUIVOCATION");
          }
        }
      }
      return stored;
    },

    // Atomically advance a subset of authorities. Every included update must be strictly
    // above the expected sequence, bind the pinned key and version, and carry a payload hash.
    async commit(input) {
      const request = readOwnDataProperties(
        input, ["expected", "updates"], [], "WITNESS_AUTHORITY_HIGHWATER_REQUEST_INVALID",
      );
      const expected = validateState(request.expected, pinned);
      const updates = clonePlainData(request.updates, {
        code: "WITNESS_AUTHORITY_HIGHWATER_UPDATE_INVALID",
      });
      if (!Array.isArray(updates) || updates.length < 1 || updates.length > 4) {
        fail("WITNESS_AUTHORITY_HIGHWATER_UPDATE_INVALID");
      }
      const seen = new Set();
      const nextRecords = {};
      for (const id of pinned.authorityIds) nextRecords[id] = expected.records[id];
      for (const update of updates) {
        if (!exactKeys(update, RECORD_KEYS)) {
          fail("WITNESS_AUTHORITY_HIGHWATER_UPDATE_INVALID");
        }
        const id = update.authorityId;
        if (typeof id !== "string" || !pinned.byId.has(id)) {
          fail("WITNESS_AUTHORITY_HIGHWATER_UNKNOWN_AUTHORITY");
        }
        if (seen.has(id)) fail("WITNESS_AUTHORITY_HIGHWATER_DUPLICATE_AUTHORITY");
        seen.add(id);
        if (update.authoritySetVersion !== pinned.version) {
          fail("WITNESS_AUTHORITY_HIGHWATER_VERSION_MISMATCH");
        }
        if (update.authorityKeyId !== pinned.byId.get(id).keyId) {
          fail("WITNESS_AUTHORITY_HIGHWATER_KEY_MISMATCH");
        }
        if (!Number.isSafeInteger(update.statementSequence) || update.statementSequence < 1) {
          fail("WITNESS_AUTHORITY_HIGHWATER_UPDATE_INVALID");
        }
        if (typeof update.checkpointHash !== "string" || !HASH.test(update.checkpointHash)) {
          fail("WITNESS_AUTHORITY_HIGHWATER_UPDATE_INVALID");
        }
        const current = expected.records[id];
        if (update.statementSequence < current.statementSequence) {
          fail("WITNESS_AUTHORITY_HIGHWATER_ROLLBACK");
        }
        if (update.statementSequence === current.statementSequence) {
          if (update.checkpointHash !== current.checkpointHash) {
            fail("WITNESS_AUTHORITY_HIGHWATER_EQUIVOCATION");
          }
          fail("WITNESS_AUTHORITY_HIGHWATER_REPLAY");
        }
        nextRecords[id] = Object.freeze({
          authorityId: id,
          authorityKeyId: pinned.byId.get(id).keyId,
          authoritySetVersion: pinned.version,
          statementSequence: update.statementSequence,
          checkpointHash: update.checkpointHash,
        });
      }
      const next = Object.freeze({
        protocol: PROTOCOL,
        authoritySetVersion: pinned.version,
        records: Object.freeze(nextRecords),
      });
      return compareAndSet(expected, next);
    },
  });
}
