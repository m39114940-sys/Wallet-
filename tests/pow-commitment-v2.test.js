import { test } from "node:test";
import assert from "node:assert/strict";
import {
  commitmentDigestV2,
  headerPreimageV2,
  validateWorkV2,
  workHashV2,
  assertPowV2ActivationAllowed,
  POW_V2_ACTIVATION,
} from "../chain/pow-commitment-v2.js";

const H = (c) => c.repeat(64);
const TARGET = (1n << 240n) - 1n; // strict enough that a mutated header is rejected in practice.

function mineHeader(overrides = {}) {
  const base = {
    chainId: "snn-testnet",
    height: 42,
    prevHash: H("a"),
    merkleRoot: H("b"),
    evidenceRoot: H("c"),
    timestamp: 1_700_000_000_000,
    target: TARGET,
    nonce: 0,
    ...overrides,
  };
  for (let nonce = 0; nonce < 5_000_000; nonce += 1) {
    const candidate = { ...base, nonce };
    if (workHashV2(candidate) <= TARGET) return candidate;
  }
  throw new Error("mining fixture failed");
}

test("the commitment is inactive until a reviewed upgrade activates it", () => {
  assert.equal(POW_V2_ACTIVATION, "inactive");
  assert.throws(() => assertPowV2ActivationAllowed(), { code: "POW_V2_NOT_ACTIVATED" });
  assert.throws(() => validateWorkV2(mineHeader(), TARGET, "snn-testnet"), { code: "POW_V2_NOT_ACTIVATED" });
});

test("changing any committed field changes the preimage and the hash", () => {
  const original = mineHeader();
  const before = workHashV2(original);
  const mutations = {
    chainId: { chainId: "snn-other" },
    height: { height: 43 },
    prevHash: { prevHash: H("d") },
    merkleRoot: { merkleRoot: H("e") },
    evidenceRoot: { evidenceRoot: H("f") },
    timestamp: { timestamp: original.timestamp + 1 },
    target: { target: TARGET - 1n },
    nonce: { nonce: original.nonce + 1 },
    stateRoot: { stateRoot: H("9") },
    evmTxsRoot: { evmTxsRoot: H("8") },
  };
  for (const [field, patch] of Object.entries(mutations)) {
    const mutated = { ...original, ...patch };
    assert.notEqual(workHashV2(mutated), before, field + " must be committed");
    assert.notEqual(commitmentDigestV2(mutated), commitmentDigestV2(original), field + " must change the digest");
  }
});

test("an absent optional field cannot be swapped for a present one", () => {
  const original = mineHeader();
  const withStateRoot = { ...original, stateRoot: H("9") };
  assert.notEqual(workHashV2(withStateRoot), workHashV2(original));
  const zeroRoot = { ...original, stateRoot: H("0") };
  assert.notEqual(workHashV2(zeroRoot), workHashV2(withStateRoot));
});

test("missing, unknown, inherited and accessor fields are refused", () => {
  const good = mineHeader();
  const { evidenceRoot, ...missing } = good;
  assert.throws(() => workHashV2(missing), { code: "POW_V2_HEADER_MISSING_FIELD" });
  assert.throws(() => workHashV2({ ...good, extra: 1 }), { code: "POW_V2_HEADER_UNKNOWN_FIELD" });
  const inherited = Object.create({ chainId: "snn-testnet" });
  Object.assign(inherited, good);
  assert.throws(() => workHashV2(inherited), { code: "POW_V2_HEADER_INVALID" });
  const accessor = { ...good };
  Object.defineProperty(accessor, "nonce", { enumerable: true, get: () => good.nonce });
  assert.throws(() => workHashV2(accessor), { code: "POW_V2_HEADER_INVALID" });
});

test("malformed field values are refused before hashing", () => {
  const good = mineHeader();
  assert.throws(() => workHashV2({ ...good, height: -1 }), { code: "POW_V2_HEADER_INVALID" });
  assert.throws(() => workHashV2({ ...good, prevHash: "xyz" }), { code: "POW_V2_HEADER_INVALID" });
  assert.throws(() => workHashV2({ ...good, timestamp: 0 }), { code: "POW_V2_HEADER_INVALID" });
  assert.throws(() => workHashV2({ ...good, target: 0n }), { code: "POW_V2_HEADER_INVALID" });
  assert.throws(() => workHashV2({ ...good, nonce: 1.5 }), { code: "POW_V2_HEADER_INVALID" });
  assert.throws(() => workHashV2({ ...good, chainId: "" }), { code: "POW_V2_HEADER_INVALID" });
});

test("the header and the preimage are deterministic and order independent", () => {
  const header = mineHeader();
  assert.equal(workHashV2(header), workHashV2({ ...header }));
  assert.equal(headerPreimageV2(header).toString("hex"), headerPreimageV2({ ...header }).toString("hex"));
  const reordered = {};
  for (const key of ["nonce", "target", "timestamp", "evidenceRoot", "merkleRoot", "prevHash", "height", "chainId"]) {
    reordered[key] = header[key];
  }
  assert.equal(workHashV2(reordered), workHashV2(header));
});
