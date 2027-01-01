// B131 — Crash-consistent durable store recovery.
//
// A node runs StoreRecovery at startup (and an operator can run it through
// scripts/store-recovery.mjs). Every declared store is classified as ok,
// missing, corrupt/truncated, wrong schema or wrong version. A bad store file
// is quarantined to `<name>.corrupt-<timestamp>` (never overwritten) and
// replaced from the newest valid generation (`<name>.bak`, `.bak.1`, ...)
// written by store-generations.js through atomic-store-file.js.
//
// When no valid generation exists, the store fails closed with a typed error
// code. Stores declared `required: true` make the whole run fail closed so a
// node never silently starts with empty state for them.
import {
  copyFileSync,
  existsSync as existsPath,
  linkSync,
  mkdirSync,
  unlinkSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { atomicWriteFile, readRegularFileText } from "./atomic-store-file.js";
import { parseJsonWithoutDuplicateKeys } from "./strict-json.js";
import {
  decodeGeneration,
  generationPaths,
  STORE_GENERATION_DEFAULTS,
  MAX_GENERATIONS_LIMIT,
} from "./store-generations.js";

export class StoreRecoveryError extends Error {
  constructor(code, message = undefined, cause = undefined) {
    super(message ?? code);
    this.name = "StoreRecoveryError";
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

function fail(code, message = undefined, cause = undefined) {
  throw new StoreRecoveryError(code, message, cause);
}

export const STORE_RECOVERY_DEFAULTS = Object.freeze({
  maxStoreBytes: 64 * 1024 * 1024,
  maxGenerations: STORE_GENERATION_DEFAULTS.maxGenerations,
  maxHeaderBytes: STORE_GENERATION_DEFAULTS.maxHeaderBytes,
});

export const STORE_RECOVERY_CODES = Object.freeze({
  configInvalid: "STORE_RECOVERY_CONFIG_INVALID",
  noValidGeneration: "STORE_RECOVERY_NO_VALID_GENERATION",
  requiredMissing: "STORE_RECOVERY_REQUIRED_MISSING",
  schemaMismatch: "STORE_RECOVERY_SCHEMA_MISMATCH",
  versionMismatch: "STORE_RECOVERY_VERSION_MISMATCH",
  unsafeFile: "STORE_RECOVERY_UNSAFE_FILE",
  readFailed: "STORE_RECOVERY_READ_FAILED",
  writeFailed: "STORE_RECOVERY_WRITE_FAILED",
  quarantineFailed: "STORE_RECOVERY_QUARANTINE_FAILED",
  restoreDisabled: "STORE_RECOVERY_RESTORE_DISABLED",
});

const SAFE_FILE = /^[A-Za-z0-9._-]{1,128}$/;
const HASH_64 = /^[0-9a-f]{64}$/;
const MAX_COMPANION_BYTES = 64 * 1024;

function validInteger(value, min, max = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

function normalizeConfig(options = {}) {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    fail(STORE_RECOVERY_CODES.configInvalid, "Options must be an object.");
  }
  const dataDir = options.dataDir ?? options.dir;
  if (typeof dataDir !== "string" || dataDir.length === 0) {
    fail(STORE_RECOVERY_CODES.configInvalid, "dataDir must be a non-empty path.");
  }
  const now = options.now ?? (() => Date.now());
  if (typeof now !== "function") fail(STORE_RECOVERY_CODES.configInvalid, "now must be a function.");
  const maxStoreBytes = options.maxStoreBytes ?? STORE_RECOVERY_DEFAULTS.maxStoreBytes;
  if (!validInteger(maxStoreBytes, 1024, 1024 * 1024 * 1024)) {
    fail(STORE_RECOVERY_CODES.configInvalid, "maxStoreBytes is out of range.");
  }
  const maxGenerations = options.maxGenerations ?? STORE_RECOVERY_DEFAULTS.maxGenerations;
  if (!validInteger(maxGenerations, 1, MAX_GENERATIONS_LIMIT)) {
    fail(STORE_RECOVERY_CODES.configInvalid, "maxGenerations is out of range.");
  }
  const maxHeaderBytes = options.maxHeaderBytes ?? STORE_RECOVERY_DEFAULTS.maxHeaderBytes;
  if (!validInteger(maxHeaderBytes, 128, 1024 * 1024)) {
    fail(STORE_RECOVERY_CODES.configInvalid, "maxHeaderBytes is out of range.");
  }
  const dryRun = options.dryRun ?? false;
  if (typeof dryRun !== "boolean") fail(STORE_RECOVERY_CODES.configInvalid, "dryRun must be a boolean.");
  const deferToLoader = options.deferToLoader ?? false;
  if (typeof deferToLoader !== "boolean") {
    fail(STORE_RECOVERY_CODES.configInvalid, "deferToLoader must be a boolean.");
  }
  const quarantineDir = options.quarantineDir ?? null;
  if (quarantineDir !== null && (typeof quarantineDir !== "string" || quarantineDir.length === 0)) {
    fail(STORE_RECOVERY_CODES.configInvalid, "quarantineDir must be a non-empty path.");
  }
  return {
    dataDir: resolve(dataDir),
    quarantineDir: quarantineDir === null ? null : resolve(quarantineDir),
    now,
    maxStoreBytes,
    maxGenerations,
    maxHeaderBytes,
    dryRun,
    deferToLoader,
  };
}

function normalizeDefinition(name, raw, config) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    fail(STORE_RECOVERY_CODES.configInvalid, `Store definition ${name} must be an object.`);
  }
  const file = raw.file ?? name;
  if (typeof file !== "string" || !SAFE_FILE.test(file) || basename(file) !== file) {
    fail(STORE_RECOVERY_CODES.configInvalid, `Store file name is invalid: ${String(file)}`);
  }
  if (typeof raw.schema !== "string" || raw.schema.length === 0 || raw.schema.length > 128) {
    fail(STORE_RECOVERY_CODES.configInvalid, `Store schema id is invalid: ${name}`);
  }
  if (!validInteger(raw.version, 0)) {
    fail(STORE_RECOVERY_CODES.configInvalid, `Store version is invalid: ${name}`);
  }
  if (typeof raw.validator !== "function") {
    fail(STORE_RECOVERY_CODES.configInvalid, `Store validator is missing: ${name}`);
  }
  const required = raw.required ?? false;
  if (typeof required !== "boolean") {
    fail(STORE_RECOVERY_CODES.configInvalid, `Store required flag is invalid: ${name}`);
  }
  // Stores whose own rollback guarantees require a refusal instead of a
  // restore set this to false (the mempool and the tx logs do).
  const restoreFromGeneration = raw.restoreFromGeneration ?? true;
  if (typeof restoreFromGeneration !== "boolean") {
    fail(STORE_RECOVERY_CODES.configInvalid, `Store restoreFromGeneration flag is invalid: ${name}`);
  }
  const schemaField = raw.schemaField === undefined ? "schema" : raw.schemaField;
  const versionField = raw.versionField === undefined ? "version" : raw.versionField;
  if (schemaField !== null && (typeof schemaField !== "string" || schemaField.length === 0)) {
    fail(STORE_RECOVERY_CODES.configInvalid, `Store schemaField is invalid: ${name}`);
  }
  if (versionField !== null && (typeof versionField !== "string" || versionField.length === 0)) {
    fail(STORE_RECOVERY_CODES.configInvalid, `Store versionField is invalid: ${name}`);
  }
  let maxBytes = raw.maxBytes ?? config.maxStoreBytes;
  if (!validInteger(maxBytes, 1)) {
    fail(STORE_RECOVERY_CODES.configInvalid, `Store maxBytes is invalid: ${name}`);
  }
  maxBytes = Math.min(maxBytes, config.maxStoreBytes);
  const companions = raw.companions ?? [];
  if (!Array.isArray(companions)) {
    fail(STORE_RECOVERY_CODES.configInvalid, `Store companions must be an array: ${name}`);
  }
  const normalizedCompanions = companions.map((entry) => {
    if (typeof entry !== "string" || !SAFE_FILE.test(entry) || basename(entry) !== entry) {
      fail(STORE_RECOVERY_CODES.configInvalid, `Store companion name is invalid: ${name}`);
    }
    return entry;
  });
  if (new Set(normalizedCompanions).size !== normalizedCompanions.length) {
    fail(STORE_RECOVERY_CODES.configInvalid, `Store companion names must be unique: ${name}`);
  }
  return {
    name,
    file,
    path: join(config.dataDir, file),
    schema: raw.schema,
    version: raw.version,
    schemaField,
    versionField,
    validator: raw.validator,
    required,
    restoreFromGeneration,
    maxBytes,
    companions: normalizedCompanions,
  };
}

function normalizeStores(stores, config) {
  const definitions = [];
  if (stores instanceof Map) {
    for (const [name, raw] of stores) definitions.push(normalizeDefinition(name, raw, config));
  } else if (Array.isArray(stores)) {
    stores.forEach((raw, index) => {
      const name = raw && typeof raw === "object" ? (raw.name ?? raw.file ?? `store-${index}`) : `store-${index}`;
      definitions.push(normalizeDefinition(name, raw, config));
    });
  } else if (stores !== null && typeof stores === "object") {
    for (const [name, raw] of Object.entries(stores)) definitions.push(normalizeDefinition(name, raw, config));
  } else {
    fail(STORE_RECOVERY_CODES.configInvalid, "stores must be a map, array or object.");
  }
  const files = new Set();
  const names = new Set();
  for (const def of definitions) {
    if (names.has(def.name)) fail(STORE_RECOVERY_CODES.configInvalid, `Duplicate store name: ${def.name}`);
    if (files.has(def.file)) fail(STORE_RECOVERY_CODES.configInvalid, `Duplicate store file: ${def.file}`);
    names.add(def.name);
    files.add(def.file);
  }
  return definitions;
}

function classifyParse(text, def) {
  let document;
  try {
    document = parseJsonWithoutDuplicateKeys(text);
  } catch (error) {
    const message = String(error?.message ?? "");
    const truncated = text.trim().length === 0 || /unexpected end|end of json|unterminated/i.test(message);
    return { classification: truncated ? "truncated" : "corrupt", document: null };
  }
  if (document === null || typeof document !== "object" || Array.isArray(document)) {
    return { classification: "corrupt", document: null };
  }
  if (def.schemaField !== null && document[def.schemaField] !== def.schema) {
    return { classification: "wrong_schema", document: null };
  }
  if (def.versionField !== null && document[def.versionField] !== def.version) {
    return { classification: "wrong_version", document: null };
  }
  try {
    if (def.validator(document) !== true) return { classification: "corrupt", document: null };
  } catch {
    return { classification: "corrupt", document: null };
  }
  return { classification: "ok", document };
}

function readMaybe(path, maxBytes) {
  try {
    return readRegularFileText(path, {
      maxBytes,
      tooLargeCode: "TOO_LARGE",
      unsafeCode: "UNSAFE",
      readCode: "READ_FAILED",
    });
  } catch {
    return null;
  }
}

function findNewestGeneration(def, config) {
  const paths = generationPaths(def.path, config.maxGenerations);
  const maxGenerationBytes = def.maxBytes + config.maxHeaderBytes + def.companions.length * MAX_COMPANION_BYTES + 4096;
  for (const genPath of paths) {
    const text = readMaybe(genPath, maxGenerationBytes);
    if (text === null) continue;
    const decoded = decodeGeneration(Buffer.from(text, "utf8"), {
      maxBytes: maxGenerationBytes,
      maxHeaderBytes: config.maxHeaderBytes,
    });
    // Only generation envelopes are restored here. Pre-B131 plain JSON
    // backups stay the business of each store's own loader.
    if (!decoded.ok) continue;
    if (decoded.header.schema !== def.schema || decoded.header.version !== def.version) continue;
    if (def.companions.some((companion) => !decoded.companions.has(companion))) continue;
    const classified = classifyParse(decoded.payloadText, def);
    if (classified.classification !== "ok") continue;
    return {
      path: genPath,
      payload: decoded.payload,
      payloadText: decoded.payloadText,
      companions: def.companions.map((companion) => ({
        file: companion,
        payload: decoded.companions.get(companion),
      })),
    };
  }
  return null;
}

function moveWithoutOverwrite(source, destination) {
  linkSync(source, destination);
  unlinkSync(source);
}

function quarantineFile(sourcePath, quarantineDir, fileName, nowMs) {
  mkdirSync(quarantineDir, { recursive: true });
  // ':' and '.' are not portable in Windows file names, so the timestamp
  // suffix uses '-' only.
  const iso = new Date(nowMs).toISOString().replace(/[:.]/g, "-");
  let attempt = 0;
  for (;;) {
    const suffix = attempt === 0 ? "" : `-${attempt}`;
    const destination = join(quarantineDir, `${fileName}.corrupt-${iso}${suffix}`);
    try {
      try {
        moveWithoutOverwrite(sourcePath, destination);
      } catch (error) {
        if (error?.code === "EEXIST") {
          attempt += 1;
          continue;
        }
        if (error?.code === "EXDEV" || error?.code === "EPERM" || error?.code === "ENOTSUP") {
          copyFileSync(sourcePath, destination, 1 /* COPYFILE_EXCL */);
          unlinkSync(sourcePath);
        } else {
          throw error;
        }
      }
      return destination;
    } catch (error) {
      if (error?.code === "EEXIST") {
        attempt += 1;
        continue;
      }
      const wrapped = new StoreRecoveryError(
        STORE_RECOVERY_CODES.quarantineFailed,
        "Store quarantine failed.",
        error,
      );
      throw wrapped;
    }
  }
}

function summaryOf(stores) {
  const summary = {
    total: stores.length,
    ok: 0,
    missing: 0,
    recovered: 0,
    unrecoverable: 0,
    deferred: 0,
    requiredFailed: 0,
    quarantined: 0,
  };
  for (const entry of stores) {
    if (Object.hasOwn(summary, entry.status)) summary[entry.status] += 1;
    if (entry.quarantinePath !== null) summary.quarantined += 1;
    if (entry.status === "unrecoverable" && entry.required) summary.requiredFailed += 1;
  }
  return summary;
}

// A store declared `deferToLoader` keeps its own fail-closed loader as the
// authority on corruption. Recovery only takes over when it can restore a
// verified generation, and otherwise leaves the file untouched and reports the
// condition, so the loader still raises its stable legacy error code.
function deferredEntry(entry, def, reasonCode) {
  entry.status = "deferred";
  entry.action = "defer";
  entry.errorCode = null;
  entry.recoveryReason = reasonCode;
  entry.loaderOwned = true;
  entry.required = def.required;
  return entry;
}

export class StoreRecovery {
  #config;
  #stores;

  constructor(options = {}) {
    const config = normalizeConfig(options);
    this.#config = config;
    this.#stores = normalizeStores(options.stores, config);
  }

  get dataDir() { return this.#config.dataDir; }
  get quarantineDir() { return this.#config.quarantineDir ?? this.#config.dataDir; }
  get maxStoreBytes() { return this.#config.maxStoreBytes; }
  get maxGenerations() { return this.#config.maxGenerations; }
  get dryRun() { return this.#config.dryRun; }
  get deferToLoader() { return this.#config.deferToLoader; }
  get storeNames() { return this.#stores.map((def) => def.name); }

  #nowMs() {
    const value = this.#config.now();
    if (!Number.isSafeInteger(value) || value < 0) {
      fail(STORE_RECOVERY_CODES.configInvalid, "Injected clock returned an invalid time.");
    }
    return value;
  }

  #recoverStore(def) {
    const entry = {
      store: def.name,
      status: "ok",
      action: "none",
      classification: "ok",
      quarantinePath: null,
      restoredFrom: null,
      errorCode: null,
      required: def.required,
    };
    let activeText = null;
    try {
      activeText = readRegularFileText(def.path, {
        maxBytes: def.maxBytes,
        tooLargeCode: STORE_RECOVERY_CODES.readFailed,
        unsafeCode: STORE_RECOVERY_CODES.unsafeFile,
        readCode: STORE_RECOVERY_CODES.readFailed,
      });
    } catch (error) {
      entry.classification = "corrupt";
      const code = error?.code === STORE_RECOVERY_CODES.unsafeFile
        ? STORE_RECOVERY_CODES.unsafeFile
        : STORE_RECOVERY_CODES.readFailed;
      // A store whose own loader already fails closed keeps its stable error
      // code: recovery must not move or replace the file it has to inspect.
      if (this.#config.deferToLoader && def.required) return deferredEntry(entry, def, code);
      return this.#unrecoverable(def, entry, code, false);
    }
    if (activeText === null) {
      if (def.required) {
        entry.status = "unrecoverable";
        entry.action = "fail";
        entry.classification = "missing";
        entry.errorCode = STORE_RECOVERY_CODES.requiredMissing;
        return entry;
      }
      entry.status = "missing";
      entry.action = "none";
      entry.classification = "missing";
      return entry;
    }
    const classified = classifyParse(activeText, def);
    entry.classification = classified.classification;
    if (classified.classification === "ok") return entry;

    const generation = def.restoreFromGeneration ? findNewestGeneration(def, this.#config) : null;
    if (generation === null) {
      if (this.#config.deferToLoader && def.required) {
        const reason = def.restoreFromGeneration
          ? STORE_RECOVERY_CODES.noValidGeneration
          : STORE_RECOVERY_CODES.restoreDisabled;
        return deferredEntry(entry, def, reason);
      }
      const code = classified.classification === "wrong_schema"
        ? STORE_RECOVERY_CODES.schemaMismatch
        : classified.classification === "wrong_version"
          ? STORE_RECOVERY_CODES.versionMismatch
          : STORE_RECOVERY_CODES.noValidGeneration;
      return this.#unrecoverable(def, entry, code, true);
    }

    const nowMs = this.#nowMs();
    if (this.#config.dryRun) {
      entry.status = "recovered";
      entry.action = "restore";
      entry.restoredFrom = generation.path;
      return entry;
    }
    try {
      entry.quarantinePath = quarantineFile(def.path, this.quarantineDir, def.file, nowMs);
    } catch (error) {
      entry.status = "unrecoverable";
      entry.action = "fail";
      entry.errorCode = error?.code ?? STORE_RECOVERY_CODES.quarantineFailed;
      return entry;
    }
    try {
      atomicWriteFile(def.path, generation.payload, { mode: 0o600 });
      for (const companion of generation.companions) {
        atomicWriteFile(join(this.#config.dataDir, companion.file), companion.payload, { mode: 0o600 });
      }
    } catch (error) {
      entry.status = "unrecoverable";
      entry.action = "quarantine";
      entry.errorCode = STORE_RECOVERY_CODES.writeFailed;
      entry.errorCause = error;
      return entry;
    }
    entry.status = "recovered";
    entry.action = "restore";
    entry.restoredFrom = generation.path;
    return entry;
  }

  #unrecoverable(def, entry, errorCode, hasBadFile) {
    entry.status = "unrecoverable";
    entry.errorCode = errorCode;
    entry.action = hasBadFile && errorCode !== STORE_RECOVERY_CODES.unsafeFile ? "quarantine" : "fail";
    if (!hasBadFile || errorCode === STORE_RECOVERY_CODES.unsafeFile || this.#config.dryRun) return entry;
    try {
      entry.quarantinePath = quarantineFile(def.path, this.quarantineDir, def.file, this.#nowMs());
    } catch (error) {
      entry.action = "fail";
      entry.errorCode = error?.code ?? STORE_RECOVERY_CODES.quarantineFailed;
    }
    return entry;
  }

  // Runs recovery for every declared store and returns a structured report.
  // Does not throw for unrecoverable stores; inspect report.ok or call
  // recoverOrThrow() to fail closed with the typed error code.
  recover() {
    const generatedAt = this.#nowMs();
    const stores = this.#stores.map((def) => this.#recoverStore(def));
    const summary = summaryOf(stores);
    const ok = summary.requiredFailed === 0;
    return {
      ok,
      dryRun: this.#config.dryRun,
      dataDir: this.#config.dataDir,
      generatedAt,
      stores,
      summary,
    };
  }

  recoverOrThrow() {
    const report = this.recover();
    if (!report.ok) {
      const failed = report.stores.find((entry) => entry.status === "unrecoverable" && entry.required);
      const error = new StoreRecoveryError(
        failed?.errorCode ?? STORE_RECOVERY_CODES.noValidGeneration,
        `Store recovery failed closed for ${failed?.store ?? "a required store"}.`,
      );
      error.report = report;
      throw error;
    }
    return report;
  }
}

export function createStoreRecovery(options = {}) {
  return new StoreRecovery(options);
}

export function formatStoreRecoveryReport(report) {
  if (!report || !Array.isArray(report.stores)) return "store-recovery: ok=false stores=0";
  const s = report.summary ?? summaryOf(report.stores);
  const parts = report.stores.map((entry) => {
    let part = `${entry.store}=${entry.status}/${entry.action}`;
    if (entry.classification && entry.classification !== entry.status) part += ` ${entry.classification}`;
    if (entry.errorCode) part += ` code=${entry.errorCode}`;
    if (entry.recoveryReason) part += ` reason=${entry.recoveryReason}`;
    return part;
  });
  const line = `store-recovery: ok=${report.ok ? "true" : "false"} total=${s.total} recovered=${s.recovered} deferred=${s.deferred ?? 0} unrecoverable=${s.unrecoverable}` +
    (parts.length > 0 ? ` [${parts.join("; ")}]` : "");
  return line.length > 2048 ? `${line.slice(0, 2032)}...(truncated)` : line;
}

// Shared validator helpers for the node's durable JSON stores.
function plainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateChainDocument(document) {
  return plainObject(document) && Array.isArray(document.blocks) && document.blocks.length >= 1 &&
    document.blocks.every((block) => plainObject(block) && typeof block.hash === "string");
}

function validatePeerReputationDocument(document) {
  return plainObject(document) && document.schema === "snn-peer-reputation-v1" &&
    document.version === 1 && Array.isArray(document.entries);
}

function highWaterValidator(store) {
  return (document) => plainObject(document) &&
    document.version === 1 &&
    document.store === store &&
    typeof document.identity === "string" && document.identity.length > 0 &&
    Number.isSafeInteger(document.sequence) && document.sequence >= 0 &&
    Array.isArray(document.entries);
}

function validateFeeHoldsDocument(document) {
  return plainObject(document) && document.version === 1 && Array.isArray(document.holds);
}

// Node store declarations. A store is required only when its file already
// exists, so a fresh node still creates chain.json from genesis while an
// existing corrupt store with no valid generation fails startup closed.
export function nodeStoreDefinitions({ dataDir, exists = null } = {}) {
  if (typeof dataDir !== "string" || dataDir.length === 0) {
    fail(STORE_RECOVERY_CODES.configInvalid, "dataDir must be a non-empty path.");
  }
  const check = typeof exists === "function" ? exists : null;
  const present = (file) => {
    const path = join(resolve(dataDir), file);
    return check !== null ? check(path) === true : existsPath(path);
  };
  return [
    {
      name: "chain",
      file: "chain.json",
      schema: "snn-chain-json-v1",
      version: 1,
      schemaField: null,
      versionField: null,
      validator: validateChainDocument,
      required: present("chain.json"),
      restoreFromGeneration: true,
    },
    {
      name: "peer-reputation",
      file: "peer-reputation.json",
      schema: "snn-peer-reputation-v1",
      version: 1,
      validator: validatePeerReputationDocument,
      required: present("peer-reputation.json"),
      // A rolled-back file must be refused with its stable code here, so this
      // store is never silently restored to an older snapshot.
      restoreFromGeneration: false,
    },
    {
      name: "tx-transition-log",
      file: "tx-transitions.json",
      schema: "tx-transition-log",
      version: 1,
      schemaField: "store",
      versionField: "version",
      validator: highWaterValidator("tx-transition-log"),
      companions: ["tx-transitions.json.highwater.json"],
      required: present("tx-transitions.json"),
      // A rolled-back file must be refused with its stable code here, so this
      // store is never silently restored to an older snapshot.
      restoreFromGeneration: false,
    },
    {
      name: "tx-settlement-log",
      file: "tx-settlements.json",
      schema: "tx-settlement-log",
      version: 1,
      schemaField: "store",
      versionField: "version",
      validator: highWaterValidator("tx-settlement-log"),
      companions: ["tx-settlements.json.highwater.json"],
      required: present("tx-settlements.json"),
      // A rolled-back file must be refused with its stable code here, so this
      // store is never silently restored to an older snapshot.
      restoreFromGeneration: false,
    },
    {
      name: "mempool-store",
      file: "mempool.json",
      schema: "mempool-store",
      version: 1,
      schemaField: "store",
      versionField: "version",
      validator: highWaterValidator("mempool-store"),
      companions: ["mempool.json.highwater.json"],
      required: present("mempool.json"),
      // A rolled-back file must be refused with its stable code here, so this
      // store is never silently restored to an older snapshot.
      restoreFromGeneration: false,
    },
    {
      name: "fee-holds",
      file: "fee-holds.json",
      schema: "snn-fee-holds-v1",
      version: 1,
      schemaField: null,
      versionField: "version",
      validator: validateFeeHoldsDocument,
      required: present("fee-holds.json"),
      // A rolled-back file must be refused with its stable code here, so this
      // store is never silently restored to an older snapshot.
      restoreFromGeneration: false,
    },
  ];
}


export const STORE_RECOVERY_STATUSES = Object.freeze(["ok", "missing", "recovered", "deferred", "unrecoverable"]);
export const STORE_RECOVERY_ACTIONS = Object.freeze(["none", "restore", "quarantine", "defer", "fail"]);

export default {
  StoreRecovery,
  StoreRecoveryError,
  createStoreRecovery,
  nodeStoreDefinitions,
  formatStoreRecoveryReport,
  STORE_RECOVERY_DEFAULTS,
  STORE_RECOVERY_CODES,
  STORE_RECOVERY_STATUSES,
  STORE_RECOVERY_ACTIONS,
};
