// B131 — Bounded generation sets for durable JSON stores.
//
// Each generation file carries one JSON header line with the payload schema,
// version and SHA-256 of the exact payload bytes. A truncated or damaged
// generation is detected from the header and hash before any JSON parse.
// Rotation keeps `<name>.bak` as the newest previous state, then `.bak.1`,
// `.bak.2`, ... up to the configured retention bound.
//
// Active store files keep their existing on-disk format. Generations are
// envelopes that recovery unwraps and writes through atomic-store-file.js.
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import {
  atomicWriteFile,
  atomicWriteHighWater,
  sha256Hex,
} from "./atomic-store-file.js";

export const STORE_GENERATION_FORMAT = "snn-store-generation-v1";
export const STORE_GENERATION_DEFAULTS = Object.freeze({
  maxGenerations: 3,
  maxHeaderBytes: 64 * 1024,
});
export const MAX_GENERATIONS_LIMIT = 8;
const HASH_64 = /^[0-9a-f]{64}$/;
const SAFE_FILE = /^[A-Za-z0-9._-]{1,128}$/;

function validGenerationConfig({ schema, version }) {
  if (typeof schema !== "string" || schema.length === 0 || schema.length > 128) {
    throw new Error("STORE_GENERATION_SCHEMA_INVALID");
  }
  if (!Number.isSafeInteger(version) || version < 0) {
    throw new Error("STORE_GENERATION_VERSION_INVALID");
  }
}

function normalizeMaxGenerations(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_GENERATIONS_LIMIT) {
    throw new Error("STORE_GENERATION_RETENTION_INVALID");
  }
  return value;
}

function clockMs(now) {
  const value = typeof now === "function" ? now() : now;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("STORE_GENERATION_TIME_INVALID");
  }
  return value;
}

export function generationPaths(storePath, maxGenerations = STORE_GENERATION_DEFAULTS.maxGenerations) {
  const limit = normalizeMaxGenerations(maxGenerations);
  const paths = [`${storePath}.bak`];
  for (let i = 1; i < limit; i += 1) paths.push(`${storePath}.bak.${i}`);
  return paths;
}

// Header line followed by the exact payload bytes and optional companion
// payloads (for stores that carry a high-water sidecar).
export function encodeGeneration({
  payload,
  schema,
  version,
  createdAt,
  companions = [],
}) {
  validGenerationConfig({ schema, version });
  const created = Number.isSafeInteger(createdAt) && createdAt >= 0 ? createdAt : 0;
  const payloadBuffer = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  if (!Array.isArray(companions)) throw new Error("STORE_GENERATION_COMPANION_INVALID");
  const companionBuffers = [];
  for (const companion of companions) {
    if (!companion || typeof companion !== "object" || Array.isArray(companion)) {
      throw new Error("STORE_GENERATION_COMPANION_INVALID");
    }
    const file = companion.file;
    if (typeof file !== "string" || !SAFE_FILE.test(file) || basename(file) !== file) {
      throw new Error("STORE_GENERATION_COMPANION_INVALID");
    }
    const buffer = Buffer.isBuffer(companion.payload)
      ? companion.payload
      : Buffer.from(String(companion.payload), "utf8");
    companionBuffers.push({ file, buffer, sha256: sha256Hex(buffer) });
  }
  const header = {
    format: STORE_GENERATION_FORMAT,
    schema,
    version,
    createdAt: created,
    payload: { sha256: sha256Hex(payloadBuffer), length: payloadBuffer.length },
    companions: companionBuffers.map((entry) => ({
      file: entry.file,
      sha256: entry.sha256,
      length: entry.buffer.length,
    })),
  };
  const headerLine = Buffer.from(`${JSON.stringify(header)}\n`, "utf8");
  return Buffer.concat([
    headerLine,
    payloadBuffer,
    ...companionBuffers.map((entry) => entry.buffer),
  ]);
}

// Decodes and verifies a generation file. Returns a classification instead of
// throwing so recovery can skip a bad generation and try the next one.
export function decodeGeneration(input, {
  maxBytes,
  maxHeaderBytes = STORE_GENERATION_DEFAULTS.maxHeaderBytes,
} = {}) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(String(input), "utf8");
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    return { ok: false, reason: "corrupt" };
  }
  if (buffer.length > maxBytes) return { ok: false, reason: "corrupt" };
  const newline = buffer.indexOf(0x0a);
  if (newline < 0 || newline > maxHeaderBytes) return { ok: false, reason: "truncated" };
  let header;
  try {
    header = JSON.parse(buffer.subarray(0, newline).toString("utf8"));
  } catch {
    return { ok: false, reason: "corrupt" };
  }
  const headerKeys = "companions|createdAt|format|payload|schema|version";
  if (header === null || typeof header !== "object" || Array.isArray(header) ||
      Object.keys(header).sort().join("|") !== headerKeys ||
      header.format !== STORE_GENERATION_FORMAT ||
      typeof header.schema !== "string" || header.schema.length === 0 ||
      !Number.isSafeInteger(header.version) || header.version < 0 ||
      !Number.isSafeInteger(header.createdAt) || header.createdAt < 0 ||
      header.payload === null || typeof header.payload !== "object" ||
      typeof header.payload.sha256 !== "string" || !HASH_64.test(header.payload.sha256) ||
      !Number.isSafeInteger(header.payload.length) || header.payload.length < 0 ||
      !Array.isArray(header.companions)) {
    return { ok: false, reason: "corrupt" };
  }
  const headerLength = newline + 1;
  let expected = headerLength + header.payload.length;
  const companionSpecs = [];
  for (const companion of header.companions) {
    if (!companion || typeof companion !== "object" ||
        Object.keys(companion).sort().join("|") !== "file|length|sha256" ||
        typeof companion.file !== "string" || !SAFE_FILE.test(companion.file) ||
        typeof companion.sha256 !== "string" || !HASH_64.test(companion.sha256) ||
        !Number.isSafeInteger(companion.length) || companion.length < 0) {
      return { ok: false, reason: "corrupt" };
    }
    if (companionSpecs.some((entry) => entry.file === companion.file)) {
      return { ok: false, reason: "corrupt" };
    }
    companionSpecs.push(companion);
    expected += companion.length;
  }
  if (expected > maxBytes) return { ok: false, reason: "corrupt" };
  if (buffer.length < expected) return { ok: false, reason: "truncated" };
  if (buffer.length > expected) return { ok: false, reason: "corrupt" };
  const payload = buffer.subarray(headerLength, headerLength + header.payload.length);
  if (sha256Hex(payload) !== header.payload.sha256) return { ok: false, reason: "truncated" };
  const companions = new Map();
  let offset = headerLength + header.payload.length;
  for (const spec of companionSpecs) {
    const bytes = buffer.subarray(offset, offset + spec.length);
    if (sha256Hex(bytes) !== spec.sha256) return { ok: false, reason: "truncated" };
    companions.set(spec.file, bytes);
    offset += spec.length;
  }
  return {
    ok: true,
    header: Object.freeze({
      format: header.format,
      schema: header.schema,
      version: header.version,
      createdAt: header.createdAt,
    }),
    payload,
    payloadText: payload.toString("utf8"),
    companions,
  };
}

function readRegularBuffer(path, maxBytes) {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("STORE_GENERATION_FILE_UNSAFE");
  if (stat.size > maxBytes) throw new Error("STORE_GENERATION_TOO_LARGE");
  return readFileSync(path);
}

// Records a previous active payload as the newest generation and rotates the
// older ones. Every write is atomic and the bound is enforced.
export function recordGeneration(storePath, previousPayload, {
  schema,
  version,
  now = () => Date.now(),
  maxGenerations = STORE_GENERATION_DEFAULTS.maxGenerations,
  companions = [],
  mode = 0o600,
} = {}) {
  validGenerationConfig({ schema, version });
  const limit = normalizeMaxGenerations(maxGenerations);
  if (previousPayload === null || previousPayload === undefined) {
    return { recorded: false, path: null };
  }
  const paths = generationPaths(storePath, limit);
  const encoded = encodeGeneration({
    payload: previousPayload,
    schema,
    version,
    createdAt: clockMs(now),
    companions: Array.isArray(companions)
      ? companions.map((entry) => ({ file: basename(entry.path ?? entry.file), payload: entry.payload }))
      : [],
  });
  const maxGenerationBytes = Buffer.byteLength(encoded) + 1024 * 1024;
  for (let i = paths.length - 1; i >= 1; i -= 1) {
    if (!existsSync(paths[i - 1])) continue;
    const bytes = readRegularBuffer(paths[i - 1], maxGenerationBytes);
    if (bytes === null) continue;
    atomicWriteFile(paths[i], bytes, { mode });
  }
  atomicWriteFile(paths[0], encoded, { mode });
  return { recorded: true, path: paths[0] };
}

// Builds save hooks for stores that write a main file plus a high-water
// sidecar through injected atomic write functions. When both writes succeed,
// the previous pair is recorded as the newest generation.
export function createGenerationStoreWriters({
  path,
  schema,
  version,
  companionPaths = [],
  now = () => Date.now(),
  maxGenerations = STORE_GENERATION_DEFAULTS.maxGenerations,
  maxStoreBytes = 64 * 1024 * 1024,
} = {}) {
  validGenerationConfig({ schema, version });
  if (typeof path !== "string" || path.length === 0) throw new Error("STORE_GENERATION_PATH_INVALID");
  normalizeMaxGenerations(maxGenerations);
  const main = resolve(path);
  const companions = (Array.isArray(companionPaths) ? companionPaths : []).map((entry) => resolve(entry));
  if (companions.length > 1) throw new Error("STORE_GENERATION_COMPANION_INVALID");
  let pending = null;

  const readMaybe = (filePath, bound) => {
    try {
      if (!existsSync(filePath)) return null;
      const stat = lstatSync(filePath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > bound) return null;
      return readFileSync(filePath);
    } catch {
      return null;
    }
  };

  const capture = () => {
    const payload = readMaybe(main, maxStoreBytes);
    const previousCompanions = companions.map((filePath) => ({
      path: filePath,
      file: basename(filePath),
      payload: readMaybe(filePath, 64 * 1024),
    }));
    return { payload, companions: previousCompanions };
  };

  const atomicWrite = (filePath, data, options = {}) => {
    if (resolve(filePath) !== main) return atomicWriteFile(filePath, data, options);
    pending = capture();
    return atomicWriteFile(filePath, data, options);
  };

  const atomicWriteAnchor = (anchorPath, document) => {
    const result = atomicWriteHighWater(anchorPath, document);
    if (companions.length === 1 && resolve(anchorPath) === companions[0] && pending !== null) {
      const previous = pending;
      pending = null;
      if (previous.payload !== null && previous.companions.every((entry) => entry.payload !== null)) {
        recordGeneration(path, previous.payload, {
          schema,
          version,
          now,
          maxGenerations,
          companions: previous.companions.map((entry) => ({ file: entry.file, payload: entry.payload })),
        });
      }
    }
    return result;
  };

  return { atomicWrite, atomicWriteAnchor };
}

export default {
  STORE_GENERATION_FORMAT,
  STORE_GENERATION_DEFAULTS,
  MAX_GENERATIONS_LIMIT,
  generationPaths,
  encodeGeneration,
  decodeGeneration,
  recordGeneration,
  createGenerationStoreWriters,
};
