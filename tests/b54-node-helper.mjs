import { readFileSync } from "node:fs";
import { ChainNode, createHttpServer } from "../node/chain-node.js";
import { createGenesisConfig } from "../chain/core.js";

const dataDir = process.env.B54_DATA_DIR;
const genesisPath = process.env.B54_GENESIS;
const validatorKeyPath = process.env.B54_VALIDATOR_KEY;
const hybridKeysPath = process.env.B54_HYBRID_KEYS;

let genesis;
if (genesisPath) {
  genesis = JSON.parse(readFileSync(genesisPath, "utf8"));
} else {
  genesis = createGenesisConfig({ chainId: "snn-b54", timestamp: Date.now(), allocations: [], validators: [], maxShareBps: 10000 });
}

let validator = null;
if (validatorKeyPath) {
  validator = JSON.parse(readFileSync(validatorKeyPath, "utf8"));
}

function toBytes(v) {
  if (v == null) return v;
  if (Array.isArray(v)) return new Uint8Array(v);
  return v;
}
function fixKeys(obj) {
  if (!obj || typeof obj !== "object") return obj;
  const out = { ...obj };
  if (out.keys && typeof out.keys === "object") {
    out.keys = {
      x25519PublicKey: toBytes(out.keys.x25519PublicKey),
      mlkemPublicKey: toBytes(out.keys.mlkemPublicKey),
    };
  }
  if (out.secret && typeof out.secret === "object") {
    out.secret = {
      x25519SecretKey: toBytes(out.secret.x25519SecretKey),
      mlkemSecretKey: toBytes(out.secret.mlkemSecretKey),
    };
  }
  return out;
}

let hybridTransport = undefined;
if (hybridKeysPath) {
  const hk = fixKeys(JSON.parse(readFileSync(hybridKeysPath, "utf8")));
  hybridTransport = { enabled: true, localKeys: hk.keys, localSecret: hk.secret };
}

const node = new ChainNode({
  dataDir,
  genesis,
  validator,
  tlsIdentity: null,
  hybridTransport,
  log: () => {},
});
await node.init();

const server = createHttpServer(node);
server.listen(0, "127.0.0.1", () => {
  const port = server.address().port;
  console.log(JSON.stringify({ event: "ready", port, url: `http://127.0.0.1:${port}` }));
});

process.on("SIGTERM", async () => {
  try { server.closeAllConnections?.(); } catch {}
  try { await new Promise((r) => server.close(r)); } catch {}
  try { await node.close(); } catch {}
  process.exit(0);
});
process.on("SIGINT", async () => {
  try { server.closeAllConnections?.(); } catch {}
  try { await new Promise((r) => server.close(r)); } catch {}
  try { await node.close(); } catch {}
  process.exit(0);
});

setInterval(() => {}, 1 << 30);
