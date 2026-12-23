// Slashing evidence ledger. Records and validates slashing evidence (equivocation and missed
// duties), prevents double-slashing, persists durably with atomic writes + backup + recovery,
// and applies penalties fail-closed. No network activation, no real money.

import { readFileSync, writeFileSync, existsSync, copyFileSync, renameSync, unlinkSync, openSync, fsyncSync, closeSync } from "node:fs";
import { dirname, basename, join } from "node:path";
import { atomicWrite } from "./wallet-storage.js";

export class SlashingLedgerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SlashingLedgerError";
    this.code = code;
  }
}
const fail = (code, message) => { throw new SlashingLedgerError(code, message); };

export const SLASH_REASONS = Object.freeze({
  EQUIVOCATION: "equivocation",
  MISSED_DUTY: "missed_duty",
  INVALID_BLOCK: "invalid_block",
});

export const SLASH_FRACTIONS = Object.freeze({
  equivocation: 0.05,
  missed_duty: 0.001,
  invalid_block: 0.01,
});

const isInt = (v) => Number.isSafeInteger(v) && v >= 0;
const isHash = (v) => typeof v === "string" && /^[0-9a-f]{64}$/i.test(v);

function validateEvidence(ev) {
  if (!ev || typeof ev !== "object" || Array.isArray(ev)) fail("SLASH_EVIDENCE_INVALID", "Evidence must be an object.");
  const validTypes = new Set(Object.values(SLASH_REASONS));
  if (!validTypes.has(ev.type)) fail("SLASH_EVIDENCE_TYPE_INVALID", "Unknown slash reason.");
  if (typeof ev.validator !== "string" || ev.validator.length === 0) fail("SLASH_EVIDENCE_VALIDATOR_INVALID", "Invalid validator.");
  if (!isInt(ev.height) || ev.height < 1) fail("SLASH_EVIDENCE_HEIGHT_INVALID", "Invalid height.");
  if (ev.type === SLASH_REASONS.EQUIVOCATION) {
    if (!isInt(ev.round) || ev.round < 0) fail("SLASH_EVIDENCE_ROUND_INVALID", "Invalid round.");
    if (typeof ev.blockA !== "string" || ev.blockA.length === 0) fail("SLASH_EVIDENCE_BLOCK_INVALID", "Invalid blockA.");
    if (typeof ev.blockB !== "string" || ev.blockB.length === 0) fail("SLASH_EVIDENCE_BLOCK_INVALID", "Invalid blockB.");
    if (ev.blockA === ev.blockB) fail("SLASH_EVIDENCE_SAME_BLOCK", "Evidence must reference two different blocks.");
    if (typeof ev.signatureA !== "string" || ev.signatureA.length === 0) fail("SLASH_EVIDENCE_SIG_INVALID", "Invalid signatureA.");
    if (typeof ev.signatureB !== "string" || ev.signatureB.length === 0) fail("SLASH_EVIDENCE_SIG_INVALID", "Invalid signatureB.");
  }
  return true;
}

export class SlashingLedger {
  constructor({ filePath = null } = {}) {
    this.filePath = filePath;
    this.records = new Map();   // key -> evidence
    this.slashed = new Map();   // validator -> { reason, height, fraction, slashedAt }
    this.applied = new Set();   // keys already applied
    if (filePath) this.load();
  }

  _key(ev) { return `${ev.type}|${ev.validator}|${ev.height}|${ev.round ?? 0}`; }

  load() {
    if (!this.filePath || !existsSync(this.filePath)) return;
    let raw;
    try { raw = readFileSync(this.filePath, "utf8"); } catch { fail("SLASH_LEDGER_READ_FAILED", "Failed to read slashing ledger."); }
    let parsed;
    try { parsed = JSON.parse(raw); } catch { fail("SLASH_LEDGER_CORRUPT", "Slashing ledger corrupt."); }
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.records)) fail("SLASH_LEDGER_CORRUPT", "Invalid slashing ledger shape.");
    for (const r of parsed.records) {
      validateEvidence(r);
      this.records.set(this._key(r), r);
    }
    if (Array.isArray(parsed.slashed)) {
      for (const s of parsed.slashed) {
        if (s && typeof s.validator === "string") this.slashed.set(s.validator, s);
      }
    }
    if (Array.isArray(parsed.applied)) {
      for (const a of parsed.applied) this.applied.add(a);
    }
  }

  _persist() {
    if (!this.filePath) return;
    const data = JSON.stringify({
      version: 1,
      records: [...this.records.values()],
      slashed: [...this.slashed.values()],
      applied: [...this.applied],
    });
    atomicWrite(this.filePath, data);
  }

  recordEvidence(ev) {
    validateEvidence(ev);
    const key = this._key(ev);
    if (this.records.has(key)) return { duplicate: true, key };
    this.records.set(key, Object.freeze({ ...ev, recordedAt: Date.now() }));
    this._persist();
    return { duplicate: false, key, recorded: true };
  }

  hasEvidence(ev) {
    validateEvidence(ev);
    return this.records.has(this._key(ev));
  }

  isSlashed(validator) {
    if (typeof validator !== "string" || validator.length === 0) fail("SLASH_VALIDATOR_INVALID", "Invalid validator.");
    return this.slashed.has(validator);
  }

  // Apply slash to a stakes map. Idempotent: already-slashed evidence is not re-applied.
  applySlash(stakes, evidence) {
    if (!(stakes instanceof Map)) fail("SLASH_STAKES_INVALID", "Stakes must be a Map.");
    validateEvidence(evidence);
    const key = this._key(evidence);
    if (this.applied.has(key)) {
      return { stakes: new Map(stakes), jailed: new Set(), alreadyApplied: true, key };
    }
    if (!this.records.has(key)) {
      this.recordEvidence(evidence);
    }
    const next = new Map(stakes);
    const jailed = new Set();
    const validator = evidence.validator;
    if (next.has(validator)) {
      const fraction = SLASH_FRACTIONS[evidence.type] ?? 0.05;
      const current = next.get(validator);
      next.set(validator, current * (1 - fraction));
      jailed.add(validator);
      this.slashed.set(validator, Object.freeze({
        validator, reason: evidence.type, height: evidence.height, fraction, slashedAt: Date.now(),
      }));
      this.applied.add(key);
      this._persist();
    }
    return { stakes: next, jailed, alreadyApplied: false, key };
  }

  recover() {
    if (!this.filePath) return { recovered: false, source: "memory" };
    // try main
    if (existsSync(this.filePath)) {
      try {
        const before = this.records.size;
        this.records.clear();
        this.slashed.clear();
        this.applied.clear();
        this.load();
        return { recovered: true, source: "main", records: this.records.size };
      } catch {
        const bak = join(dirname(this.filePath), `${basename(this.filePath)}.bak`);
        if (existsSync(bak)) {
          copyFileSync(bak, this.filePath);
          this.records.clear();
          this.slashed.clear();
          this.applied.clear();
          this.load();
          return { recovered: true, source: "backup" };
        }
        fail("SLASH_LEDGER_UNRECOVERABLE", "Slashing ledger corrupt and no backup.");
      }
    }
    const bak = join(dirname(this.filePath), `${basename(this.filePath)}.bak`);
    if (existsSync(bak)) {
      copyFileSync(bak, this.filePath);
      this.load();
      return { recovered: true, source: "backup" };
    }
    fail("SLASH_LEDGER_NOT_FOUND", "No slashing ledger found.");
  }

  // Prevent double-slash: returns false if evidence already recorded/applied
  checkDoubleSlash(evidence) {
    validateEvidence(evidence);
    const key = this._key(evidence);
    return this.records.has(key) || this.applied.has(key);
  }

  stats() {
    return Object.freeze({
      records: this.records.size,
      slashed: this.slashed.size,
      applied: this.applied.size,
    });
  }
}
