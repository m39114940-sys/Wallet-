// Policy-layer committee sampling.
//
// This module sits on top of consensus/operator-stake-policy.js and the
// deterministic quantum-walk sampler. It does not change consensus rules,
// Genesis, the SNN economy, block production or validator selection.

import * as quantumWalk from "../node/hsp/quantum-walk-sampling.js";
import * as beacon from "../node/round-beacon.js";

export { quantumWalk, beacon };

export function committeeGraph(candidateIds, edges = null) {
  const nodes = [...candidateIds].map(String);
  const graphEdges = Array.isArray(edges) ? edges : [];
  if (graphEdges.length === 0) {
    for (let i = 0; i < nodes.length; i += 1) {
      for (let j = i + 1; j < nodes.length; j += 1) {
        graphEdges.push([nodes[i], nodes[j], 1]);
      }
    }
  }
  return { nodes, edges: graphEdges, hamiltonian: "adjacency" };
}

export function sampleCommittee(options = {}) {
  const roundId = options.roundId ?? options.round ?? options.epoch ?? "committee";
  const chainId = options.chainId ?? "default";
  const candidates = Array.isArray(options.candidates) ? options.candidates : [];
  const ids = candidates.map((candidate) =>
    typeof candidate === "string" ? candidate : String(candidate?.id ?? candidate?.identity ?? candidate));
  if (ids.length === 0) throw new TypeError("COMMITTEE_CANDIDATES_REQUIRED");
  const seedSource = options.seed ?? options.beaconSeed ?? null;
  const b = options.beacon instanceof Object && typeof options.beacon.seed === "string"
    ? options.beacon
    : beacon.createRoundBeacon({ roundId, chainId, participants: ids });
  let seed = seedSource;
  if (!seed) {
    if (b instanceof beacon.RoundBeacon && b.commits.size === 0) {
      for (let index = 0; index < ids.length; index += 1) {
        b.commit(ids[index], options.values?.[index] ?? index, options.nonces?.[index] ?? index + 1);
        b.reveal(ids[index], options.values?.[index] ?? index, options.nonces?.[index] ?? index + 1);
      }
      seed = b.seed;
    } else {
      seed = typeof b.seed === "string" ? b.seed : beacon.beaconSeed(b);
    }
  }
  const graph = options.graph ?? committeeGraph(ids, options.edges);
  const count = Number.isSafeInteger(options.count) ? options.count : Math.max(1, Math.floor(ids.length / 3));
  const sample = quantumWalk.sampleCommittee({
    seed,
    graph,
    candidates: options.candidateObjects ?? ids,
    count,
    time: options.time,
  });
  const verified = quantumWalk.verifyQuantumWalkSample(sample, graph) && (b instanceof beacon.RoundBeacon ? b.verify() : beacon.verifyBeacon(b));
  if (!verified) throw new TypeError("COMMITTEE_SAMPLING_PROOF_INVALID");
  return Object.freeze({ roundId, chainId, seed, graph, graphHash: sample.graphHash, time: sample.time, sample, selected: sample.selected, selectedEntries: sample.selectedEntries, beacon: b, verified });
}

export function verifyCommitteeSampling(result, graph) {
  if (!result || !result.sample) return false;
  const g = graph ?? result.graph;
  if (!g) return false;
  return quantumWalk.verifyQuantumWalkSample(result.sample, g) &&
    (result.beacon ? (result.beacon instanceof beacon.RoundBeacon ? result.beacon.verify() : beacon.verifyBeacon(result.beacon)) : true);
}

export default { sampleCommittee, verifyCommitteeSampling, committeeGraph };
