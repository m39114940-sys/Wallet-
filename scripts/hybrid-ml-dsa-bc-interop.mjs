import { execFileSync } from "node:child_process";
import { delimiter, join, resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { webcrypto } from "node:crypto";

const root = process.cwd();
const project = resolve(root, "tools/hybrid-interop");
const classDir = resolve(project, "target/classes");
const bcVersion = "1.87";
const bcJar = join(homedir(), ".m2", "repository", "org", "bouncycastle", "bcprov-jdk18on", bcVersion, `bcprov-jdk18on-${bcVersion}.jar`);
const mainClass = "org.smartnode.pqc.HybridMlDsaInterop";
const context = Buffer.from("SNN-CONSENSUS-HYBRID-v1", "ascii");
const message = Buffer.from("SmartNode hybrid signature interoperability test v1", "utf8");

execFileSync("mvn", [
  "-q", "-f", resolve(project, "pom.xml"), "-DskipTests", "package",
], { stdio: "inherit" });

// This interoperability module has one runtime dependency (bcprov). Resolve its
// exact pinned artifact directly instead of invoking maven-dependency-plugin,
// which adds an unrelated plugin download and can fail under Maven Central 429s.
if (!existsSync(bcJar)) throw new Error(`Pinned Bouncy Castle runtime jar not found: ${bcJar}`);
const classpath = [classDir, bcJar].join(delimiter);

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
