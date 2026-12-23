// Durable high-water store for witness/epoch fencing per validator.
//
// Stores the highest witnessed epoch for each validator and rejects any attempt
// to record or accept a lower epoch. Writes are atomic (temp file + rename) and
// fsynced so a restart cannot observe a partially written record.
import fs from "node:fs";
import { join, resolve, dirname } from "node:path";

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

function coded(code, cause) {
  const error = new Error(code);
  error.code = code;
  if (cause) error.cause = cause;
  return error;
}

function isSafeEpoch(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validateValidatorId(value) {
  if (typeof value !== "string" || value.length < 1 || value.length > 256) {
    throw coded("WITNESS_HIGHWATER_INVALID_VALIDATOR");
  }
  return value;
}

function readJsonFile(path) {
  let text;
  try {
    text = fs.readFileSync(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw coded("WITNESS_HIGHWATER_READ_FAILED", error);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw coded("WITNESS_HIGHWATER_CORRUPT", error);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
      !parsed.records || typeof parsed.records !== "object" || Array.isArray(parsed.records)) {
    throw coded("WITNESS_HIGHWATER_CORRUPT");
  }
  const records = {};
  for (const [key, value] of Object.entries(parsed.records)) {
    validateValidatorId(key);
    if (!isSafeEpoch(value)) throw coded("WITNESS_HIGHWATER_CORRUPT");
    records[key] = value;
  }
  return records;
}

function fsyncFile(fd) {
  try { fs.fsyncSync(fd); } catch { /* best effort */ }
}

function fsyncDir(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, fs.constants.O_RDONLY);
    fs.fsyncSync(fd);
  } catch { /* best effort */ }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

export class WitnessHighWaterStore {
  constructor(options = {}) {
    let filePath = options.filePath ?? options.path ?? options.file;
    if (!filePath && (options.dataDir || options.dir)) {
      filePath = join(options.dataDir ?? options.dir, options.fileName ?? "witness-highwater.json");
    }
    if (typeof filePath !== "string" || filePath.length === 0) {
      throw coded("WITNESS_HIGHWATER_PATH_INVALID");
    }
    this.filePath = resolve(filePath);
    this.records = {};
    this.loaded = false;
    this.poisoned = false;
  }

  #ensureLoaded() {
    if (this.poisoned) throw coded("WITNESS_HIGHWATER_POISONED");
    if (!this.loaded) throw coded("WITNESS_HIGHWATER_NOT_LOADED");
  }

  initialize(options = {}) {
    if (this.poisoned) throw coded("WITNESS_HIGHWATER_POISONED");
    const createIfMissing = options?.createIfMissing === true;
    const existing = readJsonFile(this.filePath);
    if (existing === null) {
      if (!createIfMissing) throw coded("WITNESS_HIGHWATER_MISSING");
      try {
        const dir = dirname(this.filePath);
        fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
        const tmp = this.filePath + ".tmp";
        const fd = fs.openSync(tmp, "w", FILE_MODE);
        fs.writeSync(fd, JSON.stringify({ records: {} }, null, 2));
        fsyncFile(fd);
        fs.closeSync(fd);
        fs.renameSync(tmp, this.filePath);
        fsyncDir(dir);
      } catch (error) {
        this.poisoned = true;
        throw coded("WITNESS_HIGHWATER_DURABILITY_FAILED", error);
      }
      this.records = {};
      this.loaded = true;
      return this.snapshot();
    }
    this.records = existing;
    this.loaded = true;
    return this.snapshot();
  }

  load() {
    try {
      const existing = readJsonFile(this.filePath);
      if (existing === null) {
        this.records = {};
      } else {
        this.records = existing;
      }
      this.loaded = true;
      return this.snapshot();
    } catch (error) {
      this.poisoned = true;
      throw error;
    }
  }

  snapshot() {
    return { records: { ...this.records } };
  }

  get(validatorId) {
    this.#ensureLoaded();
    const id = validateValidatorId(validatorId);
    const value = this.records[id];
    return value === undefined ? null : value;
  }

  #persist() {
    try {
      const dir = dirname(this.filePath);
      fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
      const tmp = this.filePath + ".tmp";
      const fd = fs.openSync(tmp, "w", FILE_MODE);
      fs.writeSync(fd, JSON.stringify({ records: this.records }, null, 2));
      fsyncFile(fd);
      fs.closeSync(fd);
      fs.renameSync(tmp, this.filePath);
      fsyncDir(dir);
    } catch (error) {
      this.poisoned = true;
      throw coded("WITNESS_HIGHWATER_DURABILITY_FAILED", error);
    }
  }

  record(validatorId, epoch) {
    this.#ensureLoaded();
    const id = validateValidatorId(validatorId);
    if (!isSafeEpoch(epoch)) throw coded("WITNESS_HIGHWATER_INVALID_EPOCH");
    const current = this.records[id];
    if (current !== undefined && epoch < current) {
      throw coded("WITNESS_ROLLBACK");
    }
    if (current === undefined || epoch > current) {
      this.records[id] = epoch;
      this.#persist();
    }
    return this.records[id];
  }

  check(validatorId, epoch) {
    this.#ensureLoaded();
    const id = validateValidatorId(validatorId);
    if (!isSafeEpoch(epoch)) throw coded("WITNESS_HIGHWATER_INVALID_EPOCH");
    const current = this.records[id];
    if (current !== undefined && epoch < current) {
      throw coded("WITNESS_ROLLBACK");
    }
    return true;
  }

  // Aliases for convenience.
  observe(...args) { return this.record(...args); }
  set(...args) { return this.record(...args); }
  setHighWater(...args) { return this.record(...args); }
  update(...args) { return this.record(...args); }
  assertNotRolledBack(...args) { return this.check(...args); }
}

export function createWitnessHighWaterStore(options) {
  return new WitnessHighWaterStore(options);
}

// Common aliases for the same implementation.
export const WitnessHighwaterStore = WitnessHighWaterStore;
export const ValidatorWitnessHighWaterStore = WitnessHighWaterStore;
export const WitnessHighWater = WitnessHighWaterStore;

export default {
  WitnessHighWaterStore,
  createWitnessHighWaterStore,
};
