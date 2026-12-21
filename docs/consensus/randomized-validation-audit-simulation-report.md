# Randomized Validation & Audit — Simulation Report

**Run date:** 2026-12-21  
**Artifact:** `scripts/simulate-randomized-validation-audit.mjs`  
**Test:** `tests/randomized-validation-audit.test.js`  
**Status:** deterministic toy simulation; not a network integration test or security proof.

## Configuration

| Parameter | Value |
|---|---:|
| Trials | 10,000 |
| Eligible transactions per daily batch | 100 |
| Large-value transactions (label only) | 20 |
| Transactions per block | 25 |
| Blocks to include all transactions | 4 |
| Supplemental audit sample | 45 |
| Illustrative committee | 7 |
| Illustrative quorum | 5 |
| Assumed independent per-member vote success | 90% |
| Seed | 20261221 |

Transaction value is deliberately not used in the ordering score. The 20 large transactions are labels used only to check whether random selection favors them.

## Results

| Metric | Result |
|---|---:|
| Mean large transactions in first 25-item block | 4.9878 |
| Expected value under neutral 20% share | 5.0000 |
| Mean first-block size | 25 |
| All 100 included within four configured blocks | 100% of trials |
| Duplicate transaction selection | 0% of trials |
| 7-member committee reaches 5 votes under illustrative 90% independent vote model | 97.43% of trials |
| Audit detects at least one bad item when 5/100 are bad | 95.49% of trials |
| Exact hypergeometric probability for 5/100, sample 45 | 95.3794% |
| Audit detects one bad item when 1/100 is bad | 44.61% of trials |
| Exact probability for 1/100, sample 45 | 45.00% |

Monte Carlo results are expected to differ slightly from exact probabilities because of finite trials.

## Interpretation

1. **No large-transfer preference was observed:** the first block averaged 4.9878 large transactions versus a neutral expectation of 5. This supports the narrow claim that value-independent random ordering does not systematically prefer the large-value label in this toy model.
2. **Capacity was sufficient in this scenario:** 4 blocks × 25 slots included all 100 eligible items, with no duplicate selections. This does not establish fairness under overload, changing fees, nonce dependencies, or censorship.
3. **Sampling is not complete validation:** a 45-item sample detects at least one of five bad items about 95.38% of the time, but detects a single bad item only 45% of the time. Therefore every full validator must still validate every transaction.
4. **The committee result is only a binomial illustration:** it assumes independent 90% per-member vote success. It does not model Byzantine coordination, correlated operators, equivocation, network partitions, adaptive corruption, or the actual SmartNode consensus state machine.

## Test execution

Command:

`node --test tests/randomized-validation-audit.test.js`

Expected/observed result in the isolated simulation workspace: **4 tests passed, 0 failed**.

The four tests check:
- value-neutral first-block selection within a statistical tolerance;
- all eligible transactions included exactly once when capacity covers the batch;
- Monte Carlo audit detection close to the exact hypergeometric probability;
- invalid parameter rejection.

## Important limitations

- The random generator is deterministic and suitable for reproducibility of this simulation only; it is **not** a cryptographic randomness beacon.
- No cryptographic VRF, threshold beacon, DKG, relay receipt, real mempool, BFT consensus, networking, block execution, or state root is implemented here.
- No latency, throughput, bandwidth, CPU, memory, energy, Sybil economics, adversarial scheduling, correlated validator failures, or validator profitability is modeled.
- The committee vote-success assumption is illustrative, not measured from SmartNode.
- The simulation does not validate the 97/2/1 fee split, the fixed reward rate, or long-term validator participation.

## Decision

**Simulation outcome: PASS for the narrow toy properties tested; INCONCLUSIVE for protocol security and economic sustainability.**

Keep this proposal documentation/simulation-only. Do not merge to main or activate consensus, transaction ordering, fee, reward, Genesis, Testnet, or Mainnet changes without a separate approved implementation and independent review.
