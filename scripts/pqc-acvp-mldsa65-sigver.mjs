import { createPublicKey, verify } from "node:crypto";

const ACVP_COMMIT = "c719d09ba78c58c8a2083f0967c23fafb2e088bc";
const VECTOR_BASE = `https://raw.githubusercontent.com/usnistgov/ACVP-Server/${ACVP_COMMIT}/gen-val/json-files/ML-DSA-sigVer-FIPS204`;
const MAX_VECTOR_BYTES = 8 * 1024 * 1024;
const PARAMETER_SET = "ML-DSA-65";
const ML_DSA_65_OID = "2.16.840.1.101.3.4.3.18";

function derLength(length) {
  if (length < 0x80) return Buffer.from([length]);
  const bytes = [];
  for (let value = length; value > 0; value >>>= 8) bytes.unshift(value & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function der(tag, value) {
  return Buffer.concat([Buffer.from([tag]), derLength(value.length), value]);
}

function encodeOid(oid) {
  const arcs = oid.split(".").map((part) => {
    if (!/^\d+$/.test(part)) throw new Error("Invalid OID component");
    return BigInt(part);
  });
  if (arcs.length < 2 || arcs[0] > 2n || (arcs[0] < 2n && arcs[1] > 39n)) {
    throw new Error("Invalid OID");
  }
  const encoded = [];
  const values = [40n * arcs[0] + arcs[1], ...arcs.slice(2)];
  for (const value of values) {
    if (value < 0n) throw new Error("Negative OID component");
    const bytes = [Number(value & 0x7fn)];
    let rest = value >> 7n;
    while (rest > 0n) {
      bytes.unshift(Number(rest & 0x7fn) | 0x80);
      rest >>= 7n;
    }
    encoded.push(...bytes);
  }
  return der(0x06, Buffer.from(encoded));
}

function mlDsa65Spki(rawPublicKey) {
  if (rawPublicKey.length !== 1952) {
    throw new Error(`Unexpected ML-DSA-65 public key length: ${rawPublicKey.length}`);
  }
  const algorithmIdentifier = der(0x30, encodeOid(ML_DSA_65_OID));
  const bitString = der(0x03, Buffer.concat([Buffer.from([0]), rawPublicKey]));
  return der(0x30, Buffer.concat([algorithmIdentifier, bitString]));
}

async function fetchJson(name) {
  const response = await fetch(`${VECTOR_BASE}/${name}.json`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`NIST ACVP ${name} download failed: HTTP ${response.status}`);
  const declaredLength = Number(response.headers.get("content-length") ?? 0);
  if (declaredLength > MAX_VECTOR_BYTES) throw new Error(`${name} exceeds the size limit`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_VECTOR_BYTES) throw new Error(`${name} exceeds the size limit`);
  return JSON.parse(bytes.toString("utf8"));
}

const [prompt, expected] = await Promise.all([
  fetchJson("prompt"),
  fetchJson("expectedResults"),
]);

if (prompt.algorithm !== "ML-DSA" || prompt.mode !== "sigVer" || prompt.revision !== "FIPS204") {
  throw new Error("Unexpected NIST ACVP prompt metadata");
}
if (expected.algorithm !== prompt.algorithm || expected.mode !== prompt.mode || expected.vsId !== prompt.vsId) {
  throw new Error("NIST ACVP expected-results metadata does not match prompt");
}

const expectedGroups = new Map(expected.testGroups.map((group) => [group.tgId, group]));
const groups = prompt.testGroups.filter((group) =>
  group.parameterSet === PARAMETER_SET &&
  group.signatureInterface === "external" &&
  group.preHash === "pure"
);

if (groups.length === 0) throw new Error("No ML-DSA-65 external/pure ACVP test group found");

let checked = 0;
let accepted = 0;
let rejected = 0;
let mutationRejected = false;
let contextMutationRejected = false;

for (const group of groups) {
  const expectedGroup = expectedGroups.get(group.tgId);
  if (!expectedGroup) throw new Error(`Missing expected-results group ${group.tgId}`);
  const expectedTests = new Map(expectedGroup.tests.map((test) => [test.tcId, test.testPassed]));

  for (const test of group.tests) {
    const expectedResult = expectedTests.get(test.tcId);
    if (typeof expectedResult !== "boolean") {
      throw new Error(`Missing expected result for ACVP test ${test.tcId}`);
    }
    const publicKey = createPublicKey({
      key: mlDsa65Spki(Buffer.from(test.pk, "hex")),
      format: "der",
      type: "spki",
    });
    const message = Buffer.from(test.message, "hex");
    const context = Buffer.from(test.context ?? "", "hex");
    if (context.length > 255) throw new Error(`ACVP context too long in test ${test.tcId}`);
    const signature = Buffer.from(test.signature, "hex");
    const actual = verify(null, message, { key: publicKey, context }, signature);
    if (actual !== expectedResult) {
      throw new Error(`ML-DSA-65 ACVP mismatch at tgId=${group.tgId}, tcId=${test.tcId}: expected ${expectedResult}, got ${actual}`);
    }
    checked++;
    if (actual) accepted++;
    else rejected++;

    if (!mutationRejected && expectedResult) {
      const changedMessage = Buffer.from(message);
      if (changedMessage.length === 0) throw new Error("Cannot mutate empty ACVP message");
      changedMessage[0] ^= 1;
      if (verify(null, changedMessage, { key: publicKey, context }, signature)) {
        throw new Error("Mutated ML-DSA message unexpectedly verified");
      }
      mutationRejected = true;
      const changedContext = context.length === 0 ? Buffer.from([1]) : Buffer.from(context);
      if (changedContext.length > 0) changedContext[0] ^= 1;
      if (verify(null, message, { key: publicKey, context: changedContext }, signature)) {
        throw new Error("Signature unexpectedly verified with a mutated ML-DSA context");
      }
      contextMutationRejected = true;
    }
  }
}

if (!mutationRejected || !contextMutationRejected || checked === 0) {
  throw new Error("Required message/context mutation checks did not run");
}
console.log(JSON.stringify({
  test: "NIST ACVP ML-DSA-65 FIPS204 sigVer (external/pure)",
  acvpCommit: ACVP_COMMIT,
  vectorSetId: prompt.vsId,
  parameterSet: PARAMETER_SET,
  checked,
  accepted,
  rejected,
  mutatedMessageRejected: mutationRejected,
  mutatedContextRejected: contextMutationRejected,
}, null, 2));
