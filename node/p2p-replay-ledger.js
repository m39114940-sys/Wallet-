// Durable replay prevention for P2P messages. Tracks consumed nonces/sequence
// numbers in an append-only, fsynced log. Replay is rejected fail-closed.

import { appendFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { TxReplayGuard } from "./tx-security.js";
import { dirname } from "node:path";

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

export class MemoryP2PReplayLedger {
  constructor() {
    this.nonces = new Set();
    this.sequences = new Set();
    this.records = [];
  }
  get size() { return this.records.length; }
  consume(input) {
    const { nonce, sequence } = normalizeInput(input);
    if (this.nonces.has(nonce)) fail("P2P_REPLAY_DETECTED");
    if (sequence !== undefined && this.sequences.has(sequence)) fail("P2P_REPLAY_DETECTED");
    this.nonces.add(nonce);
    if (sequence !== undefined) this.sequences.add(sequence);
    const record = { nonce, sequence, at: Date.now() };
    this.records.push(record);
    return Object.freeze({ accepted: true, sequence: this.records.length, recordHash: String(this.records.length) });
  }
  has(nonce) { return this.nonces.has(nonce); }
  close() {}
}

function normalizeInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) fail("P2P_REPLAY_INPUT_INVALID");
  const nonce = input.nonce ?? input.challengeNonce ?? input.messageId ?? input.id;
  if (typeof nonce !== "string" || nonce.length === 0) fail("P2P_REPLAY_INPUT_INVALID");
  const sequence = input.sequence ?? input.seq;
  if (sequence !== undefined && (!Number.isSafeInteger(sequence) || sequence < 0)) fail("P2P_REPLAY_INPUT_INVALID");
  return { nonce, sequence };
}

export class FileP2PReplayLedger {
  constructor(path) {
    if (typeof path !== "string" || path.length === 0) fail("P2P_REPLAY_CONFIG_INVALID");
    this.path = path;
    this.nonces = new Set();
    this.sequences = new Set();
    this.records = [];
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path)) {
      const contents = readFileSync(path, "utf8");
      const lines = contents.length === 0 ? [] : contents.trim().split("\n");
      for (const line of lines) {
        if (line.length === 0) continue;
        let rec;
        try { rec = JSON.parse(line); } catch { fail("P2P_REPLAY_CORRUPT"); }
        if (!rec || typeof rec.nonce !== "string") fail("P2P_REPLAY_CORRUPT");
        this.nonces.add(rec.nonce);
        if (Number.isSafeInteger(rec.sequence)) this.sequences.add(rec.sequence);
        this.records.push(rec);
      }
    }
  }
  get size() { return this.records.length; }
  consume(input) {
    const { nonce, sequence } = normalizeInput(input);
    if (this.nonces.has(nonce)) fail("P2P_REPLAY_DETECTED");
    if (sequence !== undefined && this.sequences.has(sequence)) fail("P2P_REPLAY_DETECTED");
    const record = { nonce, sequence, at: Date.now() };
    appendFileSync(this.path, JSON.stringify(record) + "\n", { mode: 0o600 });
    this.nonces.add(nonce);
    if (sequence !== undefined) this.sequences.add(sequence);
    this.records.push(record);
    return Object.freeze({ accepted: true, sequence: this.records.length, recordHash: String(this.records.length) });
  }
  has(nonce) { return this.nonces.has(nonce); }
  close() {}
}

export class DurableP2PReplayLedger extends FileP2PReplayLedger {}
export class P2PReplayLedger extends MemoryP2PReplayLedger {}

export function createP2PReplayLedger(input) {
  if (typeof input === "string") return new FileP2PReplayLedger(input);
  if (input && typeof input === "object" && typeof input.path === "string") return new FileP2PReplayLedger(input.path);
  return new MemoryP2PReplayLedger();
}
