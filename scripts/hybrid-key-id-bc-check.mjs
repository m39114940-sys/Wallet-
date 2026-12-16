// Reads "<rawPublicKeyHex>\t<keyIdHex>" from stdin, produced by the Bouncy Castle harness
// (HybridMlDsaInterop keyid). Checks that Node imports the raw key as ML-DSA-65 and that
// SmartNode's framing-v1 identifier matches the one Bouncy Castle's side computed.
import { readFileSync } from "node:fs";
import { webcrypto } from "node:crypto";
import { computeHybridKeyId } from "../node/hybrid-key-id.js";

const line = readFileSync(0, "utf8").trim();
const fields = line.split("\t");
if (fields.length !== 2) throw new Error("Expected raw public key and key identifier");
const [rawHex, bcKeyIdHex] = fields;

const raw = Buffer.from(rawHex, "hex");
if (raw.length !== 1952) throw new Error("Unexpected raw ML-DSA-65 public key length");

// Importing as raw-public validates the key encoding in Node's own implementation.
await webcrypto.subtle.importKey("raw-public", raw, { name: "ML-DSA-65" }, false, ["verify"]);

const nodeKeyId = computeHybridKeyId("mldsa65", raw);
if (nodeKeyId !== bcKeyIdHex) {
  console.error(`key identifier mismatch: node=${nodeKeyId} bouncyCastle=${bcKeyIdHex}`);
  process.exit(1);
}
console.log("Bouncy Castle key identifier matches SmartNode framing v1");
