import { test } from "node:test";
import assert from "node:assert/strict";
import { mine, validateWork } from "../chain/pow.js";

const chainId = "snn-legacy-pow-scope-test";
const target = 1n << 250n;
const base = {
  chainId,
  height: 9,
  parentHash: "11".repeat(32),
  merkleRoot: "22".repeat(32),
  timestamp: 1_700_000_000_001,
  target,
};

test("characterizes legacy PoW scope: evidence, EVM entries, and state root are outside its work preimage", () => {
  const proof = mine(base);
  const originalCandidate = {
    ...base,
    nonce: proof.nonce,
    evidenceRoot: "33".repeat(32),
    evmTxs: [{ hash: "44".repeat(32), value: "1" }],
    stateRoot: "55".repeat(32),
  };
  assert.doesNotThrow(() => validateWork(originalCandidate, target, chainId));

  const mutatedCandidate = {
    ...originalCandidate,
    evidenceRoot: "66".repeat(32),
    evmTxs: [{ hash: "77".repeat(32), value: "999" }],
    stateRoot: "88".repeat(32),
  };
  // This is an explicit characterization of the legacy verifier's limited scope,
  // not an endorsement. The v2 upgrade must invert this expectation for each field.
  assert.doesNotThrow(() => validateWork(mutatedCandidate, target, chainId));
});
