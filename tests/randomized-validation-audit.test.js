import test from 'node:test';
import assert from 'node:assert/strict';
import { runSimulation } from '../scripts/simulate-randomized-validation-audit.mjs';

test('random transaction ordering does not preferentially select high-value transfers', () => {
  const { results } = runSimulation({ trials: 10000, population: 100, largeCount: 20, perBlock: 25, auditSample: 45, seed: 20261221 });
  assert.ok(Math.abs(results.meanLargeTransactionsInFirstBlock - 5) < 0.15);
  assert.equal(results.meanFirstBlockTransactions, 25);
});

test('configured blocks include every eligible transaction exactly once', () => {
  const { results } = runSimulation({ trials: 1000, population: 100, largeCount: 20, perBlock: 25, auditSample: 45, seed: 20261221 });
  assert.equal(results.allTransactionsIncludedWithinConfiguredBlocksRate, 1);
  assert.equal(results.duplicateSelectionRate, 0);
});

test('audit sampling probability matches the hypergeometric calculation', () => {
  const { results } = runSimulation({ trials: 10000, population: 100, largeCount: 20, perBlock: 25, auditSample: 45, seed: 20261221 });
  assert.ok(Math.abs(results.auditDetectionRateWhenFiveOfOneHundredAreBad - results.exactAuditDetectionProbabilityFiveBad) < 0.015);
  assert.ok(Math.abs(results.auditDetectionRateWhenOneOfOneHundredIsBad - results.exactAuditDetectionProbabilityOneBad) < 0.015);
});

test('invalid simulation inputs are rejected', () => {
  assert.throws(() => runSimulation({ population: 100, largeCount: 101 }));
  assert.throws(() => runSimulation({ auditSample: 101 }));
});
