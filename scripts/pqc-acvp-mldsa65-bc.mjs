import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";

const ACVP_COMMIT = "c719d09ba78c58c8a2083f0967c23fafb2e088bc";
const VECTOR_BASE = `https://raw.githubusercontent.com/usnistgov/ACVP-Server/${ACVP_COMMIT}/gen-val/json-files/ML-DSA-sigVer-FIPS204`;
const MAX_VECTOR_BYTES = 8 * 1024 * 1024;
const PARAMETER_SET = "ML-DSA-65";
const PROJECT_DIR = resolve("tools/pqc-bc-oracle");
const CLASS_DIR = join(PROJECT_DIR, "target", "classes");
const CLASSPATH_FILE = join(PROJECT_DIR, "target", "pqc-classpath.txt");
const MAIN_CLASS = "org.smartnode.pqc.AcvpMldsa65Verifier";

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
const acvpCases = [];
const mutationCases = [];
for (const group of prompt.testGroups) {
  if (group.parameterSet !== PARAMETER_SET ||
      group.signatureInterface !== "external" ||
      group.preHash !== "pure") continue;
  const expectedGroup = expectedGroups.get(group.tgId);
  if (!expectedGroup) throw new Error(`Missing expected-results group ${group.tgId}`);
  const expectedTests = new Map(expectedGroup.tests.map((test) => [test.tcId, test.testPassed]));
  for (const test of group.tests) {
    const context = Buffer.from(test.context ?? "", "hex");
    if (context.length > 255) throw new Error(`ACVP context too long in test ${test.tcId}`);
    const expectedResult = expectedTests.get(test.tcId);
    if (typeof expectedResult !== "boolean") {
      throw new Error(`Missing expected result for ACVP test ${test.tcId}`);
    }
    const publicKey = Buffer.from(test.pk, "hex");
    if (publicKey.length !== 1952) throw new Error(`Unexpected public key length in tcId=${test.tcId}`);
    const message = Buffer.from(test.message, "hex");
    const signature = Buffer.from(test.signature, "hex");
    const baseCase = {
      tcId: String(test.tcId),
      publicKey: publicKey.toString("hex"),
      message: message.toString("hex"),
      context: context.toString("hex"),
      signature: signature.toString("hex"),
      expected: expectedResult,
      source: "acvp",
    };
    acvpCases.push(baseCase);

    if (expectedResult) {
      const changedMessage = message.length === 0
        ? Buffer.from([1])
        : Buffer.from(message);
      if (message.length > 0) changedMessage[0] ^= 1;

      const changedContext = context.length === 0
        ? Buffer.from([1])
        : Buffer.from(context);
      if (context.length > 0) changedContext[0] ^= 1;

      const changedSignature = Buffer.from(signature);
      if (changedSignature.length === 0) throw new Error(`Empty valid signature in tcId=${test.tcId}`);
      changedSignature[0] ^= 1;
      if (signature.length < 2) throw new Error(`Signature too short to truncate in tcId=${test.tcId}`);

      mutationCases.push(
        { ...baseCase, tcId: `${test.tcId}:message`, message: changedMessage.toString("hex"), expected: false, source: "mutation" },
        { ...baseCase, tcId: `${test.tcId}:context`, context: changedContext.toString("hex"), expected: false, source: "mutation" },
        { ...baseCase, tcId: `${test.tcId}:signature`, signature: changedSignature.toString("hex"), expected: false, source: "mutation" },
        { ...baseCase, tcId: `${test.tcId}:truncated`, signature: signature.subarray(0, -1).toString("hex"), expected: false, source: "mutation" },
      );
    }
  }
}
if (acvpCases.length === 0) throw new Error("No ML-DSA-65 ACVP vectors selected");
if (mutationCases.length === 0) throw new Error("No valid ACVP vectors available for mutation checks");
const cases = [...acvpCases, ...mutationCases];

const input = cases.map((test) =>
  [test.tcId, test.publicKey, test.message, test.context, test.signature].join("\t")
).join("\n") + "\n";
const dependencyClasspath = readFileSync(CLASSPATH_FILE, "utf8").trim();
if (!dependencyClasspath) throw new Error("Maven dependency classpath is empty");
const classpath = [CLASS_DIR, dependencyClasspath].join(delimiter);
const javaArgs = ["-cp", classpath, MAIN_CLASS];
const output = execFileSync("java", javaArgs, {
  input,
  encoding: "utf8",
  maxBuffer: 4 * 1024 * 1024,
});
const actualById = new Map();
for (const line of output.trim().split(/\r?\n/)) {
  const [tcId, value, ...extra] = line.split("\t");
  if (!tcId || !["true", "false"].includes(value) || extra.length !== 0 || actualById.has(tcId)) {
    throw new Error("Malformed or duplicate result from independent Bouncy Castle verifier");
  }
  actualById.set(tcId, value === "true");
}
if (actualById.size !== cases.length) {
  throw new Error(`Bouncy Castle returned ${actualById.size} results for ${cases.length} vectors`);
}

let accepted = 0;
let rejected = 0;
let mutationRejected = 0;
for (const test of cases) {
  const actual = actualById.get(String(test.tcId));
  if (actual !== test.expected) {
    throw new Error(`Bouncy Castle/NIST mismatch at tcId=${test.tcId}: expected ${test.expected}, got ${actual}`);
  }
  if (test.source === "acvp") {
    if (actual) accepted++;
    else rejected++;
  } else if (!actual) {
    mutationRejected++;
  }
}
if (accepted < 1 || rejected < 1 || mutationRejected !== mutationCases.length) {
  throw new Error(`Independent oracle coverage incomplete; accepted=${accepted}, rejected=${rejected}, mutationsRejected=${mutationRejected}/${mutationCases.length}`);
}

function expectRejectedInput(label, fields) {
  let rejectedInput = false;
  try {
    execFileSync("java", javaArgs, {
      input: fields.join("\\t") + "\\n",
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch {
    rejectedInput = true;
  }
  if (!rejectedInput) throw new Error(`Bouncy Castle oracle accepted ${label}`);
}

const sample = acvpCases[0];
expectRejectedInput("wrong field count", [
  sample.tcId, sample.publicKey, sample.message, sample.signature,
]);
expectRejectedInput("truncated public key", [
  sample.tcId, sample.publicKey.slice(2), sample.message, sample.context, sample.signature,
]);
expectRejectedInput("malformed signature encoding", [
  sample.tcId, sample.publicKey, sample.message, sample.context, "zz",
]);
expectRejectedInput("overlong context", [
  sample.tcId, sample.publicKey, sample.message, Buffer.alloc(256).toString("hex"), sample.signature,
]);

console.log(JSON.stringify({
  test: "Independent Bouncy Castle ML-DSA-65 FIPS204 sigVer (external/pure/context-aware)",
  provider: "Bouncy Castle Java 1.87",
  acvpCommit: ACVP_COMMIT,
  vectorSetId: prompt.vsId,
  parameterSet: PARAMETER_SET,
  checked: acvpCases.length,
  accepted,
  rejected,
  mutationChecks: mutationCases.length,
  mutationRejected,
  malformedInputChecks: 4,
  malformedInputsRejected: 4,
  contextAware: true,
  independentImplementation: true,
}, null, 2));
