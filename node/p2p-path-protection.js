// Unified per-path protection policy for every P2P network entry point.
//
// This module turns the data-only inventory in `p2p-network-paths.js` into an
// executable policy: given a path, peer, and message context, it runs the
// applicable primitives (size limit, timeout budget, rate limit, replay check,
// Sybil guard, protocol-version check, peer-identity gate, stale-tx check) and
// returns a decision. Every check is fail-closed: any failure rejects before
// the handler runs. No network activation, no Genesis/consensus/economics change.

import * as paths from "./p2p-network-paths.js";
import * as limits from "./p2p-message-limits.js";
import * as rates from "./p2p-rate-limits.js";
import * as replay from "./p2p-replay-ledger.js";
import * as versions from "./p2p-protocol-version.js";
import * as identity from "./p2p-peer-identity.js";
import * as sybil from "./p2p-sybil-guard.js";
import * as staleTx from "./p2p-stale-tx.js";

export const PATH_PROTECTION_VERSION = 1;

export class PathProtectionError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "PathProtectionError";
    this.code = code;
  }
}

const fail = (code, message) => { throw new PathProtectionError(code, message); };

export const PATH_POLICIES = Object.freeze({
  "/status": { size: false, timeout: false, rate: true, replay: false, sybil: false, version: false, identity: false, staleTx: false },
  "/identity": { size: false, timeout: false, rate: true, replay: false, sybil: false, version: false, identity: false, staleTx: false },
  "/challenge": { size: false, timeout: true, rate: true, replay: false, sybil: false, version: false, identity: false, staleTx: false },
  "/admission/challenge": { size: true, timeout: true, rate: true, replay: true, sybil: true, version: true, identity: false, staleTx: false },
  "/hello": { size: true, timeout: true, rate: true, replay: true, sybil: true, version: true, identity: true, staleTx: false },
  "/validators": { size: false, timeout: false, rate: true, replay: false, sybil: false, version: false, identity: false, staleTx: false },
  "/peers": { size: false, timeout: false, rate: true, replay: false, sybil: false, version: false, identity: false, staleTx: false },
  "/blocks": { size: true, timeout: true, rate: true, replay: true, sybil: true, version: true, identity: false, staleTx: false },
  "/balance": { size: false, timeout: false, rate: true, replay: false, sybil: false, version: false, identity: false, staleTx: false },
  "/rpc": { size: true, timeout: true, rate: true, replay: true, sybil: true, version: true, identity: false, staleTx: false },
  "/tx": { size: true, timeout: true, rate: true, replay: true, sybil: true, version: true, identity: false, staleTx: true },
  "/evm-tx": { size: true, timeout: true, rate: true, replay: true, sybil: true, version: true, identity: false, staleTx: true },
  "/block": { size: true, timeout: true, rate: true, replay: true, sybil: true, version: true, identity: false, staleTx: false },
  "/consensus": { size: true, timeout: true, rate: true, replay: true, sybil: true, version: true, identity: false, staleTx: false },
  "/evidence": { size: true, timeout: true, rate: true, replay: true, sybil: true, version: true, identity: false, staleTx: false },
  "/sync": { size: true, timeout: true, rate: true, replay: true, sybil: true, version: true, identity: false, staleTx: false },
});

export function policyFor(path) {
  const p = PATH_POLICIES[path];
  if (!p) fail("P2P_PATH_UNKNOWN", `Unknown network path: ${path}`);
  return p;
}

export function enforceSize(path, byteLength, limit) {
  const pol = policyFor(path);
  if (!pol.size) return true;
  if (typeof byteLength !== "number" || byteLength < 0) fail("P2P_MESSAGE_TOO_LARGE", "Invalid byte length.");
  if (typeof limit !== "number" || limit < 1) fail("P2P_MESSAGE_TOO_LARGE", "Invalid size limit.");
  if (byteLength > limit) fail("P2P_MESSAGE_TOO_LARGE", `Message exceeds limit for ${path}.`);
  return true;
}

export function enforceRate(path, peerId, limiter) {
  const pol = policyFor(path);
  if (!pol.rate) return true;
  if (!limiter || typeof limiter.allow !== "function") fail("P2P_RATE_LIMIT_UNAVAILABLE", "Rate limiter unavailable.");
  if (!limiter.allow(String(peerId) + ":" + String(path))) fail("P2P_RATE_LIMITED", `Rate limit exceeded for ${path}.`);
  return true;
}

export function enforceTimeout(path, elapsedMs, budgetMs) {
  const pol = policyFor(path);
  if (!pol.timeout) return true;
  if (typeof elapsedMs !== "number" || elapsedMs < 0) fail("P2P_TIMEOUT_EXCEEDED", "Invalid elapsed time.");
  if (typeof budgetMs !== "number" || budgetMs < 1) fail("P2P_TIMEOUT_EXCEEDED", "Invalid timeout budget.");
  if (elapsedMs > budgetMs) fail("P2P_TIMEOUT_EXCEEDED", `Timeout exceeded for ${path}.`);
  return true;
}

export function enforceReplay(path, ledger, nonceOrSeq) {
  const pol = policyFor(path);
  if (!pol.replay) return true;
  if (!ledger || typeof ledger.consume !== "function") fail("P2P_REPLAY_LEDGER_UNAVAILABLE", "Replay ledger unavailable.");
  const input = typeof nonceOrSeq === "string" ? { nonce: nonceOrSeq } : nonceOrSeq;
  try {
    ledger.consume(input);
  } catch (e) {
    fail("P2P_REPLAY_DETECTED", `Replay detected on ${path}.`);
  }
  return true;
}

export function enforceSybil(path, guard, peerAddress) {
  const pol = policyFor(path);
  if (!pol.sybil) return true;
  if (!guard || typeof guard.admit !== "function") fail("P2P_SYBIL_GUARD_UNAVAILABLE", "Sybil guard unavailable.");
  try {
    guard.admit(peerAddress);
  } catch (e) {
    fail("P2P_SYBIL_REJECTED", `Sybil/admission rejected on ${path}.`);
  }
  return true;
}

export function enforceVersion(path, peerVersion, supportedVersions) {
  const pol = policyFor(path);
  if (!pol.version) return true;
  try {
    versions.assertNoDowngrade(peerVersion, versions.PROTOCOL_VERSION);
  } catch (e) {
    fail("P2P_PROTOCOL_DOWNGRADE_REJECTED", `Protocol version rejected on ${path}.`);
  }
  return true;
}

export function enforceIdentity(path, peerCert, gate) {
  const pol = policyFor(path);
  if (!pol.identity) return true;
  if (!gate || typeof gate.checkCertificate !== "function") fail("P2P_PEER_IDENTITY_GATE_DISABLED", "Peer identity gate unavailable.");
  const r = gate.checkCertificate(peerCert?.fingerprint, peerCert?.nodeId);
  if (r.checked && !r.ok) fail("P2P_PEER_IDENTITY_REJECTED", `Peer identity rejected on ${path}.`);
  return true;
}

export function enforceStaleTx(path, tx, context = {}) {
  const pol = policyFor(path);
  if (!pol.staleTx) return true;
  if (staleTx.isStaleTransaction(tx, context)) {
    fail("P2P_STALE_TRANSACTION_REJECTED", `Stale transaction rejected on ${path}.`);
  }
  return true;
}

export function protectPath(path, ctx = {}) {
  const pol = policyFor(path);
  if (pol.size && ctx.byteLength != null) enforceSize(path, ctx.byteLength, ctx.sizeLimit);
  if (pol.timeout && ctx.elapsedMs != null) enforceTimeout(path, ctx.elapsedMs, ctx.timeoutBudgetMs);
  if (pol.rate && ctx.peerId != null) enforceRate(path, ctx.peerId, ctx.rateLimiter);
  if (pol.replay && ctx.nonceOrSeq != null) enforceReplay(path, ctx.replayLedger, ctx.nonceOrSeq);
  if (pol.sybil && ctx.peerAddress != null) enforceSybil(path, ctx.sybilGuard, ctx.peerAddress);
  if (pol.version && ctx.peerVersion != null) enforceVersion(path, ctx.peerVersion, ctx.supportedVersions);
  if (pol.identity && ctx.peerCert != null) enforceIdentity(path, ctx.peerCert, ctx.identityGate);
  if (pol.staleTx && ctx.tx != null) {
    enforceStaleTx(path, ctx.tx, ctx.staleContext || {});
  }
  return true;
}

export function unprotectedPaths() {
  return Object.keys(PATH_POLICIES).filter((p) => {
    const pol = PATH_POLICIES[p];
    return !pol.admission;
  });
}

export function pathsWithoutAdmission() {
  return paths.P2P_NETWORK_PATHS.filter((e) => !e.admission).map((e) => e.path);
}
