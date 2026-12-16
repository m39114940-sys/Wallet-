// Isolated Testnet faucet policy engine (v1).
// Specification: docs/faucet-policy-v1.md. Testnet only.
//
// This module is a pure state transition over caller-supplied state. It enforces only
// rules that a chain can check from on-chain data: total stock, daily issuance cap,
// per-address total and cooldown between claims, an activation window, and an audit log.
// It never sees IP addresses, never sees the website, and never signs anything. Request
// signatures and nonces are verified by the ledger before a claim reaches this module.
//
// Not imported by consensus, node, wallet, or network runtime code.
import { createHash } from "node:crypto";

export const FAUCET_LOG_DOMAIN = "SNN-FAUCET-LOG-v1";
export const MICRO_PER_SNN = 1_000_000n;

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function isUint(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isAmount(value) {
  return typeof value === "bigint" && value >= 0n;
}

function exactKeys(value, expected) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== expected.length || keys.some((key) => typeof key !== "string")) return false;
  const allowed = new Set(expected);
  return keys.every((key) => allowed.has(key));
}

const PARAM_KEYS = Object.freeze([
  "totalStockMicro",
  "grantMicro",
  "dailyCapMicro",
  "perAddressCapMicro",
  "cooldownBlocks",
  "blocksPerDay",
  "startHeight",
  "endHeight",
]);

// Validates parameters. Every value is required; nothing is defaulted.
export function validateFaucetParams(params) {
  if (!exactKeys(params, PARAM_KEYS)) fail("FAUCET_PARAMS_INVALID");
  for (const key of ["totalStockMicro", "grantMicro", "dailyCapMicro", "perAddressCapMicro"]) {
    if (!isAmount(params[key])) fail("FAUCET_PARAMS_INVALID");
  }
  if (params.grantMicro <= 0n || params.dailyCapMicro <= 0n || params.perAddressCapMicro < params.grantMicro) {
    fail("FAUCET_PARAMS_INVALID");
  }
  if (params.totalStockMicro <= 0n || params.dailyCapMicro > params.totalStockMicro) fail("FAUCET_PARAMS_INVALID");
  for (const key of ["cooldownBlocks", "blocksPerDay", "startHeight", "endHeight"]) {
    if (!isUint(params[key])) fail("FAUCET_PARAMS_INVALID");
  }
  if (params.blocksPerDay === 0 || params.endHeight <= params.startHeight) fail("FAUCET_PARAMS_INVALID");
  return Object.freeze({ ...params });
}

// Creates the genesis state of the faucet: full stock, empty log.
export function createFaucetState(params) {
  const p = validateFaucetParams(params);
  return Object.freeze({
    stockMicro: p.totalStockMicro,
    issuedMicro: 0n,
    burnedMicro: 0n,
    receivedMicro: Object.freeze({}),
    lastClaimHeight: Object.freeze({}),
    dailyIssuedMicro: Object.freeze({}),
    log: Object.freeze([]),
    logHead: "0".repeat(64),
  });
}

function dayOf(height, blocksPerDay) {
  return Math.floor(height / blocksPerDay);
}

function logHash(prevHash, entry) {
  return createHash("sha256")
    .update(FAUCET_LOG_DOMAIN, "ascii")
    .update(prevHash, "hex")
    .update(JSON.stringify([entry.height, entry.address, entry.amountMicro.toString(), entry.kind]), "utf8")
    .digest("hex");
}

// Applies one claim. The caller has already verified the request signature and nonce.
// Returns a new frozen state, or throws a coded error and leaves the input unchanged.
export function applyFaucetClaim(params, state, claim) {
  const p = validateFaucetParams(params);
  if (!exactKeys(claim, ["address", "height", "amountMicro", "kind"])) fail("FAUCET_CLAIM_INVALID");
  if (typeof claim.address !== "string" || claim.address.length === 0) fail("FAUCET_CLAIM_INVALID");
  if (!isUint(claim.height) || !isAmount(claim.amountMicro) || claim.amountMicro <= 0n) fail("FAUCET_CLAIM_INVALID");
  if (claim.kind !== "grant" && claim.kind !== "referral") fail("FAUCET_CLAIM_INVALID");

  if (claim.height < p.startHeight || claim.height >= p.endHeight) fail("FAUCET_INACTIVE");
  if (claim.amountMicro > state.stockMicro) fail("FAUCET_EXHAUSTED");

  const day = dayOf(claim.height, p.blocksPerDay);
  const dayKey = String(day);
  const dailyIssued = state.dailyIssuedMicro[dayKey] ?? 0n;
  if (dailyIssued + claim.amountMicro > p.dailyCapMicro) fail("FAUCET_DAILY_CAP");

  const received = state.receivedMicro[claim.address] ?? 0n;
  if (received + claim.amountMicro > p.perAddressCapMicro) fail("FAUCET_ADDRESS_CAP");

  const last = state.lastClaimHeight[claim.address];
  if (last !== undefined && claim.height < last + p.cooldownBlocks) fail("FAUCET_COOLDOWN");

  const entry = Object.freeze({ height: claim.height, address: claim.address, amountMicro: claim.amountMicro, kind: claim.kind });
  const hash = logHash(state.logHead, entry);
  return Object.freeze({
    stockMicro: state.stockMicro - claim.amountMicro,
    issuedMicro: state.issuedMicro + claim.amountMicro,
    burnedMicro: state.burnedMicro,
    receivedMicro: Object.freeze({ ...state.receivedMicro, [claim.address]: received + claim.amountMicro }),
    lastClaimHeight: Object.freeze({ ...state.lastClaimHeight, [claim.address]: claim.height }),
    dailyIssuedMicro: Object.freeze({ ...state.dailyIssuedMicro, [dayKey]: dailyIssued + claim.amountMicro }),
    log: Object.freeze([...state.log, Object.freeze({ ...entry, hash })]),
    logHead: hash,
  });
}

// Closes a finished day: unspent daily allowance is burned, never carried forward.
// Only the Testnet faucet currency is burned; see the specification.
export function closeFaucetDay(params, state, day) {
  const p = validateFaucetParams(params);
  if (!isUint(day)) fail("FAUCET_CLAIM_INVALID");
  const dayKey = String(day);
  if (Object.hasOwn(state.dailyIssuedMicro, `closed:${dayKey}`)) fail("FAUCET_DAY_ALREADY_CLOSED");
  const issued = state.dailyIssuedMicro[dayKey] ?? 0n;
  const unspent = p.dailyCapMicro - issued;
  // Unspent allowance is removed from the stock, so issuance can never exceed the total.
  const burn = unspent > state.stockMicro ? state.stockMicro : unspent;
  const entry = Object.freeze({ height: day, address: "burn", amountMicro: burn, kind: "burn" });
  const hash = logHash(state.logHead, entry);
  return Object.freeze({
    ...state,
    stockMicro: state.stockMicro - burn,
    burnedMicro: state.burnedMicro + burn,
    dailyIssuedMicro: Object.freeze({ ...state.dailyIssuedMicro, [`closed:${dayKey}`]: 1n }),
    log: Object.freeze([...state.log, Object.freeze({ ...entry, hash })]),
    logHead: hash,
  });
}

// Recomputes the audit chain and conservation invariant from the log.
// Returns true only if the log is intact and stock + issued + burned equals the total.
export function verifyFaucetAudit(params, state) {
  const p = validateFaucetParams(params);
  let prev = "0".repeat(64);
  for (const item of state.log) {
    const { hash, ...entry } = item;
    if (logHash(prev, entry) !== hash) return false;
    prev = hash;
  }
  if (prev !== state.logHead) return false;
  return state.stockMicro + state.issuedMicro + state.burnedMicro === p.totalStockMicro;
}
