import { createHash } from 'node:crypto';

function rng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function choose(array, count, random) {
  const copy = [...array];
  for (let i = 0; i < count; i++) {
    const j = i + Math.floor(random() * (copy.length - i));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, count);
}

function combination(n, k) {
  if (k < 0 || k > n) return 0;
  let value = 1;
  for (let i = 1; i <= Math.min(k, n - k); i++) value = value * (n - i + 1) / i;
  return value;
}

function detectionProbability(population, bad, sample) {
  if (bad === 0 || sample === 0) return 0;
  if (population - bad < sample) return 1;
  return 1 - combination(population - bad, sample) / combination(population, sample);
}

export function runSimulation({ trials = 10000, population = 100, largeCount = 20, perBlock = 25, auditSample = 45, seed = 20261221 } = {}) {
  if (!Number.isInteger(trials) || trials < 1 || population < 1 || largeCount < 0 || largeCount > population || perBlock < 1 || perBlock > population || auditSample < 0 || auditSample > population) {
    throw new Error('Invalid simulation parameters');
  }
  let largeInFirstBlock = 0;
  let firstBlockCount = 0;
  let allIncluded = 0;
  let duplicateSelections = 0;
  let committeeQuorum = 0;
  let detectedFive = 0;
  let detectedOne = 0;
  const digest = createHash('sha256').update(`${seed}:${trials}:${population}:${largeCount}:${perBlock}:${auditSample}`).digest('hex');
  const baseSeed = Number.parseInt(digest.slice(0, 8), 16) >>> 0;

  for (let t = 0; t < trials; t++) {
    const random = rng((baseSeed + t) >>> 0);
    const transactions = Array.from({ length: population }, (_, id) => ({ id, large: id < largeCount }));
    const order = choose(transactions, population, random);
    const firstBlock = order.slice(0, perBlock);
    firstBlockCount += firstBlock.length;
    largeInFirstBlock += firstBlock.filter(tx => tx.large).length;
    const included = order.slice(0, Math.min(population, perBlock * Math.ceil(population / perBlock)));
    allIncluded += included.length === population ? 1 : 0;
    duplicateSelections += new Set(order.map(tx => tx.id)).size === population ? 0 : 1;

    const validators = Array.from({ length: 30 }, (_, id) => id);
    const committee = choose(validators, 7, random);
    const votes = committee.filter(() => random() < 0.9).length;
    committeeQuorum += votes >= 5 ? 1 : 0;

    const fiveBad = new Set(choose(Array.from({ length: population }, (_, id) => id), 5, random));
    const oneBad = new Set([Math.floor(random() * population)]);
    const audit = choose(Array.from({ length: population }, (_, id) => id), auditSample, random);
    if (audit.some(id => fiveBad.has(id))) detectedFive++;
    if (audit.some(id => oneBad.has(id))) detectedOne++;
  }

  return {
    parameters: { trials, population, largeCount, perBlock, blocksRequired: Math.ceil(population / perBlock), auditSample, committeeSize: 7, quorum: 5, assumedIndependentVoteSuccess: 0.9, seed },
    results: {
      meanLargeTransactionsInFirstBlock: largeInFirstBlock / trials,
      expectedLargeShareInFirstBlock: largeCount / population,
      meanFirstBlockTransactions: firstBlockCount / trials,
      allTransactionsIncludedWithinConfiguredBlocksRate: allIncluded / trials,
      duplicateSelectionRate: duplicateSelections / trials,
      committeeQuorumRateUnderIllustrative90PercentIndependentVoteModel: committeeQuorum / trials,
      auditDetectionRateWhenFiveOfOneHundredAreBad: detectedFive / trials,
      auditDetectionRateWhenOneOfOneHundredIsBad: detectedOne / trials,
      exactAuditDetectionProbabilityFiveBad: detectionProbability(population, 5, auditSample),
      exactAuditDetectionProbabilityOneBad: detectionProbability(population, 1, auditSample),
    },
    limitations: [
      'This is a deterministic toy simulation, not a network protocol implementation or security proof.',
      'The 90% validator vote-success assumption is illustrative and independent; real Byzantine, correlated, and network-partition failures are not modeled.',
      'Transaction correctness is assumed to be checked fully by every full validator; random audit is supplemental only.',
      'No latency, bandwidth, CPU, storage, Sybil cost, cryptographic beacon bias, or economic validator-exit model is included.',
    ],
  };
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  process.stdout.write(`${JSON.stringify(runSimulation(), null, 2)}\\n`);
}
