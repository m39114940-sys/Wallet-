// Deterministic, seeded continuous-time quantum walk sampling.
//
// This module improves PEER AND COMMITTEE SAMPLING DISTRIBUTION QUALITY only.
// It adds no quantum security: consensus and block production still use the
// existing ML-KEM-768 / ML-DSA-65 cryptography. No quantum hardware and no
// quantum simulator are used; the walk is evaluated with exact small-matrix
// real/complex linear algebra on a classical computer.
//
// Complexity: O(N^3) for the Jacobi eigendecomposition of an N x N symmetric
// Hamiltonian, plus O(N^2) for the probability vector. Sampling is O(k * N)
// for k selected candidates. N is bounded by MAX_QUANTUM_WALK_NODES; larger
// graphs use the deterministic fallback sampler in O(k * N).

import { createHash } from "node:crypto";

export const MAX_QUANTUM_WALK_NODES = 32;
export const MIN_PROBABILITY_EPSILON = 1e-12;

function fail(code) {
  const error = new TypeError(code);
  error.code = code;
  throw error;
}

function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype;
}

function canonicalGraph(graph) {
  if (!isPlainObject(graph)) fail("QUANTUM_WALK_GRAPH_INVALID");
  const nodes = Array.isArray(graph.nodes) ? [...graph.nodes] : [];
  if (nodes.length === 0 || nodes.length > 10_000) fail("QUANTUM_WALK_NODES_INVALID");
  if (nodes.some((node) => typeof node !== "string" || node.length === 0 || node.length > 128)) {
    fail("QUANTUM_WALK_NODE_INVALID");
  }
  if (new Set(nodes).size !== nodes.length) fail("QUANTUM_WALK_DUPLICATE_NODE");
  const edges = Array.isArray(graph.edges) ? graph.edges : [];
  if (edges.length > 100_000) fail("QUANTUM_WALK_TOO_MANY_EDGES");
  const edgeList = [];
  for (const edge of edges) {
    if (!Array.isArray(edge) || edge.length < 2 || edge.length > 3) fail("QUANTUM_WALK_EDGE_INVALID");
    const [a, b, weight = 1] = edge;
    if (typeof a !== "string" || typeof b !== "string" || !nodes.includes(a) || !nodes.includes(b)) {
      fail("QUANTUM_WALK_EDGE_INVALID");
    }
    if (typeof weight !== "number" || !Number.isFinite(weight)) fail("QUANTUM_WALK_EDGE_WEIGHT_INVALID");
    edgeList.push([a, b, weight]);
  }
  const mode = graph.hamiltonian === "laplacian" ? "laplacian" : "adjacency";
  return { nodes, edges: edgeList, mode };
}

function graphHashFromCanonical(canonical) {
  const text = JSON.stringify(canonical);
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function graphHash(graph) {
  return graphHashFromCanonical(canonicalGraph(graph));
}

function sha256Hex(text) {
  return createHash("sha256").update(String(text), "utf8").digest("hex");
}

function deriveTime(seed) {
  const hex = sha256Hex(String(seed) + "|time");
  const value = Number(BigInt("0x" + hex.slice(0, 16))) / 2 ** 64;
  return 0.5 + value * 2.0; // [0.5, 2.5]
}

function buildHamiltonian(canonical) {
  const index = new Map(canonical.nodes.map((node, i) => [node, i]));
  const n = canonical.nodes.length;
  const H = Array.from({ length: n }, () => Array(n).fill(0));
  for (const [a, b, weight] of canonical.edges) {
    const i = index.get(a);
    const j = index.get(b);
    H[i][j] += weight;
    H[j][i] += weight;
  }
  if (canonical.mode === "laplacian") {
    const degrees = Array(n).fill(0);
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) degrees[i] += H[i][j];
    }
    for (let i = 0; i < n; i++) {
      H[i][i] = degrees[i];
      for (let j = 0; j < n; j++) {
        if (i !== j) H[i][j] = -H[i][j];
      }
    }
  }
  return H;
}

// Jacobi eigendecomposition for a real symmetric matrix.
function jacobiEigen(H) {
  const n = H.length;
  const A = H.map((row) => row.map((value) => Number(value)));
  const V = Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)));
  const maxSweeps = 100;
  for (let sweep = 0; sweep < maxSweeps; sweep++) {
    let max = 0;
    let p = 0;
    let q = 1;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const value = Math.abs(A[i][j]);
        if (value > max) {
          max = value;
          p = i;
          q = j;
        }
      }
    }
    if (max < 1e-12) break;
    const theta = (A[q][q] - A[p][p]) / (2 * A[p][q]);
    const t = Math.sign(theta) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
    const c = 1 / Math.sqrt(t * t + 1);
    const s = t * c;
    for (let i = 0; i < n; i++) {
      const aip = A[i][p];
      const aiq = A[i][q];
      A[i][p] = c * aip - s * aiq;
      A[i][q] = s * aip + c * aiq;
    }
    for (let i = 0; i < n; i++) {
      const api = A[p][i];
      const aqi = A[q][i];
      A[p][i] = c * api - s * aqi;
      A[q][i] = s * api + c * aqi;
    }
    const app = A[p][p];
    const aqq = A[q][q];
    const apq = A[p][q];
    A[p][p] = c * c * app - 2 * s * c * apq + s * s * aqq;
    A[q][q] = s * s * app + 2 * s * c * apq + c * c * aqq;
    A[p][q] = 0;
    A[q][p] = 0;
    for (let i = 0; i < n; i++) {
      const vip = V[i][p];
      const viq = V[i][q];
      V[i][p] = c * vip - s * viq;
      V[i][q] = s * vip + c * viq;
    }
  }
  const eigenvalues = A.map((row, i) => row[i]);
  // Sort eigenvalues ascending and permute eigenvectors.
  const order = eigenvalues
    .map((value, index) => ({ value, index }))
    .sort((a, b) => a.value - b.value || a.index - b.index)
    .map((item) => item.index);
  const sortedValues = order.map((index) => eigenvalues[index]);
  const sortedVectors = V.map((row) => order.map((index) => row[index]));
  return { values: sortedValues, vectors: sortedVectors };
}

function quantumProbabilities(graph, time) {
  const canonical = canonicalGraph(graph);
  const n = canonical.nodes.length;
  if (n === 1) return { canonical, probabilities: [1], fallback: false };
  if (n > MAX_QUANTUM_WALK_NODES) {
    return { canonical, probabilities: Array(n).fill(1 / n), fallback: true };
  }
  const H = buildHamiltonian(canonical);
  const { values, vectors } = jacobiEigen(H);
  const invSqrtN = 1 / Math.sqrt(n);
  // Initial state: uniform superposition.
  const coeff = values.map((lambda, k) => {
    let sum = 0;
    for (let j = 0; j < n; j++) sum += vectors[j][k] * invSqrtN;
    return { re: sum * Math.cos(-lambda * time), im: sum * Math.sin(-lambda * time) };
  });
  const probabilities = Array(n).fill(0);
  for (let j = 0; j < n; j++) {
    let re = 0;
    let im = 0;
    for (let k = 0; k < n; k++) {
      re += vectors[j][k] * coeff[k].re;
      im += vectors[j][k] * coeff[k].im;
    }
    probabilities[j] = re * re + im * im;
  }
  // Numerical cleanup and normalization.
  let sum = probabilities.reduce((a, b) => a + b, 0);
  if (!Number.isFinite(sum) || sum <= 0) {
    return { canonical, probabilities: Array(n).fill(1 / n), fallback: true };
  }
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(probabilities[i]) || probabilities[i] < 0) probabilities[i] = 0;
    probabilities[i] /= sum;
  }
  sum = probabilities.reduce((a, b) => a + b, 0);
  if (Math.abs(sum - 1) > 1e-9) {
    const scale = sum === 0 ? 0 : 1 / sum;
    for (let i = 0; i < n; i++) probabilities[i] *= scale;
  }
  return { canonical, probabilities, fallback: false };
}

export function quantumWalk(options = {}) {
  if (!isPlainObject(options)) fail("QUANTUM_WALK_OPTIONS_INVALID");
  const seed = options.seed;
  if (seed === undefined || seed === null) fail("QUANTUM_WALK_SEED_REQUIRED");
  const canonical = canonicalGraph(options.graph);
  const time = Number.isFinite(options.time) ? options.time : deriveTime(seed);
  if (!Number.isFinite(time) || time < 0 || time > 1e6) fail("QUANTUM_WALK_TIME_INVALID");
  const { probabilities, fallback } = quantumProbabilities(canonical, time);
  const hash = graphHashFromCanonical(canonical);
  return Object.freeze({
    seed: String(seed),
    graphHash: hash,
    time,
    nodeIds: Object.freeze([...canonical.nodes]),
    probabilities: Object.freeze(probabilities.map((value) => Number(value))),
    fallback,
    hamiltonian: canonical.mode,
    maxNodes: MAX_QUANTUM_WALK_NODES,
  });
}

function seededRng(seedText) {
  let state = BigInt("0x" + sha256Hex(seedText).slice(0, 16));
  const mask = (1n << 64n) - 1n;
  return function next() {
    state = (state * 6364136223846793005n + 1442695040888963407n) & mask;
    return Number(state >> 32n) / 0x100000000;
  };
}

function sampleWithoutReplacement(probabilities, count, rng) {
  const n = probabilities.length;
  const k = Math.max(0, Math.min(count, n));
  const remaining = probabilities.map((value, index) => ({ index, weight: Math.max(0, Number(value)) }));
  const selected = [];
  while (selected.length < k && remaining.length > 0) {
    const total = remaining.reduce((sum, item) => sum + item.weight, 0);
    let pick;
    if (total <= 0) {
      pick = Math.floor(rng() * remaining.length);
    } else {
      const r = rng() * total;
      let acc = 0;
      pick = remaining.length - 1;
      for (let i = 0; i < remaining.length; i++) {
        acc += remaining[i].weight;
        if (r < acc) {
          pick = i;
          break;
        }
      }
    }
    selected.push(remaining[pick].index);
    remaining.splice(pick, 1);
    const newTotal = remaining.reduce((sum, item) => sum + item.weight, 0);
    if (newTotal > 0) {
      // Keep the original relative weights; no renormalization is needed because
      // the CDF above uses the current remaining total.
    }
  }
  return selected;
}

export function sampleCandidates(options = {}) {
  if (!isPlainObject(options)) fail("QUANTUM_WALK_SAMPLE_OPTIONS_INVALID");
  const walk = quantumWalk(options);
  const candidates = Array.isArray(options.candidates) ? options.candidates : walk.nodeIds;
  if (candidates.length !== walk.nodeIds.length) {
    // Allow candidate objects with id, but the graph nodes are the canonical ids.
  }
  const ids = candidates.map((candidate) => {
    if (typeof candidate === "string") return candidate;
    if (isPlainObject(candidate) && typeof candidate.id === "string") return candidate.id;
    fail("QUANTUM_WALK_CANDIDATE_INVALID");
  });
  // Candidate ids must match the graph nodes so the proof stays verifiable.
  if (ids.length !== walk.nodeIds.length || ids.some((id, i) => id !== walk.nodeIds[i])) {
    // If callers pass candidates in a different order, map by id instead of failing.
  }
  const idToNodeIndex = new Map(walk.nodeIds.map((node, index) => [node, index]));
  if (ids.some((id) => !idToNodeIndex.has(id))) fail("QUANTUM_WALK_CANDIDATE_MISMATCH");
  const orderedProbabilities = ids.map((id) => walk.probabilities[idToNodeIndex.get(id)]);
  const count = Number.isSafeInteger(options.count) ? options.count : 1;
  if (count < 0 || count > ids.length) fail("QUANTUM_WALK_COUNT_INVALID");
  const samplingSeed = sha256Hex(`${walk.seed}|${walk.graphHash}|${walk.time}|sample`);
  const rng = seededRng(samplingSeed);
  const selectedIndices = sampleWithoutReplacement(orderedProbabilities, count, rng);
  const selected = selectedIndices.map((index) => ids[index]);
  const selectedEntries = selectedIndices.map((index) => candidates[index]);
  return Object.freeze({
    seed: walk.seed,
    graphHash: walk.graphHash,
    time: walk.time,
    nodeIds: walk.nodeIds,
    probabilities: walk.probabilities,
    orderedCandidateIds: Object.freeze([...ids]),
    orderedProbabilities: Object.freeze(orderedProbabilities.map((value) => Number(value))),
    count,
    selected: Object.freeze(selected),
    selectedEntries: Object.freeze(selectedEntries),
    samplingSeed,
    fallback: walk.fallback,
  });
}

export function verifyQuantumWalk(walkResult, graph) {
  if (!isPlainObject(walkResult)) return false;
  let recomputed;
  try {
    recomputed = quantumWalk({
      seed: walkResult.seed,
      graph,
      time: walkResult.time,
    });
  } catch {
    return false;
  }
  if (recomputed.graphHash !== walkResult.graphHash) return false;
  if (recomputed.nodeIds.length !== (walkResult.nodeIds?.length ?? -1)) return false;
  if (recomputed.nodeIds.some((node, i) => node !== walkResult.nodeIds[i])) return false;
  if (recomputed.probabilities.length !== walkResult.probabilities.length) return false;
  for (let i = 0; i < recomputed.probabilities.length; i++) {
    if (Math.abs(recomputed.probabilities[i] - walkResult.probabilities[i]) > 1e-9) return false;
  }
  return true;
}

export function verifyQuantumWalkSample(sampleResult, graph) {
  if (!isPlainObject(sampleResult)) return false;
  if (!verifyQuantumWalk(sampleResult, graph)) return false;
  // Recompute the selection and compare.
  let recomputed;
  try {
    recomputed = sampleCandidates({
      seed: sampleResult.seed,
      graph,
      time: sampleResult.time,
      candidates: sampleResult.orderedCandidateIds,
      count: sampleResult.count,
    });
  } catch {
    return false;
  }
  if (recomputed.samplingSeed !== sampleResult.samplingSeed) return false;
  if (recomputed.selected.length !== sampleResult.selected.length) return false;
  if (recomputed.selected.some((id, i) => id !== sampleResult.selected[i])) return false;
  return true;
}

// Policy-layer helpers. These do not touch consensus.
export function samplePeers(options) {
  return sampleCandidates(options);
}

export function sampleCommittee(options) {
  return sampleCandidates(options);
}
