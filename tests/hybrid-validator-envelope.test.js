import { test } from "node:test";
import assert from "node:assert/strict";
import {
  decodeHybridConsensusPayload,
  encodeHybridConsensusPayload,
} from "../node/hybrid-validator-envelope.js";

const proposal = {
  chainId: "snn-hybrid-test",
  protocolVersion: 1,
  operation: "proposal",
  validatorId: "a".repeat(64),
  height: 12,
  round: 3,
  targetHash: "b".repeat(64),
  polkaRound: 1,
};

test("proposal payload round-trips through a canonical binary encoding", () => {
  const encoded = encodeHybridConsensusPayload(proposal);
  assert.deepEqual(decodeHybridConsensusPayload(encoded), proposal);
  assert.equal(encoded.subarray(0, 4).toString("ascii"), "SNNH");
});

test("vote payload round-trips and supports explicit NIL without proposal fields", () => {
  const vote = { ...proposal, operation: "prevote", targetHash: "nil" };
  delete vote.polkaRound;
  assert.deepEqual(decodeHybridConsensusPayload(encodeHybridConsensusPayload(vote)), vote);
});

test("proposal-only polka context is mandatory and bounded by its round", () => {
  assert.throws(() => encodeHybridConsensusPayload({ ...proposal, polkaRound: 3 }), {
    code: "HYBRID_ENVELOPE_INVALID",
  });
  assert.throws(() => encodeHybridConsensusPayload({ ...proposal, polkaRound: -2 }), {
    code: "HYBRID_ENVELOPE_INVALID",
  });
});

test("wrong field types, extra fields, and unsafe integers are rejected", () => {
  assert.throws(() => encodeHybridConsensusPayload({ ...proposal, extra: true }), {
    code: "HYBRID_ENVELOPE_INVALID",
  });
  assert.throws(() => encodeHybridConsensusPayload({ ...proposal, height: Number.MAX_SAFE_INTEGER + 1 }), {
    code: "HYBRID_ENVELOPE_INVALID",
  });
  assert.throws(() => encodeHybridConsensusPayload({ ...proposal, validatorId: "xyz" }), {
    code: "HYBRID_ENVELOPE_INVALID",
  });
  const symbolField = { ...proposal, [Symbol("unbound")]: true };
  assert.throws(() => encodeHybridConsensusPayload(symbolField), {
    code: "HYBRID_ENVELOPE_INVALID",
  });
  const hiddenField = { ...proposal };
  Object.defineProperty(hiddenField, "unbound", { value: true, enumerable: false });
  assert.throws(() => encodeHybridConsensusPayload(hiddenField), {
    code: "HYBRID_ENVELOPE_INVALID",
  });
});

test("decoder rejects truncation, trailing bytes, duplicate/out-of-order/unknown tags", () => {
  const encoded = encodeHybridConsensusPayload(proposal);
  assert.throws(() => decodeHybridConsensusPayload(encoded.subarray(0, -1)));
  assert.throws(() => decodeHybridConsensusPayload(Buffer.concat([encoded, Buffer.from([0])])));
  const firstFieldLength = 3 + Buffer.byteLength("SNN-CONSENSUS-HYBRID");
  const firstField = encoded.subarray(5, 5 + firstFieldLength);
  const afterFirstField = encoded.subarray(5 + firstFieldLength);
  const duplicate = Buffer.concat([encoded.subarray(0, 5), firstField, firstField, afterFirstField]);
  assert.throws(() => decodeHybridConsensusPayload(duplicate), {
    code: "HYBRID_FIELD_ORDER_OR_UNKNOWN",
  });
  const unknown = Buffer.from(encoded);
  unknown[5] = 0x7f;
  assert.throws(() => decodeHybridConsensusPayload(unknown), {
    code: "HYBRID_FIELD_ORDER_OR_UNKNOWN",
  });
});

test("decoder rejects altered domain, suite, and non-canonical protocol metadata", () => {
  const encoded = encodeHybridConsensusPayload(proposal);
  const wrongVersion = Buffer.from(encoded);
  wrongVersion[4] = 2;
  assert.throws(() => decodeHybridConsensusPayload(wrongVersion), {
    code: "HYBRID_VERSION_OR_MAGIC_INVALID",
  });
  const changedDomain = Buffer.from(encoded);
  changedDomain[8] ^= 1;
  assert.throws(() => decodeHybridConsensusPayload(changedDomain));
});

test("decoder rejects an oversized byte array before making a defensive copy", () => {
  const oversized = new Uint8Array(4097);
  assert.throws(() => decodeHybridConsensusPayload(oversized), {
    code: "HYBRID_PAYLOAD_TOO_LARGE",
  });
});

test("NIL is not a valid proposal target and unknown operations are rejected", () => {
  assert.throws(() => encodeHybridConsensusPayload({ ...proposal, targetHash: "nil" }), {
    code: "HYBRID_ENVELOPE_INVALID",
  });
  assert.throws(() => encodeHybridConsensusPayload({ ...proposal, operation: "commit" }), {
    code: "HYBRID_ENVELOPE_INVALID",
  });
});
