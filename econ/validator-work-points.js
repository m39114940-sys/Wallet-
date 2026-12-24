// Validator work points for SmartNode Network Tokenomics v1.1.
//
// Pure functions. A validator earns one work point per valid signature in the
// previous block's certificate. Rewards are split among validators in proportion
// to their work points. A validator with zero points receives nothing. The same
// work (same block height) is never counted twice.

export class ValidatorWorkPointsError extends Error {
  constructor(code, message) { super(message); this.name = "ValidatorWorkPointsError"; this.code = code; }
}
const fail = (code, message) => { throw new ValidatorWorkPointsError(code, message); };

export function workPointsFromCertificate(cert, { knownValidators = null } = {}) {
  if (cert === null || cert === undefined) return new Map();
  if (typeof cert !== "object" || Array.isArray(cert)) fail("VALIDATOR_WORK_CERT_INVALID", "certificate must be an object");
  const sigs = Array.isArray(cert.signatures) ? cert.signatures : [];
  const points = new Map();
  const seen = new Set();
  for (const sig of sigs) {
    if (sig === null || typeof sig !== "object") fail("VALIDATOR_WORK_SIG_INVALID", "signature entry must be an object");
    const v = sig.validator;
    if (typeof v !== "string" || v.length === 0) fail("VALIDATOR_WORK_VALIDATOR_INVALID", "validator key must be a non-empty string");
    // dedupe: same validator counted once per certificate
    if (seen.has(v)) continue;
    seen.add(v);
    if (knownValidators && !knownValidators.has(v)) continue;
    points.set(v, (points.get(v) ?? 0) + 1);
  }
  return points;
}

// Merge work points from multiple certificates, keyed by block height to avoid
// double counting the same height.
export function mergeWorkPoints(existing, additions, height) {
  if (!(existing instanceof Map)) fail("VALIDATOR_WORK_STATE_INVALID", "existing must be a Map");
  if (!(additions instanceof Map)) fail("VALIDATOR_WORK_STATE_INVALID", "additions must be a Map");
  if (typeof height !== "number" && typeof height !== "bigint") fail("VALIDATOR_WORK_HEIGHT_INVALID", "height must be number or bigint");
  const key = String(height);
  const state = new Map(existing);
  // store a marker so the same height is not applied twice
  if (state.has(`__height__${key}`)) {
    return state; // already counted
  }
  for (const [v, pts] of additions) {
    state.set(v, (state.get(v) ?? 0) + pts);
  }
  state.set(`__height__${key}`, true);
  return state;
}

export function hasCountedHeight(state, height) {
  if (!(state instanceof Map)) return false;
  return state.has(`__height__${String(height)}`);
}

// Split an amount among validators by work points. Validators with 0 points get nothing.
// Remainder goes to the first validator in sorted order.
export function splitByWorkPoints(amount, points) {
  if (typeof amount !== "bigint" && !Number.isSafeInteger(amount)) {
    throw new Error("amount must be bigint or safe integer");
  }
  const a = typeof amount === "bigint" ? amount : BigInt(amount);
  if (a < 0n) throw new Error("amount must be non-negative");
  if (!(points instanceof Map)) throw new Error("points must be a Map");
  const entries = [...points.entries()].filter(([, p]) => p > 0).sort((x, y) => x[0] < y[0] ? -1 : 1);
  const totalPoints = entries.reduce((s, [, p]) => s + BigInt(p), 0n);
  if (totalPoints === 0n || entries.length === 0) {
    return new Map();
  }
  const out = new Map();
  let distributed = 0n;
  for (const [v, p] of entries) {
    const share = (a * BigInt(p)) / totalPoints;
    out.set(v, share);
    distributed += share;
  }
  // remainder to first
  const rem = a - distributed;
  if (rem > 0n && entries.length > 0) {
    out.set(entries[0][0], out.get(entries[0][0]) + rem);
  }
  return out;
}
