// One mathematical system for anti-prediction inside the P2P protocols.
//
// The round beacon fixes the randomness, the quantum walk turns it into a
// sampling distribution, and the timing helpers remove fixed fingerprints.
// This is a sampling/P2P/policy layer only. It does not change consensus,
// Genesis, block production, validator selection or the SNN economy.

import { createHash } from "node:crypto";
import * as beacon from "./round-beacon.js";
import * as quantumWalk from "./hsp/quantum-walk-sampling.js";

export * from "./round-beacon.js";
export * from "./hsp/quantum-walk-sampling.js";

export const PREDICTABILITY_MATH_LAYER_VERSION = 1;

export function selectWithBeacon(options = {}) {
  const roundId = options.roundId ?? options.round ?? options.jobId ?? `round-${Date.now()}`;
  const chainId = options.chainId ?? "default";
  const participants = Array.isArray(options.participants) ? options.participants : [];
  const values = Array.isArray(options.values) ? options.values : participants.map((_, index) => options.seed ?? index);
  const nonces = Array.isArray(options.nonces) ? options.nonces : participants.map((_, index) => index + 1);
  const b = beacon.createRoundBeacon({ roundId, chainId, participants });
  for (let index = 0; index < participants.length; index += 1) {
    b.commit(participants[index], values[index], nonces[index]);
    b.reveal(participants[index], values[index], nonces[index]);
  }
  const seed = b.seed;
  const graph = options.graph ?? {
    nodes: participants.map(String),
    edges: completeEdges(participants.map(String)),
    hamiltonian: "adjacency",
  };
  const sample = quantumWalk.sampleCandidates({
    seed,
    graph,
    candidates: options.candidates ?? participants,
    count: Number.isSafeInteger(options.count) ? options.count : 1,
    time: options.time,
  });
  const verified = quantumWalk.verifyQuantumWalkSample(sample, graph) && beacon.verifyBeacon(b);
  if (!verified) throw new Error("PREDICTABILITY_PROOF_INVALID");
  return Object.freeze({ beacon: b, seed, graphHash: sample.graphHash, time: sample.time, sample, verified });
}

function completeEdges(nodes) {
  const edges = [];
  for (let i = 0; i < nodes.length; i += 1) {
    for (let j = i + 1; j < nodes.length; j += 1) {
      edges.push([nodes[i], nodes[j], 1]);
    }
  }
  return edges;
}

export function verifySelection(selection, graph) {
  if (!selection || !selection.sample) return false;
  const g = graph ?? null;
  if (!g) return selection.beacon ? beacon.verifyBeacon(selection.beacon) : true;
  return quantumWalk.verifyQuantumWalkSample(selection.sample, g) &&
    (selection.beacon ? beacon.verifyBeacon(selection.beacon) : true);
}

export function boundedJitter(maxMs, seed = 0) {
  const bound = Number.isFinite(maxMs) && maxMs >= 0 ? Math.min(maxMs, 1000) : 0;
  if (bound === 0) return 0;
  const text = String(seed);
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) {
    hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  }
  return (hash % (bound + 1));
}

export function staggeredDelay(index, maxMs = 50) {
  const safeIndex = Number.isSafeInteger(index) && index >= 0 ? index : 0;
  const bound = Number.isFinite(maxMs) && maxMs >= 0 ? Math.min(maxMs, 1000) : 0;
  return Math.min(bound, safeIndex * 10);
}

export function jitteredInterval(baseMs, jitterMs = 0, seed = 0) {
  const base = Number.isFinite(baseMs) && baseMs > 0 ? baseMs : 1000;
  return base + boundedJitter(jitterMs, seed);
}

export default {
  ...beacon,
  ...quantumWalk,
  selectWithBeacon,
  verifySelection,
  boundedJitter,
  staggeredDelay,
  jitteredInterval,
};
