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
  assert.equal(javaHex, expected, "Java encoder differs from golden vector");
  assert.equal(java("decode", nodeHex), expected, "Java decoder rejected Node bytes or changed canonical bytes");
  assert.deepEqual(decodeTlvEnrollment(Buffer.from(javaHex, "hex")), fixture.fields);
  console.log(JSON.stringify({
    test: "Enrollment TLV Node/Java interoperability (fixture-only)",
    nodeVersion: process.version,
    javaRelease: "21",
    goldenVectorBytes: expected.length / 2,
    nodeEncodeMatchesGolden: true,
    javaEncodeMatchesGolden: true,
    nodeDecodesJava: true,
    javaDecodesNode: true
  }, null, 2));
} finally {
  rmSync(temp, { recursive: true, force: true });
}
