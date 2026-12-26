// Durable transaction transition log (Piece 17).
// The whole state snapshot is replaced with the Piece 16 atomic store helper and
// protected by an identity-bound high-water sidecar. A crash between the state
// rename and the sidecar rename is reconciled only by verifyHighWater() when the
// state is exactly one record ahead.
import {
  atomicWriteFile,
  atomicWriteHighWater,
  highWaterPath,
  loadHighWater,
  readRegularFileText,
  sha256Hex,
  verifyHighWater,
} from "./atomic-store-file.js";
import { parseJsonWithoutDuplicateKeys } from "./strict-json.js";
import { TX_STATES, assertTransitionAllowed } from "./tx-lifecycle.js";

const STORE = "tx-transition-log";
const VERSION = 1;
const MAX_BYTES = 16 * 1024 * 1024;
const HASH_64 = /^[0-9a-f]{64}$/;
const STATE_SET = new Set(TX_STATES);
const STATE_KEYS = ["from", "to", "txId", "reasonCode", "height", "blockHash", "at"];
const DOCUMENT_KEYS = ["version", "store", "identity", "sequence", "entries"];

const CODES = Object.freeze({
  highwaterMissing: "TX_LOG_SIDECAR_MISSING",
  highwaterCorrupt: "TX_LOG_SIDECAR_CORRUPT",
  highwaterTooLarge: "TX_LOG_SIDECAR_TOO_LARGE",
  identityMismatch: "TX_LOG_IDENTITY_MISMATCH",
  rollback: "TX_LOG_ROLLBACK",
  hashMismatch: "TX_LOG_HASH_MISMATCH",
  stateMissing: "TX_LOG_STATE_MISSING",
});

function fail(code, cause = undefined) {
  const error = new Error(code);
  error.code = code;
  if (cause !== undefined) error.cause = cause;
  return error;
}

function validateTransition(entry, previousState, { corrupt = false } = {}) {
  const bad = (code) => {
    if (corrupt) throw fail("TX_LOG_CORRUPT", null);
    throw fail(code);
  };
  if (entry === null || typeof entry !== "object" || Array.isArray(entry) ||
      Object.keys(entry).sort().join("|") !== [...STATE_KEYS, "seq"].sort().join("|")) {
    bad("TX_LOG_CORRUPT");
  }
  if (!Number.isSafeInteger(entry.seq) || entry.seq < 1) bad("TX_LOG_CORRUPT_SEQUENCE");
  if (typeof entry.txId !== "string" || !HASH_64.test(entry.txId)) bad("TX_LOG_CORRUPT");
  if (!STATE_SET.has(entry.to)) bad("TX_LOG_CORRUPT");
  if (entry.from !== null && !STATE_SET.has(entry.from)) bad("TX_LOG_CORRUPT");
  if (entry.from !== previousState) bad("TX_LOG_CORRUPT_SEQUENCE");
  if (entry.reasonCode !== null && (typeof entry.reasonCode !== "string" || entry.reasonCode.length === 0 || entry.reasonCode.length > 128)) {
    bad("TX_LOG_CORRUPT");
  }
  if (entry.height !== null && (!Number.isSafeInteger(entry.height) || entry.height < 0)) bad("TX_LOG_CORRUPT");
  if (entry.blockHash !== null && (typeof entry.blockHash !== "string" || !HASH_64.test(entry.blockHash))) bad("TX_LOG_CORRUPT");
  if (!Number.isSafeInteger(entry.at) || entry.at < 0) bad("TX_LOG_CORRUPT");
  try {
    assertTransitionAllowed(entry.from, entry.to);
  } catch (error) {
    if (corrupt) throw fail("TX_LOG_CORRUPT", error);
    throw fail(error.code, error);
  }
}

export class TxTransitionLog {
  #path;
  #sidecar;
  #identity;
  #entries = [];
  #txStates = new Map();
  #sequence = 0;
  #stateHash = null;
  #poisoned = null;
  #loaded = false;

  constructor(path, { identity }) {
    if (typeof identity !== "string" || identity.length === 0) throw fail("TX_LOG_IDENTITY_MISMATCH");
    this.#path = path;
    this.#sidecar = highWaterPath(path);
    this.#identity = identity;
  }

  get entries() {
    return this.#entries.map((entry) => ({ ...entry }));
  }

  get sequence() {
    return this.#sequence;
  }

  get stateHash() {
    return this.#stateHash;
  }

  #document(entries) {
    return { version: VERSION, store: STORE, identity: this.#identity, sequence: entries.length, entries };
  }

  load() {
    const text = readRegularFileText(this.#path, {
      maxBytes: MAX_BYTES,
      tooLargeCode: "TX_LOG_TOO_LARGE",
      unsafeCode: "TX_LOG_UNSAFE_FILE",
      readCode: "TX_LOG_READ_FAILED",
    });
    const anchor = loadHighWater(this.#sidecar, {
      store: STORE,
      identity: this.#identity,
      codes: CODES,
    });
    const stateExists = text !== null;
    const stateHash = stateExists ? sha256Hex(text) : null;
    const document = stateExists ? (() => {
      let parsed;
      try {
        parsed = parseJsonWithoutDuplicateKeys(text);
      } catch (error) {
        throw fail("TX_LOG_CORRUPT_JSON", error);
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) ||
          Object.keys(parsed).sort().join("|") !== [...DOCUMENT_KEYS].sort().join("|")) {
        throw fail("TX_LOG_CORRUPT");
      }
      return parsed;
    })() : null;
    if (document !== null) {
      if (document.version !== VERSION || document.store !== STORE || document.identity !== this.#identity) {
        if (document.identity !== this.#identity) throw fail("TX_LOG_IDENTITY_MISMATCH");
        throw fail("TX_LOG_CORRUPT");
      }
      if (!Array.isArray(document.entries) || document.sequence !== document.entries.length) {
        throw fail("TX_LOG_CORRUPT_SEQUENCE");
      }
    }
    const sequence = document === null ? 0 : document.sequence;
    const verdict = verifyHighWater({
      anchor,
      sequence,
      stateHash,
      codes: CODES,
      allowMissingEmpty: true,
      stateExists,
    });
    const entries = [];
    const txStates = new Map();
    if (document !== null) {
      for (const [index, entry] of document.entries.entries()) {
        if (entry === null || typeof entry !== "object") throw fail("TX_LOG_CORRUPT");
        const normalized = { ...entry, seq: entry.seq };
        const previous = txStates.get(normalized.txId) ?? null;
        validateTransition(normalized, previous, { corrupt: true });
        if (normalized.seq !== index + 1) throw fail("TX_LOG_CORRUPT_SEQUENCE");
        txStates.set(normalized.txId, normalized.to);
        entries.push(Object.freeze({ ...normalized }));
      }
    }
    if (verdict.needsAnchor) {
      try {
        atomicWriteHighWater(this.#sidecar, {
          store: STORE,
          identity: this.#identity,
          sequence,
          stateHash,
        });
      } catch (error) {
        throw fail("TX_LOG_SIDECAR_WRITE_FAILED", error);
      }
    }
    this.#entries = entries;
    this.#txStates = txStates;
    this.#sequence = sequence;
    this.#stateHash = stateHash;
    this.#loaded = true;
    return this;
  }

  #assertLoaded() {
    if (!this.#loaded) throw fail("TX_LOG_READ_FAILED");
    if (this.#poisoned !== null) throw fail("TX_LOG_POISONED", this.#poisoned);
  }

  #prepare(newEntries) {
    const prepared = [];
    const states = new Map(this.#txStates);
    let seq = this.#sequence;
    for (const raw of newEntries) {
      const entry = {
        seq: ++seq,
        txId: raw.txId,
        from: raw.from,
        to: raw.to,
        reasonCode: raw.reasonCode ?? null,
        height: raw.height ?? null,
        blockHash: raw.blockHash ?? null,
        at: raw.at,
      };
      const previous = states.get(entry.txId) ?? null;
      if (entry.from !== previous) throw fail("TX_TRANSITION_ILLEGAL");
      validateTransition(entry, previous);
      states.set(entry.txId, entry.to);
      prepared.push(entry);
    }
    return { prepared, states };
  }

  appendMany(newEntries) {
    this.#assertLoaded();
    if (!Array.isArray(newEntries) || newEntries.length === 0) return 0;
    const { prepared, states } = this.#prepare(newEntries);
    const entries = [...this.#entries, ...prepared];
    const text = JSON.stringify(this.#document(entries));
    const stateHash = sha256Hex(text);
    try {
      atomicWriteFile(this.#path, text, { mode: 0o600 });
    } catch (error) {
      throw fail("TX_LOG_WRITE_FAILED", error);
    }
    try {
      atomicWriteHighWater(this.#sidecar, {
        store: STORE,
        identity: this.#identity,
        sequence: entries.length,
        stateHash,
      });
    } catch (error) {
      this.#poisoned = error;
      throw fail("TX_LOG_SIDECAR_WRITE_FAILED", error);
    }
    this.#entries = entries.map((entry) => Object.freeze({ ...entry }));
    this.#txStates = states;
    this.#sequence = entries.length;
    this.#stateHash = stateHash;
    return prepared.length;
  }

  append(entry) {
    this.appendMany([entry]);
    return this.#sequence;
  }
}

export { CODES as TX_LOG_CODES, STORE as TX_TRANSITION_LOG_STORE };
