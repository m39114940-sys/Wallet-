// Open mining SDK for SmartNode Network (SNN) — single entry point for
// third-party miner developers. No central server is required: miners connect
// to peers they choose and sign shares with their own Ed25519 key.
//
// @module mining
export * from "./identity.js";
export * from "./job.js";
export { MiningSession } from "./session.js";
export { PeerPool } from "./peer-pool.js";
export { createResourceGuard, wrapAdapter, NodeDeviceResourceAdapter, AndroidDeviceResourceAdapter, DeviceResourceAdapter } from "./resource-guard.js";

import * as identity from "./identity.js";
import * as job from "./job.js";
import { MiningSession } from "./session.js";
import { PeerPool } from "./peer-pool.js";
import { createResourceGuard } from "./resource-guard.js";

/**
 * Convenience factory: build a complete miner from parts.
 * @param {object} opts
 * @returns {{ identity, peerPool, session, guard }}
 */
export function createMiner(opts = {}) {
  const guard = createResourceGuard(opts.resources ?? {});
  const peerPool = new PeerPool(opts.peers ?? {});
  const session = new MiningSession({
    identity: opts.identity ?? null,
    peerPool,
    resourceGuard: guard,
    ...opts.session,
  });
  return { identity: opts.identity ?? null, peerPool, session, guard };
}

// Legacy helpers (kept for backward compatibility with mining-sdk tests).
export function validateShare(share, { job, minDifficulty = 1 } = {}) {
  if (!share || typeof share !== "object") return { ok: false, reason: "bad shape" };
  if (typeof share.nonce !== "string" && typeof share.nonce !== "number") return { ok: false, reason: "bad nonce" };
  if (typeof share.hash !== "string" || !/^[0-9a-f]{64}$/i.test(share.hash)) return { ok: false, reason: "bad hash" };
  if (typeof share.jobId !== "string" || share.jobId.length === 0) return { ok: false, reason: "bad jobId" };
  if (job && share.jobId !== job.id) return { ok: false, reason: "job mismatch" };
  if (share._seen) return { ok: false, reason: "replayed" };
  const prefix = "0".repeat(minDifficulty);
  if (!share.hash.toLowerCase().startsWith(prefix)) return { ok: false, reason: "low difficulty" };
  return { ok: true };
}

export function handleJob(job) {
  if (!job || typeof job.id !== "string") throw new Error("bad job");
  return { id: job.id, target: job.target ?? "0".repeat(64), template: job.template ?? {} };
}

export function isReplayed(seenSet, shareKey) {
  if (seenSet.has(shareKey)) return true;
  seenSet.add(shareKey);
  return false;
}
