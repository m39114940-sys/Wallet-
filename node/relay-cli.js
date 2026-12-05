#!/usr/bin/env node
// Starts a non-validator relay. It has its own Ed25519 identity and TLS certificate,
// but never loads validator signing keys or participates in block proposals/votes.
//
// Example:
//   SNN_IDENTITY_PASSPHRASE='...' node node/relay-cli.js --port 8100 --data ./relay-data \
//     --genesis ./net/genesis.json --identity ./relay/identity.json --trust ./relay/trust.json \
//     --tls-key ./relay/tls-key.pem --tls-cert ./relay/tls-cert.pem \
//     --peer https://validator.example:8001
//
// Operators must distribute this relay's TLS certificate fingerprint and node public key
// to every peer that is allowed to authenticate it. Trust is never learned from gossip.

import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { ChainNode, createHttpServer } from "./node.js";
import { fingerprintOfPem } from "./tls.js";
import { loadNodeIdentity } from "./identity.js";
import { loadTrustList } from "./trustlist.js";
import { normalizeUrl } from "./peerbook.js";

const MAX_GENESIS_FILE_BYTES = 16 * 1024 * 1024;
const MAX_PEM_FILE_BYTES = 256 * 1024;

function readRegularFile(path, maxBytes, label) {
  let fd;
  try {
    const before = lstatSync(path);
    if (!before.isFile() || before.isSymbolicLink()) throw new Error(`${label} must be a regular file, not a symlink`);
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > maxBytes || opened.dev !== before.dev || opened.ino !== before.ino) {
      throw new Error(`${label} is not a regular file or exceeds the size limit`);
    }
    return readFileSync(fd, "utf8");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function parseArgs(argv) {
  const args = { peers: [] };
  const valueOptions = new Set(["--port", "--host", "--data", "--genesis", "--identity", "--trust", "--tls-key", "--tls-cert", "--peer", "--store", "--self"]);
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!valueOptions.has(key)) throw new Error(`unknown option: ${key}`);
    const value = argv[++i];
    if (value === undefined || value.startsWith("--")) throw new Error(`missing value for ${key}`);
    if (key === "--peer") args.peers.push(value);
    else {
      const name = key.slice(2);
      if (Object.hasOwn(args, name)) throw new Error(`duplicate option: ${key}`);
      args[name] = value;
    }
  }
  return args;
}

function fail(message) {
  console.error(message);
  process.exit(2);
}

let args;
try { args = parseArgs(process.argv.slice(2)); }
catch (error) { fail(error.message); }

const host = args.host ?? "127.0.0.1";
const port = Number(args.port);
for (const name of ["data", "genesis", "identity", "trust", "tls-key", "tls-cert"]) {
  if (!args[name]) fail(`required: --port <n> --data <dir> --genesis <file> --identity <file> --trust <file> --tls-key <file> --tls-cert <file> [--peer <https-url>]...`);
}
if (!Number.isInteger(port) || port < 1 || port > 65535) fail("--port must be an integer between 1 and 65535");
try {
  args.peers = args.peers.map(normalizeUrl);
  if (args.self) args.self = normalizeUrl(args.self);
} catch {
  fail("peer and self URLs must be valid HTTPS URLs without credentials, query strings, or fragments");
}
const storage = args.store ?? "json";
if (storage !== "json" && storage !== "log") fail("--store must be json or log");

let genesis;
let nodeIdentity;
let trustedNodes;
let tlsIdentity;
try {
  genesis = JSON.parse(readRegularFile(args.genesis, MAX_GENESIS_FILE_BYTES, "Genesis file"));
  nodeIdentity = loadNodeIdentity(args.identity, process.env.SNN_IDENTITY_PASSPHRASE);
  trustedNodes = loadTrustList(args.trust);
  tlsIdentity = {
    key: readRegularFile(args["tls-key"], MAX_PEM_FILE_BYTES, "TLS private key"),
    cert: readRegularFile(args["tls-cert"], MAX_PEM_FILE_BYTES, "TLS certificate"),
  };
  if (fingerprintOfPem(tlsIdentity.cert).length !== 64) throw new Error("invalid TLS certificate fingerprint");
} catch (error) {
  fail(`cannot load relay configuration: ${error.message}`);
}

const node = new ChainNode({
  dataDir: args.data,
  genesis,
  validator: null, // Explicitly no validator key: this process verifies, syncs, and relays only.
  tlsIdentity,
  nodeIdentity,
  trustedNodes,
  selfUrl: args.self ?? `https://${host.includes(":") ? `[${host}]` : host}:${port}`,
  log: (msg) => console.error(JSON.stringify({ event: "log", msg })),
  storage,
});
const server = createHttpServer(node, tlsIdentity);
let shuttingDown = false;
let serverStartPromise = null;
let serverClosePromise = null;

function closeServer() {
  if (serverClosePromise) return serverClosePromise;
  serverClosePromise = (async () => {
    if (serverStartPromise) {
      try { await serverStartPromise; } catch { return; }
    }
    if (!server.listening) return;
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  })();
  return serverClosePromise;
}

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    node.stop();
    await closeServer();
    await node.close();
    process.exitCode = 0;
  } catch (error) {
    console.error(JSON.stringify({ event: "shutdown-error", message: error.message }));
    process.exitCode = 1;
  }
}

try {
  await node.init();
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  for (const peer of args.peers) node.addPeer(peer);
  serverStartPromise = new Promise((resolve, reject) => {
    const onError = (error) => { server.off("listening", onListening); reject(error); };
    const onListening = () => { server.off("error", onError); resolve(); };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
  await serverStartPromise;
  if (shuttingDown) {
    await closeServer();
  } else {
    await node.syncFromPeers();
    if (!shuttingDown) {
      node.start();
      console.log(JSON.stringify({
        event: "ready",
        role: "relay",
        nodeId: nodeIdentity.nodeId,
        url: node.selfUrl,
        height: node.tip.height,
        validator: false,
      }));
    }
  }
} catch (error) {
  console.error(JSON.stringify({ event: "startup-error", message: error.message }));
  try { await closeServer(); } catch (closeError) {
    console.error(JSON.stringify({ event: "server-close-error", message: closeError.message }));
  }
  try { await node.close(); } catch (closeError) {
    console.error(JSON.stringify({ event: "storage-lock-release-error", message: closeError.message }));
  }
  process.exitCode = 1;
}
