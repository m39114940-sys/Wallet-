import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdmissionChallenge, admissionWorkDigest } from "../node/p2p-admission-hashcash.js";
import { DurableAdmissionReplayLedger } from "../node/durable-admission-replay-ledger.js";
import { authorizeP2PAdmission } from "../node/p2p-admission-gate.js";

const secret = Buffer.alloc(32, 9);
const payloadDigest = createHash("sha256").update("expensive-operation").digest("hex");
const scope = { chainId: "snn-testnet", purpose: "snapshot-request", payloadDigest };
function solve(challenge) {
  for (let i = 0; i < 2 ** 18; i++) {
    const nonce = i.toString(16).padStart(32, "0");
    const digest = admissionWorkDigest(challenge, nonce);
    if (digest.startsWith("0")) return nonce;
  }
  throw new Error("solver exhausted");
}
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "snn-admission-gate-"));
  const path = join(dir, "replay.jsonl");
  const ledger = new DurableAdmissionReplayLedger(path);
  return { dir, ledger, cleanup() { ledger.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("gate verifies work then durably consumes nonce before authorizing operation", () => {
  const f = setup();
  try {
    const challenge = createAdmissionChallenge({ ...scope, secret, difficultyBits: 4, nowMs: 1000 });
    const solutionNonce = solve(challenge);
    const result = authorizeP2PAdmission({
      secret, challenge, solutionNonce, expectedChainId: scope.chainId,
      expectedPurpose: scope.purpose, expectedPayloadDigest: scope.payloadDigest,
      ledger: f.ledger, nowMs: 1100,
    });
    assert.equal(result.accepted, true);
    assert.equal(result.replaySequence, 1);
    assert.throws(() => authorizeP2PAdmission({
      secret, challenge, solutionNonce, expectedChainId: scope.chainId,
      expectedPurpose: scope.purpose, expectedPayloadDigest: scope.payloadDigest,
      ledger: f.ledger, nowMs: 1100,
    }), /ADMISSION_REPLAY_DETECTED/);
  } finally { f.cleanup(); }
});

test("gate fails closed when ledger does not return a committed acceptance", () => {
  const challenge = createAdmissionChallenge({ ...scope, secret, difficultyBits: 1, nowMs: 1000 });
  const solutionNonce = solve(challenge);
  let invoked = false;
  const hostileResult = {
    accepted: false,
    sequence: 1,
    recordHash: "a".repeat(64),
  };
  Object.defineProperty(hostileResult, "accepted", {
    enumerable: true,
    get() { invoked = true; return true; },
  });
  const fakeLedger = { consume: () => hostileResult };
  assert.throws(() => authorizeP2PAdmission({
    secret, challenge, solutionNonce, expectedChainId: scope.chainId,
    expectedPurpose: scope.purpose, expectedPayloadDigest: scope.payloadDigest,
    ledger: fakeLedger, nowMs: 1100,
  }), /ADMISSION_GATE_INPUT_INVALID/);
  assert.equal(invoked, false);
  assert.throws(() => authorizeP2PAdmission({
    secret, challenge, solutionNonce, expectedChainId: scope.chainId,
    expectedPurpose: scope.purpose, expectedPayloadDigest: scope.payloadDigest,
    ledger: { consume: () => ({ accepted: false, sequence: 1, recordHash: "a".repeat(64) }) },
    nowMs: 1100,
  }), /ADMISSION_GATE_LEDGER_INVALID/);
});

test("gate rejects invalid proof without consuming nonce", () => {
  const f = setup();
  try {
    const challenge = createAdmissionChallenge({ ...scope, secret, difficultyBits: 8, nowMs: 1000 });
    assert.throws(() => authorizeP2PAdmission({
      secret, challenge, solutionNonce: "0".repeat(32),
      expectedChainId: scope.chainId, expectedPurpose: scope.purpose,
      expectedPayloadDigest: scope.payloadDigest, ledger: f.ledger, nowMs: 1100,
    }), /ADMISSION_WORK_INSUFFICIENT/);
    assert.equal(f.ledger.size, 0);
  } finally { f.cleanup(); }
});
