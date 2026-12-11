import { test } from "node:test";
import assert from "node:assert/strict";
import {
  decodeWitnessCommandEnvelope,
  encodeWitnessCommandEnvelope,
  WITNESS_COMMAND_PROTOCOL,
} from "../node/witness-command-envelope.js";

const base = {
  commandTag: WITNESS_COMMAND_PROTOCOL.commandTags.ADVANCE,
  chainId: "snn-witness-test-1",
  body: Buffer.from([0, 1, 2, 255]),
};

test("canonical witness envelope round-trips exact bytes", () => {
  const encoded = encodeWitnessCommandEnvelope(base);
  const decoded = decodeWitnessCommandEnvelope(encoded);
  assert.equal(decoded.version, 1);
  assert.equal(decoded.commandTag, 2);
  assert.equal(decoded.chainId, base.chainId);
  assert.deepEqual(decoded.body, base.body);
  assert.deepEqual(encodeWitnessCommandEnvelope(decoded), encoded);
});

test("envelope supports every defined command tag and empty body", () => {
  for (const commandTag of [1, 2, 3, 4, 5, 6, 7]) {
    const encoded = encodeWitnessCommandEnvelope({
      commandTag, chainId: "chain-1", body: Buffer.alloc(0),
    });
    assert.equal(decodeWitnessCommandEnvelope(encoded).commandTag, commandTag);
  }
});

test("encoder rejects unknown versions, tags, malformed chain IDs and non-byte bodies", () => {
  for (const input of [
    { ...base, version: 2 },
    { ...base, commandTag: 0 },
    { ...base, commandTag: 8 },
    { ...base, chainId: "" },
    { ...base, chainId: "bad chain" },
    { ...base, chainId: "x".repeat(129) },
    { ...base, body: "not bytes" },
  ]) assert.throws(() => encodeWitnessCommandEnvelope(input));
});

test("decoder rejects bad magic, truncation, unknown fields and trailing bytes", () => {
  const valid = encodeWitnessCommandEnvelope(base);
  const badMagic = Buffer.from(valid); badMagic[0] ^= 1;
  const badVersion = Buffer.from(valid); badVersion.writeUInt16BE(2, 11);
  const badTag = Buffer.from(valid); badTag[13] = 9;
  for (const malformed of [
    Buffer.alloc(0),
    valid.subarray(0, valid.length - 1),
    Buffer.concat([valid, Buffer.from([0])]),
    badMagic, badVersion, badTag,
  ]) assert.throws(() => decodeWitnessCommandEnvelope(malformed));
});

test("decoder rejects non-ASCII chain bytes and impossible lengths", () => {
  const valid = encodeWitnessCommandEnvelope(base);
  const badChain = Buffer.from(valid);
  badChain[18] = 0xff;
  const badLength = Buffer.from(valid);
  badLength.writeUInt32BE(0xffffffff, 14);
  assert.throws(() => decodeWitnessCommandEnvelope(badChain));
  assert.throws(() => decodeWitnessCommandEnvelope(badLength));
});

test("encoder and decoder enforce the 16 KiB total envelope limit", () => {
  assert.throws(() => encodeWitnessCommandEnvelope({
    ...base, body: Buffer.alloc(16 * 1024),
  }));
  const oversized = Buffer.alloc(16 * 1024 + 1);
  assert.throws(() => decodeWitnessCommandEnvelope(oversized));
});

test("decoder copies input so callers cannot mutate the decoded body through the source", () => {
  const encoded = encodeWitnessCommandEnvelope(base);
  const decoded = decodeWitnessCommandEnvelope(encoded);
  const original = decoded.body[0];
  encoded[encoded.length - 1] ^= 0xff;
  assert.equal(decoded.body[0], original);
});

test("v1 envelope matches a fixed cross-language golden vector", () => {
  const encoded = encodeWitnessCommandEnvelope({
    commandTag: 2, chainId: "abc", body: Buffer.from([1, 2]),
  });
  assert.equal(
    encoded.toString("hex"),
    "534e4e2d5749544e45535300010200000003616263000000020102",
  );
});
