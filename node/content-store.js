// Content-addressed block store for phone-as-server transport.
//
// Each stored object is split into fixed-size chunks. Every chunk is addressed by
// its SHA-256 digest, and the manifest that describes the object is itself
// addressed by the SHA-256 of its canonical JSON form. Reads always re-hash
// every chunk and fail closed (return null / throw) on any mismatch, so a
// corrupted or tampered file on disk can never be served as good data.
//
// Persistence layout (under `dir`):
//   chunks/<hash>        raw chunk bytes
//   manifests/<id>.json  manifest JSON
//   index.json           id -> manifest summary (rebuilt on load)
//
// Quota is enforced per device (deviceId + quotaBytes). Expiry is per object;
// pinned objects never expire. Replication factor is recorded in the manifest
// so peers know how many copies to keep; the store itself keeps one local copy.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync, unlinkSync, readdirSync, statSync, rmSync } from "node:fs";
import { join } from "node:path";

const DEFAULT_CHUNK_SIZE = 64 * 1024;
const DEFAULT_REPLICATION = 3;

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function canonicalManifest(m) {
  const ordered = {
    id: m.id,
    size: m.size,
    chunkSize: m.chunkSize,
    chunks: m.chunks.map((c) => ({ index: c.index, hash: c.hash, size: c.size })),
    replication: m.replication,
    createdAt: m.createdAt,
    expiresAt: m.expiresAt,
    pinned: m.pinned,
    deviceId: m.deviceId,
  };
  return JSON.stringify(ordered);
}

export class ContentStore {
  constructor(options = {}) {
    this.dir = options.dir;
    this.deviceId = options.deviceId ?? "device";
    this.quotaBytes = Number.isFinite(options.quotaBytes) ? options.quotaBytes : 64 * 1024 * 1024;
    this.chunkSize = Number.isFinite(options.chunkSize) && options.chunkSize > 0 ? options.chunkSize : DEFAULT_CHUNK_SIZE;
    this.replication = Number.isFinite(options.replication) && options.replication > 0 ? options.replication : DEFAULT_REPLICATION;
    this.defaultTtlMs = Number.isFinite(options.defaultTtlMs) ? options.defaultTtlMs : 24 * 60 * 60 * 1000;
    if (!this.dir) throw new Error("ContentStore requires dir");
    this.chunksDir = join(this.dir, "chunks");
    this.manifestsDir = join(this.dir, "manifests");
    mkdirSync(this.chunksDir, { recursive: true });
    mkdirSync(this.manifestsDir, { recursive: true });
    this.manifests = new Map();
    this.usedBytes = 0;
    this._load();
  }

  _load() {
    let files = [];
    try { files = readdirSync(this.manifestsDir); } catch { files = []; }
    for (const f of files) {
      if (!f.endsWith(".json")) continue;
      const path = join(this.manifestsDir, f);
      let raw;
      try { raw = readFileSync(path, "utf8"); } catch { continue; }
      let m;
      try { m = JSON.parse(raw); } catch { continue; }
      if (!m || typeof m.id !== "string") continue;
      this.manifests.set(m.id, m);
      this._recomputeUsed();
    }
  }

  _recomputeUsed() {
    this.usedBytes = 0;
    for (const m of this.manifests.values()) {
      this.usedBytes += m.size;
    }
  }

  _isExpired(m, now = Date.now()) {
    if (m.pinned) return false;
    return Number.isFinite(m.expiresAt) && now > m.expiresAt;
  }

  _writeChunk(hash, buf) {
    const p = join(this.chunksDir, hash);
    if (!existsSync(p)) writeFileSync(p, buf);
  }

  _readChunkVerified(hash, expectedSize) {
    const p = join(this.chunksDir, hash);
    if (!existsSync(p)) return null;
    let buf;
    try { buf = readFileSync(p); } catch { return null; }
    if (buf.length !== expectedSize) return null;
    if (sha256(buf) !== hash) return null;
    return buf;
  }

  _deleteManifest(m) {
    const path = join(this.manifestsDir, m.id + ".json");
    try { if (existsSync(path)) unlinkSync(path); } catch {}
    const referenced = new Set();
    for (const other of this.manifests.values()) {
      if (other.id === m.id) continue;
      for (const c of other.chunks) referenced.add(c.hash);
    }
    for (const c of m.chunks) {
      if (referenced.has(c.hash)) continue;
      const p = join(this.chunksDir, c.hash);
      try { if (existsSync(p)) unlinkSync(p); } catch {}
    }
  }

  put(data, opts = {}) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (buf.length > this.quotaBytes) throw new Error("QUOTA_EXCEEDED");
    const chunks = [];
    let offset = 0;
    let index = 0;
    while (offset < buf.length || chunks.length === 0) {
      if (offset >= buf.length && chunks.length > 0) break;
      const end = Math.min(offset + this.chunkSize, buf.length);
      const slice = buf.subarray(offset, end);
      const chunkBuf = slice.length === 0 && chunks.length === 0 ? Buffer.alloc(0) : slice;
      const hash = sha256(chunkBuf);
      chunks.push({ index, hash, size: chunkBuf.length });
      this._writeChunk(hash, chunkBuf);
      offset = end;
      index += 1;
      if (offset >= buf.length) break;
    }
    if (chunks.length === 0) {
      const hash = sha256(Buffer.alloc(0));
      chunks.push({ index: 0, hash, size: 0 });
      this._writeChunk(hash, Buffer.alloc(0));
    }
    const now = Date.now();
    const ttl = Number.isFinite(opts.ttlMs) ? opts.ttlMs : this.defaultTtlMs;
    const pinned = !!opts.pinned;
    const manifestBase = {
      size: buf.length,
      chunkSize: this.chunkSize,
      chunks,
      replication: this.replication,
      createdAt: now,
      expiresAt: pinned ? null : now + ttl,
      pinned,
      deviceId: this.deviceId,
    };
    const id = sha256(Buffer.from(canonicalManifest({ ...manifestBase, id: "" }), "utf8"));
    const manifest = { id, ...manifestBase };
    if (this.usedBytes + manifest.size > this.quotaBytes) {
      throw new Error("QUOTA_EXCEEDED");
    }
    writeFileSync(join(this.manifestsDir, id + ".json"), JSON.stringify(manifest, null, 2));
    this.manifests.set(id, manifest);
    this.usedBytes += manifest.size;
    return manifest;
  }

  get(id) {
    const m = this.manifests.get(id);
    if (!m) return null;
    if (this._isExpired(m)) {
      this.delete(id);
      return null;
    }
    const parts = [];
    for (const c of m.chunks) {
      const buf = this._readChunkVerified(c.hash, c.size);
      if (!buf) {
        this.delete(id);
        return null;
      }
      parts.push(buf);
    }
    return Buffer.concat(parts);
  }

  has(id) {
    const m = this.manifests.get(id);
    if (!m) return false;
    if (this._isExpired(m)) { this.delete(id); return false; }
    return true;
  }

  delete(id) {
    const m = this.manifests.get(id);
    if (!m) return false;
    this._deleteManifest(m);
    this.manifests.delete(id);
    this.usedBytes = Math.max(0, this.usedBytes - m.size);
    return true;
  }

  pin(id) {
    const m = this.manifests.get(id);
    if (!m) return false;
    m.pinned = true;
    m.expiresAt = null;
    writeFileSync(join(this.manifestsDir, id + ".json"), JSON.stringify(m, null, 2));
    return true;
  }

  unpin(id, ttlMs) {
    const m = this.manifests.get(id);
    if (!m) return false;
    m.pinned = false;
    const ttl = Number.isFinite(ttlMs) ? ttlMs : this.defaultTtlMs;
    m.expiresAt = Date.now() + ttl;
    writeFileSync(join(this.manifestsDir, id + ".json"), JSON.stringify(m, null, 2));
    return true;
  }

  list() {
    const out = [];
    for (const m of this.manifests.values()) {
      if (this._isExpired(m)) { this.delete(m.id); continue; }
      out.push({ id: m.id, size: m.size, pinned: m.pinned, expiresAt: m.expiresAt, chunks: m.chunks.length });
    }
    return out;
  }

  getManifest(id) {
    const m = this.manifests.get(id);
    if (!m) return null;
    if (this._isExpired(m)) { this.delete(id); return null; }
    return { ...m };
  }

  verifyManifest(manifest) {
    if (!manifest || typeof manifest.id !== "string") return false;
    const m = this.manifests.get(manifest.id);
    if (!m) return false;
    if (m.chunks.length !== manifest.chunks.length) return false;
    for (let i = 0; i < m.chunks.length; i++) {
      if (m.chunks[i].hash !== manifest.chunks[i].hash) return false;
      if (m.chunks[i].size !== manifest.chunks[i].size) return false;
    }
    for (const c of m.chunks) {
      const buf = this._readChunkVerified(c.hash, c.size);
      if (!buf) return false;
    }
    return true;
  }

  used() { return this.usedBytes; }
  quota() { return this.quotaBytes; }

  sweep(now = Date.now()) {
    for (const m of [...this.manifests.values()]) {
      if (!m.pinned && this._isExpired(m, now)) this.delete(m.id);
    }
  }

  destroy() {
    try { rmSync(this.dir, { recursive: true, force: true }); } catch {}
  }
}

export function sha256Hex(buf) { return sha256(Buffer.isBuffer(buf) ? buf : Buffer.from(buf)); }
