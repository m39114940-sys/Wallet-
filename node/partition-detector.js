// PIECE 22: deterministic partition detection over a bounded message window.
//
// This is an isolated pure state machine. It is not wired into ChainNode or
// gossip. State is a pure function of the recorded window and the configured
// policy, so two nodes with the same window agree. A missing validator is never
// replaced by another party: unknown senders are refused and quorum totals stay
// bound to the expected validator set.
import { createHash } from "node:crypto";

export const PARTITION_DETECTOR_VERSION = "piece22-partition-detector-v1";

export const DEFAULT_PARTITION_POLICY = Object.freeze({
  enabled: false,
  windowRounds: 3,
  minMissingEvents: 3,
  recoveryRounds: 2,
  maxTrackedRounds: 64,
});

export const PARTITION_CODES = Object.freeze({
  policyInvalid: "PARTITION_POLICY_INVALID",
  policyDisabled: "PARTITION_POLICY_DISABLED",
  recordInvalid: "PARTITION_RECORD_INVALID",
  recordConflict: "PARTITION_RECORD_CONFLICT",
  unknownParty: "PARTITION_UNKNOWN_PARTY",
  substitutionForbidden: "PARTITION_SUBSTITUTION_FORBIDDEN",
  restoreInvalid: "PARTITION_RESTORE_INVALID",
});

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function isInt(value, min, max = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 256;
}

function digest(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function normalizePartitionPolicy(options = {}) {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    fail(PARTITION_CODES.policyInvalid);
  }
  const enabled = options.enabled ?? DEFAULT_PARTITION_POLICY.enabled;
  const windowRounds = options.windowRounds ?? DEFAULT_PARTITION_POLICY.windowRounds;
  const minMissingEvents = options.minMissingEvents ?? DEFAULT_PARTITION_POLICY.minMissingEvents;
  const recoveryRounds = options.recoveryRounds ?? DEFAULT_PARTITION_POLICY.recoveryRounds;
  const maxTrackedRounds = options.maxTrackedRounds ?? DEFAULT_PARTITION_POLICY.maxTrackedRounds;
  if (typeof enabled !== "boolean" ||
      !isInt(windowRounds, 1, 1_000) ||
      !isInt(minMissingEvents, 1, 100_000) ||
      !isInt(recoveryRounds, 1, 1_000) ||
      !isInt(maxTrackedRounds, windowRounds, 10_000)) {
    fail(PARTITION_CODES.policyInvalid);
  }
  return Object.freeze({ enabled, windowRounds, minMissingEvents, recoveryRounds, maxTrackedRounds });
}

function assertEnabled(policy) {
  if (!policy.enabled) fail(PARTITION_CODES.policyDisabled);
}

function normalizePartyList(list, code) {
  if (!Array.isArray(list) || list.length === 0) fail(code);
  const seen = new Set();
  const out = [];
  for (const party of list) {
    if (!nonEmptyString(party) || seen.has(party)) fail(code);
    seen.add(party);
    out.push(party);
  }
  out.sort((a, b) => a.localeCompare(b));
  return Object.freeze(out);
}

function normalizeRecord(record) {
  if (record === null || typeof record !== "object" || Array.isArray(record)) {
    fail(PARTITION_CODES.recordInvalid);
  }
  if (!isInt(record.height, 1) || !isInt(record.round, 0)) {
    fail(PARTITION_CODES.recordInvalid);
  }
  const expected = normalizePartyList(record.expected, PARTITION_CODES.recordInvalid);
  const observedRaw = record.observed === undefined ? [] : record.observed;
  if (!Array.isArray(observedRaw) || observedRaw.length > expected.length) {
    fail(PARTITION_CODES.recordInvalid);
  }
  const seen = new Set();
  const observed = [];
  for (const party of observedRaw) {
    if (!nonEmptyString(party) || seen.has(party)) fail(PARTITION_CODES.recordInvalid);
    if (!expected.includes(party)) fail(PARTITION_CODES.unknownParty);
    seen.add(party);
    observed.push(party);
  }
  observed.sort((a, b) => a.localeCompare(b));
  return Object.freeze({ height: record.height, round: record.round, expected, observed: Object.freeze(observed) });
}

function recordKey(record) {
  return `${record.height}|${record.round}`;
}

function canonicalRecord(record) {
  return `${recordKey(record)}|${record.expected.join(",")}|${record.observed.join(",")}`;
}

function missingOf(record) {
  const observed = new Set(record.observed);
  return record.expected.filter((party) => !observed.has(party));
}

// Observed power counts only expected validators that sent a message. The total
// stays the full expected-set total, so a missing party cannot lower quorum and
// no substitute party can add power.
export function computeObservedPower({ record, weights } = {}) {
  const normalized = normalizeRecord(record);
  if (!(weights instanceof Map) && (weights === null || typeof weights !== "object")) {
    fail(PARTITION_CODES.recordInvalid);
  }
  const lookup = weights instanceof Map ? weights : new Map(Object.entries(weights));
  const observed = new Set(normalized.observed);
  let power = 0n;
  let total = 0n;
  for (const party of normalized.expected) {
    const raw = lookup.get(party);
    if (typeof raw !== "bigint" || raw <= 0n) fail(PARTITION_CODES.recordInvalid);
    total += raw;
    if (observed.has(party)) power += raw;
  }
  return Object.freeze({
    power,
    total,
    missing: Object.freeze(missingOf(normalized)),
    participants: Object.freeze(normalized.expected.filter((party) => observed.has(party))),
  });
}

// Guard against a caller that silently fills a missing party with another one.
export function assertNoSubstitution({ expected, observed, effective } = {}) {
  const expectedList = normalizePartyList(expected, PARTITION_CODES.recordInvalid);
  const observedList = normalizePartyList(observed, PARTITION_CODES.recordInvalid);
  const effectiveList = normalizePartyList(effective, PARTITION_CODES.recordInvalid);
  const allowed = new Set([...expectedList, ...observedList]);
  if (effectiveList.some((party) => !expectedList.includes(party)) ||
      effectiveList.length > expectedList.length ||
      effectiveList.some((party) => !allowed.has(party)) ||
      observedList.some((party) => !expectedList.includes(party))) {
    fail(PARTITION_CODES.substitutionForbidden);
  }
  return true;
}

export class PartitionDetector {
  #policy;
  #history = []; // insertion ordered records
  #keys = new Map(); // key -> canonical string

  constructor(options = {}) {
    this.#policy = normalizePartitionPolicy(options);
  }

  get policy() {
    return this.#policy;
  }

  // Record the expected set and who was observed for one height/round.
  record(record) {
    assertEnabled(this.#policy);
    const normalized = normalizeRecord(record);
    const key = recordKey(normalized);
    const canonical = canonicalRecord(normalized);
    if (this.#keys.has(key)) {
      if (this.#keys.get(key) !== canonical) fail(PARTITION_CODES.recordConflict);
      return Object.freeze({ recorded: false, duplicate: true, key });
    }
    this.#keys.set(key, canonical);
    this.#history.push(normalized);
    while (this.#history.length > this.#policy.maxTrackedRounds) {
      const removed = this.#history.shift();
      this.#keys.delete(recordKey(removed));
    }
    return Object.freeze({ recorded: true, duplicate: false, key });
  }

  #orderedWindow() {
    return [...this.#history]
      .sort((a, b) => a.height - b.height || a.round - b.round)
      .slice(-this.#policy.windowRounds);
  }

  evaluate() {
    assertEnabled(this.#policy);
    const window = this.#orderedWindow();
    const recent = window.slice(-this.#policy.recoveryRounds);
    const lastClean = recent.length === this.#policy.recoveryRounds &&
      recent.every((entry) => missingOf(entry).length === 0);
    const missingCounts = new Map();
    let totalMissingEvents = 0;
    for (const entry of window) {
      const missing = missingOf(entry);
      totalMissingEvents += missing.length;
      for (const party of missing) {
        missingCounts.set(party, (missingCounts.get(party) ?? 0) + 1);
      }
    }
    let state;
    if (window.length > 0 && lastClean) {
      state = "healthy";
    } else if (window.length >= this.#policy.windowRounds &&
               totalMissingEvents >= this.#policy.minMissingEvents) {
      state = "partitioned";
    } else if (totalMissingEvents > 0) {
      state = "degraded";
    } else {
      state = "healthy";
    }
    const missingParties = [...missingCounts.keys()].sort((a, b) => a.localeCompare(b));
    const missingByParty = Object.freeze(Object.fromEntries(
      missingParties.map((party) => [party, missingCounts.get(party)]),
    ));
    const digestInput = window.map(canonicalRecord).join(";");
    return Object.freeze({
      version: PARTITION_DETECTOR_VERSION,
      state,
      windowSize: window.length,
      totalMissingEvents,
      missingParties: Object.freeze(missingParties),
      missingByParty,
      lastCleanStreak: (() => {
        let streak = 0;
        const sorted = [...this.#history].sort((a, b) => a.height - b.height || a.round - b.round);
        for (let i = sorted.length - 1; i >= 0; i -= 1) {
          if (missingOf(sorted[i]).length === 0) streak += 1;
          else break;
        }
        return streak;
      })(),
      digest: digest(`${PARTITION_DETECTOR_VERSION}|${digestInput}`),
    });
  }

  // Bounded deterministic snapshot for a restart in the middle of a partition.
  snapshot() {
    assertEnabled(this.#policy);
    const entries = this.#orderedWindow();
    return Object.freeze({
      version: PARTITION_DETECTOR_VERSION,
      policy: Object.freeze({
        windowRounds: this.#policy.windowRounds,
        minMissingEvents: this.#policy.minMissingEvents,
        recoveryRounds: this.#policy.recoveryRounds,
        maxTrackedRounds: this.#policy.maxTrackedRounds,
      }),
      entries: Object.freeze(entries.map((entry) => Object.freeze({
        height: entry.height,
        round: entry.round,
        expected: entry.expected,
        observed: entry.observed,
      }))),
      digest: digest(`${PARTITION_DETECTOR_VERSION}|snapshot|${entries.map(canonicalRecord).join(";")}`),
    });
  }

  restore(snapshot) {
    assertEnabled(this.#policy);
    if (snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot) ||
        snapshot.version !== PARTITION_DETECTOR_VERSION ||
        !Array.isArray(snapshot.entries) ||
        snapshot.policy === null || typeof snapshot.policy !== "object" ||
        snapshot.policy.windowRounds !== this.#policy.windowRounds ||
        snapshot.policy.minMissingEvents !== this.#policy.minMissingEvents ||
        snapshot.policy.recoveryRounds !== this.#policy.recoveryRounds ||
        snapshot.policy.maxTrackedRounds !== this.#policy.maxTrackedRounds) {
      fail(PARTITION_CODES.restoreInvalid);
    }
    const records = [];
    for (const entry of snapshot.entries) {
      try {
        records.push(normalizeRecord(entry));
      } catch {
        fail(PARTITION_CODES.restoreInvalid);
      }
    }
    const digestInput = records
      .sort((a, b) => a.height - b.height || a.round - b.round)
      .map(canonicalRecord).join(";");
    if (snapshot.digest !== digest(`${PARTITION_DETECTOR_VERSION}|snapshot|${digestInput}`)) {
      fail(PARTITION_CODES.restoreInvalid);
    }
    this.#history = [];
    this.#keys = new Map();
    for (const record of records) {
      const key = recordKey(record);
      if (this.#keys.has(key)) fail(PARTITION_CODES.restoreInvalid);
      this.#keys.set(key, canonicalRecord(record));
      this.#history.push(record);
    }
    while (this.#history.length > this.#policy.maxTrackedRounds) {
      const removed = this.#history.shift();
      this.#keys.delete(recordKey(removed));
    }
    return Object.freeze({ restored: true, entries: this.#history.length });
  }
}
