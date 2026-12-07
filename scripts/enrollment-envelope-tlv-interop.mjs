import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { encodeTlvEnrollment, decodeTlvEnrollment } from "../tools/enrollment-envelope-prototype/node/tlv.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fixture = JSON.parse(readFileSync(resolve(root, "tools/enrollment-envelope-prototype/vectors/tlv-v1.json"), "utf8"));
const expected = fixture.goldenHex;
const source = resolve(root, "tools/enrollment-envelope-prototype/java/src/org/smartnode/enrollment/TlvInterop.java");
const temp = mkdtempSync(resolve(tmpdir(), "snn-enrollment-tlv-"));
const classDir = resolve(temp, "classes");
try {
  execFileSync("mkdir", ["-p", classDir]);
  execFileSync("javac", ["--release", "21", "-d", classDir, source], { stdio: "inherit" });
  const java = (...args) => execFileSync("java", ["-cp", classDir, "org.smartnode.enrollment.TlvInterop", ...args], { encoding: "utf8" }).trim();
  const nodeHex = encodeTlvEnrollment(fixture.fields).toString("hex");
  const javaHex = java("encode");
  assert.equal(nodeHex, expected, "Node encoder differs from golden vector");
  assert.equal(javaHex, expected, "Java fixture encoder differs from golden vector");
  assert.equal(java("decode", nodeHex), expected, "Java decoder rejected the primary Node vector");
  assert.deepEqual(decodeTlvEnrollment(Buffer.from(javaHex, "hex")), fixture.fields);

  // A distinct valid envelope checks that Java validates the schema rather than matching fixture constants.
  const alternateFields = {
    ...fixture.fields,
    chainId: "snn-stage",
    networkId: "devnet",
    validatorIdHex: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    nonceHex: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    keyEpoch: "18446744073709551615",
    challengeContextHex: "c".repeat(64),
    freshnessReferenceHex: "d".repeat(128)
  };
  const alternateHex = encodeTlvEnrollment(alternateFields).toString("hex");
  assert.equal(java("decode", alternateHex), alternateHex, "Java rejected a second valid envelope or changed its bytes");
  assert.deepEqual(decodeTlvEnrollment(Buffer.from(alternateHex, "hex")), alternateFields);

  const validBytes = Buffer.from(alternateHex, "hex");

  const tlvRange = (bytes, targetTag) => {
    let offset = 5;
    while (offset + 3 <= bytes.length) {
      const tag = bytes[offset];
      const length = bytes.readUInt16BE(offset + 1);
      const valueStart = offset + 3;
      const end = valueStart + length;
      if (end > bytes.length) throw new Error("fixture TLV is truncated");
      if (tag === targetTag) return { start: offset, valueStart, end, length };
      offset = end;
    }
    throw new Error(`fixture TLV tag ${targetTag} was not found`);
  };
  const rejectsInBothRuntimes = (label, bytes) => {
    assert.throws(() => decodeTlvEnrollment(bytes), `${label}: Node decoder must reject`);
    assert.throws(() => java("decode", bytes.toString("hex")), `${label}: Java decoder must reject`);
  };

  const unknownTag = Buffer.from(validBytes);
  unknownTag[5] = 99;
  rejectsInBothRuntimes("unknown tag", unknownTag);

  const firstTlvEnd = 8 + validBytes.readUInt16BE(6);
  const firstTlv = validBytes.subarray(5, firstTlvEnd);
  const duplicateTag = Buffer.concat([
    validBytes.subarray(0, firstTlvEnd), firstTlv, validBytes.subarray(firstTlvEnd)
  ]);
  rejectsInBothRuntimes("duplicate tag", duplicateTag);

  rejectsInBothRuntimes("truncated final value", validBytes.subarray(0, validBytes.length - 1));
  rejectsInBothRuntimes("truncated TLV header", validBytes.subarray(0, 7));

  const trailing = Buffer.concat([validBytes, Buffer.from([0])]);
  rejectsInBothRuntimes("trailing bytes", trailing);

  const wrongSchema = Buffer.from(validBytes);
  const schema = tlvRange(wrongSchema, 2);
  wrongSchema[schema.valueStart + 1] = 2;
  rejectsInBothRuntimes("schema/frame version mismatch", wrongSchema);

  const wrongFrameVersion = Buffer.from(validBytes);
  wrongFrameVersion[4] = 2;
  rejectsInBothRuntimes("unsupported frame version", wrongFrameVersion);

  const malformedLength = Buffer.from(validBytes);
  malformedLength.writeUInt16BE(0xffff, 6);
  rejectsInBothRuntimes("declared length beyond input", malformedLength);

  const zeroEpoch = Buffer.from(validBytes);
  const epoch = tlvRange(zeroEpoch, 8);
  zeroEpoch.fill(0, epoch.valueStart, epoch.end);
  rejectsInBothRuntimes("zero key epoch", zeroEpoch);

  const unsupportedOperation = Buffer.from(validBytes);
  const operation = tlvRange(unsupportedOperation, 6);
  unsupportedOperation[operation.valueStart] = 2;
  rejectsInBothRuntimes("unsupported enrollment operation", unsupportedOperation);

  const unsupportedKeyAlgorithm = Buffer.from(validBytes);
  const keySet = tlvRange(unsupportedKeyAlgorithm, 11);
  unsupportedKeyAlgorithm[keySet.valueStart] = 2;
  rejectsInBothRuntimes("unsupported key algorithm", unsupportedKeyAlgorithm);

  const wrongKeyCount = Buffer.from(validBytes);
  const keyCount = tlvRange(wrongKeyCount, 10);
  wrongKeyCount[keyCount.valueStart] = 2;
  rejectsInBothRuntimes("key count does not match key records", wrongKeyCount);

  const oversized = Buffer.concat([validBytes, Buffer.alloc(16 * 1024)]);
  rejectsInBothRuntimes("envelope exceeds maximum size", oversized);

  // Deterministic differential mutation sweep: both independent decoders must
  // agree on acceptance, and accepted bytes must canonicalize identically.
  const mutations = [];
  for (let offset = 0; offset < validBytes.length; offset++) {
    for (const mask of [0x01, 0x80]) {
      const mutated = Buffer.from(validBytes);
      mutated[offset] ^= mask;
      mutations.push(mutated);
    }
  }
  const javaBatch = java("decode-batch", ...mutations.map((bytes) => bytes.toString("hex"))).split("\\n");
  assert.equal(javaBatch.length, mutations.length, "Java batch decoder returned an unexpected result count");
  let mutationAccepted = 0;
  let mutationRejected = 0;
  for (let i = 0; i < mutations.length; i++) {
    let nodeCanonical;
    try {
      nodeCanonical = encodeTlvEnrollment(decodeTlvEnrollment(mutations[i])).toString("hex");
    } catch {
      nodeCanonical = null;
    }
    const javaResult = javaBatch[i];
    const javaAccepted = javaResult.startsWith("ACCEPT:");
    const nodeAccepted = nodeCanonical !== null;
    assert.equal(javaAccepted, nodeAccepted, `Node/Java mutation acceptance differs at case ${i}`);
    if (nodeAccepted) {
      assert.equal(javaResult.slice("ACCEPT:".length), nodeCanonical, `Node/Java canonical bytes differ at case ${i}`);
      mutationAccepted++;
    } else {
      assert.match(javaResult, /^REJECT:/, `Java did not return a rejection result at case ${i}`);
      mutationRejected++;
    }
  }
  console.log(JSON.stringify({
    test: "Enrollment TLV Node/Java interoperability (test-only)",
    nodeVersion: process.version,
    javaRelease: "21",
    primaryGoldenVectorBytes: expected.length / 2,
    alternateVectorBytes: alternateHex.length / 2,
    nodeEncodeMatchesGolden: true,
    javaEncodeMatchesGolden: true,
    javaDecodesTwoDistinctNodeEnvelopes: true,
    nodeDecodesJava: true,
    nodeAndJavaRejectAdversarialMatrix: [
      "unknown tag", "duplicate tag", "truncated final value", "truncated TLV header",
      "trailing bytes", "schema/frame version mismatch", "unsupported frame version",
      "declared length beyond input", "zero key epoch", "unsupported enrollment operation",
      "unsupported key algorithm", "key count does not match key records",
      "envelope exceeds maximum size"
    ],
    deterministicSingleByteMutationCases: mutations.length,
    mutationAcceptedByBoth: mutationAccepted,
    mutationRejectedByBoth: mutationRejected,
    mutationCanonicalizationAgreement: true
  }, null, 2));
} finally {
  rmSync(temp, { recursive: true, force: true });
}
