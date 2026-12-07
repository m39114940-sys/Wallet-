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
  const firstTlvEnd = 8 + validBytes.readUInt16BE(6);
  const firstTlv = validBytes.subarray(5, firstTlvEnd);

  const unknownTag = Buffer.from(validBytes);
  unknownTag[5] = 99;
  assert.throws(() => java("decode", unknownTag.toString("hex")), "Java must reject unknown tags");

  const duplicateTag = Buffer.concat([
    validBytes.subarray(0, firstTlvEnd), firstTlv, validBytes.subarray(firstTlvEnd)
  ]);
  assert.throws(() => java("decode", duplicateTag.toString("hex")), "Java must reject duplicate tags");

  const truncated = validBytes.subarray(0, validBytes.length - 1);
  assert.throws(() => java("decode", truncated.toString("hex")), "Java must reject truncated fields");

  const trailing = Buffer.concat([validBytes, Buffer.from([0])]);
  assert.throws(() => java("decode", trailing.toString("hex")), "Java must reject trailing bytes");

  const wrongSchema = Buffer.from(validBytes);
  const schemaTlvStart = firstTlvEnd;
  wrongSchema[schemaTlvStart + 4] = 2;
  assert.throws(() => java("decode", wrongSchema.toString("hex")), "Java must reject schema/frame mismatch");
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
    javaRejectsUnknownTag: true,
    javaRejectsDuplicateTag: true,
    javaRejectsTruncation: true,
    javaRejectsTrailingBytes: true,
    javaRejectsSchemaMismatch: true
  }, null, 2));
} finally {
  rmSync(temp, { recursive: true, force: true });
}
