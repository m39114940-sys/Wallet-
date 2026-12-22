import { execFileSync } from "node:child_process";
import { delimiter, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { webcrypto } from "node:crypto";

const root = process.cwd();
const project = resolve(root, "tools/hybrid-interop");
const classDir = resolve(project, "target/classes");
const classpathFile = resolve(project, "target/pqc-classpath.txt");
const mainClass = "org.smartnode.pqc.HybridMlDsaInterop";
const context = Buffer.from("SNN-CONSENSUS-HYBRID-v1", "ascii");
const message = Buffer.from("SmartNode hybrid signature interoperability test v1", "utf8");

const mavenArgs = [
  "-q", "-f", resolve(project, "pom.xml"),
  "-DskipTests", "package", "org.apache.maven.plugins:maven-dependency-plugin:3.8.1:build-classpath",
  `-Dmdep.outputFile=${classpathFile}`,
];
// Maven Central can return transient HTTP 429 responses in CI. Retry only
// rate-limit failures; never hide compilation, dependency, or test failures.
for (let attempt = 1; ; attempt += 1) {
  try {
    execFileSync("mvn", mavenArgs, { stdio: "inherit" });
    break;
  } catch (error) {
    const output = `${error?.stdout ?? ""}${error?.stderr ?? ""}${error?.message ?? ""}`;
    if (!/429|Too Many Requests/i.test(output) || attempt >= 4) throw error;
    const delayMs = attempt * 5000;
    process.stderr.write(`Maven Central rate-limited the interop job; retry ${attempt}/3 in ${delayMs}ms.\\n`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
  }
}

const dependencyClasspath = readFileSync(classpathFile, "utf8").trim();
if (!dependencyClasspath) throw new Error("Bouncy Castle classpath is empty");
const classpath = [classDir, dependencyClasspath].join(delimiter);

function java(args, input) {
  return execFileSync("java", ["-cp", classpath, mainClass, ...args], {
    input,
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
  }).trim();
}

// Direction A: Bouncy Castle signs; Node.js verifies.
const bcGenerated = java(["generate", message.toString("hex"), context.toString("hex")]);
const [bcSpkiHex, bcSignatureHex, ...extra] = bcGenerated.split("\t");
if (!bcSpkiHex || !bcSignatureHex || extra.length) throw new Error("Malformed Bouncy Castle fixture");
const bcPublicKey = await webcrypto.subtle.importKey(
  "spki", Buffer.from(bcSpkiHex, "hex"), { name: "ML-DSA-65" }, false, ["verify"],
);
const bcSignature = Buffer.from(bcSignatureHex, "hex");
if (bcSignature.length !== 3309) throw new Error("Unexpected Bouncy Castle signature length");
if (!await webcrypto.subtle.verify({ name: "ML-DSA-65", context }, bcPublicKey, bcSignature, message)) {
  throw new Error("Node.js rejected Bouncy Castle ML-DSA-65 signature");
}
if (await webcrypto.subtle.verify(
  { name: "ML-DSA-65", context: Buffer.from("wrong-context", "ascii") },
  bcPublicKey, bcSignature, message,
)) throw new Error("Node.js accepted a signature under the wrong context");

// Direction B: Node.js signs; Bouncy Castle verifies.
const nodePair = await webcrypto.subtle.generateKey({ name: "ML-DSA-65" }, true, ["sign", "verify"]);
const nodeSpki = Buffer.from(await webcrypto.subtle.exportKey("spki", nodePair.publicKey));
const nodeSignature = Buffer.from(await webcrypto.subtle.sign(
  { name: "ML-DSA-65", context }, nodePair.privateKey, message,
));
if (nodeSignature.length !== 3309) throw new Error("Unexpected Node.js signature length");

function bcVerify(spki, msg, ctx, signature) {
  const line = [spki.toString("hex"), msg.toString("hex"), ctx.toString("hex"), signature.toString("hex")].join("\t");
  return java(["verify"], line + "\n") === "true";
}
if (!bcVerify(nodeSpki, message, context, nodeSignature)) {
  throw new Error("Bouncy Castle rejected Node.js ML-DSA-65 signature");
}
if (bcVerify(nodeSpki, message, Buffer.from("wrong-context", "ascii"), nodeSignature)) {
  throw new Error("Bouncy Castle accepted a signature under the wrong context");
}
const changedMessage = Buffer.from(message);
changedMessage[0] ^= 1;
if (bcVerify(nodeSpki, changedMessage, context, nodeSignature)) {
  throw new Error("Bouncy Castle accepted a signature for a changed message");
}

console.log(JSON.stringify({
  test: "Bidirectional ML-DSA-65 interoperability",
  node: process.version,
  bouncyCastle: "1.87",
  contextBytes: context.length,
  messageBytes: message.length,
  nodeVerifiesBouncyCastle: true,
  bouncyCastleVerifiesNode: true,
  wrongContextRejectedByBoth: true,
  changedMessageRejectedByBouncyCastle: true,
}, null, 2));
