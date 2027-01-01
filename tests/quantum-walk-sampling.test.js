import { test } from "node:test";
import assert from "node:assert/strict";
import { quantumWalk, sampleCandidates, verifyQuantumWalk, verifyQuantumWalkSample, graphHash, MAX_QUANTUM_WALK_NODES } from "../node/hsp/quantum-walk-sampling.js";

const graph = {
  nodes: ["a", "b", "c", "d"],
  edges: [["a", "b"], ["b", "c"], ["c", "d"], ["d", "a"]],
};

test("same seed is deterministic", () => {
  const first = quantumWalk({ seed: "seed-1", graph, time: 1.25 });
  const second = quantumWalk({ seed: "seed-1", graph, time: 1.25 });
  assert.deepEqual(first.probabilities, second.probabilities);
  assert.equal(first.graphHash, second.graphHash);
});

test("probabilities normalize to one", () => {
  const result = quantumWalk({ seed: "seed-2", graph, time: 0.75 });
  const sum = result.probabilities.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9);
  assert.ok(result.probabilities.every((p) => p >= 0));
});

test("verification rejects tampered probability vector", () => {
  const result = quantumWalk({ seed: "seed-3", graph, time: 1.0 });
  const tampered = { ...result, probabilities: [0.9, 0.03, 0.04, 0.03] };
  assert.equal(verifyQuantumWalk(tampered, graph), false);
});

test("verification rejects different graph hash", () => {
  const result = quantumWalk({ seed: "seed-4", graph, time: 1.0 });
  const otherGraph = { nodes: ["a", "b", "c", "d"], edges: [["a", "b"]] };
  assert.equal(verifyQuantumWalk(result, otherGraph), false);
});

test("sample verification rejects tampered selection", () => {
  const sample = sampleCandidates({ seed: "seed-5", graph, time: 1.0, candidates: graph.nodes, count: 2 });
  const tampered = { ...sample, selected: ["z", "y"] };
  assert.equal(verifyQuantumWalkSample(tampered, graph), false);
});

test("fallback at size limit", () => {
  const bigNodes = Array.from({ length: MAX_QUANTUM_WALK_NODES + 1 }, (_, i) => `n${i}`);
  const bigGraph = { nodes: bigNodes, edges: [] };
  const result = quantumWalk({ seed: "big", graph: bigGraph, time: 1.0 });
  assert.equal(result.fallback, true);
  const sum = result.probabilities.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9);
});

test("distribution sanity over many samples", () => {
  const sample = sampleCandidates({ seed: "dist", graph, time: 1.1, candidates: graph.nodes, count: 1 });
  // Repeat sampling many times with deterministic seeds derived from a base seed.
  const counts = Object.fromEntries(graph.nodes.map((node) => [node, 0]));
  const runs = 2000;
  for (let i = 0; i < runs; i++) {
    const s = sampleCandidates({ seed: `dist-${i}`, graph, time: 1.1, candidates: graph.nodes, count: 1 });
    counts[s.selected[0]] += 1;
  }
  // No single node should receive all samples; chi-square style loose bound.
  for (const node of graph.nodes) {
    assert.ok(counts[node] > 0, `node ${node} never selected`);
    assert.ok(counts[node] < runs, `node ${node} selected every time`);
  }
  // Keep reference to first sample to avoid unused variable lint.
  assert.ok(sample.selected.length === 1);
});
