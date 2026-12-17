import { test } from "node:test";
import assert from "node:assert/strict";
import { headerPreimage, workHash } from "../chain/pow.js";
import {
  HEADER_V2_DOMAIN,
  HEADER_V2_FIELDS,
  JOB_V2_DOMAIN,
  headerPreimageV2,
  jobCommitmentV2,
  workHashV2,
  validateWorkV2,
} from "../chain/pow-header-v2.js";

const hex = (c) => c.repeat(64);
const EASY = 1n << 255n; // about half of all hashes meet this target, so searching is quick
const CHAIN = "snn-pow-v2-test";

function header(overrides = {}) {
  return {
    chainId: CHAIN,
    height: 7,
    parentHash: hex("a"),
    txRoot: hex("b"),
    evidenceRoot: hex("c"),
    evmTxsRoot: hex("d"),
    stateRoot: hex("e"),
    timestamp: 1_700_000_000,
    target: EASY,
    nonce: 0,
    ...overrides,
  };
}

function mineV2(base) {
  for (let nonce = 0; nonce < 10_000; nonce++) {
    const candidate = { ...base, nonce };
    if (workHashV2(candidate) <= base.target) return candidate;
  }
  throw new Error("no nonce found in test");
}

const CHANGES = {
  chainId: "snn-other",
  height: 8,
  parentHash: hex("1"),
  txRoot: hex("2"),
  evidenceRoot: hex("3"),
  evmTxsRoot: hex("4"),
  stateRoot: hex("5"),
  timestamp: 1_700_000_001,
  target: EASY - 1n,
  nonce: 1,
};

test("field set is exactly the ten committed fields", () => {
  assert.deepEqual([...HEADER_V2_FIELDS].sort(), Object.keys(CHANGES).sort());
});

test("changing any committed field changes the preimage and the hash", () => {
  const base = header();
  const baseHash = workHashV2(base);
  for (const [key, value] of Object.entries(CHANGES)) {
    const changed = header({ [key]: value });
    assert.notEqual(headerPreimageV2(changed).toString(), headerPreimageV2(base).toString(), key);
    assert.notEqual(workHashV2(changed), baseHash, key);
  }
});

test("a null stateRoot is committed and differs from a 64-hex stateRoot", () => {
  const withState = headerPreimageV2(header());
  const withoutState = headerPreimageV2(header({ stateRoot: null }));
  assert.notEqual(withState.toString(), withoutState.toString());
});

test("work mined for one block is rejected after its evidence, EVM or state root changes", () => {
  const mined = mineV2(header());
  assert.equal(validateWorkV2(mined, EASY, CHAIN), workHashV2(mined));
  for (const key of ["evidenceRoot", "evmTxsRoot", "stateRoot"]) {
    // Tampering alone leaves a hash that may still meet the target by chance. Keep the tampered
    // header but pick a nonce whose hash exceeds the target, so the rejection is deterministic.
    let tampered = { ...mined, [key]: hex("f") };
    let nonce = 0;
    while (workHashV2({ ...tampered, nonce }) <= EASY) nonce++;
    tampered = { ...tampered, nonce };
    assert.throws(() => validateWorkV2(tampered, EASY, CHAIN), (err) => err.code === "POW_INVALID", key);
  }
});

test("domain separation: a v2 preimage is never a v1 preimage", () => {
  const v1 = headerPreimage({ chainId: CHAIN, height: 7, parentHash: hex("a"), merkleRoot: hex("b"), timestamp: 1, target: EASY, nonce: 0 });
  const v2 = headerPreimageV2(header({ timestamp: 1 }));
  assert.ok(v2.toString().includes(HEADER_V2_DOMAIN));
  assert.notEqual(v1.toString(), v2.toString());
  assert.notEqual(workHash({ chainId: CHAIN, height: 7, parentHash: hex("a"), merkleRoot: hex("b"), timestamp: 1, target: EASY, nonce: 0 }), workHashV2(header({ timestamp: 1, nonce: 0 })));
});

test("missing and unknown fields are rejected, never ignored", () => {
  const withoutEvidence = header();
  delete withoutEvidence.evidenceRoot;
  assert.throws(() => headerPreimageV2(withoutEvidence), (err) => err.code === "POW_V2_MISSING_FIELD");
  assert.throws(() => headerPreimageV2(header({ extra: 1 })), (err) => err.code === "POW_V2_UNKNOWN_FIELD");
});

test("malformed values are rejected", () => {
  const bad = [
    { parentHash: hex("A") },
    { parentHash: "ab" },
    { txRoot: 5 },
    { stateRoot: "" },
    { height: -1 },
    { height: 1.5 },
    { timestamp: Number.MAX_SAFE_INTEGER + 1 },
    { nonce: 2 ** 53 },
    { target: 0n },
    { target: 1n << 256n },
    { target: 5 },
    { chainId: "" },
  ];
  for (const overrides of bad) {
    assert.throws(() => headerPreimageV2(header(overrides)), (err) => err instanceof Error && typeof err.code === "string", JSON.stringify(overrides, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
  }
});

test("validateWorkV2 reports wrong chain and wrong target with the v1 codes", () => {
  const mined = mineV2(header());
  assert.throws(() => validateWorkV2(mined, EASY, "snn-other"), (err) => err.code === "POW_WRONG_CHAIN");
  assert.throws(() => validateWorkV2(mined, EASY - 1n, CHAIN), (err) => err.code === "POW_BAD_TARGET");
});

test("a mining job id ignores nonce and changes when any other committed field changes", () => {
  const base = header();
  const id = jobCommitmentV2(base);
  assert.equal(jobCommitmentV2({ ...base, nonce: 99 }), id);
  assert.equal(id.length, 64);
  assert.match(id, /^[0-9a-f]{64}$/);
  for (const [key, value] of Object.entries(CHANGES)) {
    if (key === "nonce") continue;
    assert.notEqual(jobCommitmentV2(header({ [key]: value })), id, key);
  }
  assert.ok(headerPreimageV2(base).toString().includes(HEADER_V2_DOMAIN));
  assert.ok(!headerPreimageV2(base).toString().includes(JOB_V2_DOMAIN));
});
