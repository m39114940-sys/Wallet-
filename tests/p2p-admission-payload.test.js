import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  digestAdmissionPayloadBytes,
  encodeAdmissionJsonPayload,
  matchesAdmissionPayloadDigest,
} from "../node/p2p-admission-payload.js";
import { createAdmissionChallenge } from "../node/p2p-admission-hashcash.js";
import { solveAdmissionChallenge } from "../node/p2p-admission-solver.js";

test("digest binds exact UTF-8 bytes, including whitespace and key order", () => {
  const first = Buffer.from('{"a":1,"b":2}', "utf8");
  const second = Buffer.from('{ "a": 1, "b": 2 }', "utf8");
  const reordered = Buffer.from('{"b":2,"a":1}', "utf8");
  assert.notEqual(digestAdmissionPayloadBytes(first), digestAdmissionPayloadBytes(second));
  assert.notEqual(digestAdmissionPayloadBytes(first), digestAdmissionPayloadBytes(reordered));
  assert.equal(matchesAdmissionPayloadDigest(first, digestAdmissionPayloadBytes(first)), true);
  assert.equal(matchesAdmissionPayloadDigest(second, digestAdmissionPayloadBytes(first)), false);
});

test("serialize once and digest the exact body text intended for transport", () => {
  const encoded = encodeAdmissionJsonPayload({ z: "é", a: 2 });
  const transmittedBytes = Buffer.from(encoded.bodyText, "utf8");
  assert.equal(encoded.byteLength, transmittedBytes.byteLength);
  assert.equal(encoded.payloadDigest, createHash("sha256").update(transmittedBytes).digest("hex"));
  assert.equal(matchesAdmissionPayloadDigest(transmittedBytes, encoded.payloadDigest), true);
});

test("payload helpers reject invalid inputs and oversized bodies", () => {
  assert.throws(() => digestAdmissionPayloadBytes("not bytes"), /ADMISSION_PAYLOAD_BYTES_INVALID/);
  assert.throws(() => digestAdmissionPayloadBytes(Buffer.alloc(3), { maxBytes: 2 }), /ADMISSION_PAYLOAD_BYTES_INVALID/);
  assert.throws(() => encodeAdmissionJsonPayload(undefined), /ADMISSION_JSON_SERIALIZATION_FAILED/);
  assert.throws(() => encodeAdmissionJsonPayload({ a: 1 }, { maxBytes: 1 }), /ADMISSION_PAYLOAD_TOO_LARGE/);
  assert.throws(() => matchesAdmissionPayloadDigest(Buffer.from("x"), "bad"), /ADMISSION_PAYLOAD_DIGEST_INVALID/);
});

test("solver refuses malformed difficulty rather than returning a zero-work proof", async () => {
  const secret = Buffer.alloc(32, 3);
  const challenge = createAdmissionChallenge({
    secret,
    chainId: "snn-testnet",
    purpose: "peer-hello",
    payloadDigest: createHash("sha256").update("body").digest("hex"),
    difficultyBits: 4,
    nowMs: 1000,
  });
  await assert.rejects(
    solveAdmissionChallenge({ ...challenge, difficultyBits: 0 }),
    (error) => error.code === "ADMISSION_SOLVER_CHALLENGE_INVALID",
  );
});
