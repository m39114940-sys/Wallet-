#!/usr/bin/env node
// Starts a validator or a standalone relay. Validator example (validator 1 of a 4-validator network):
//   node node/cli.js --port 8001 --data ./data/1 --genesis ./net/genesis.json \
//     --validator-key ./net/validator-1.json --peer https://127.0.0.1:8002 --round-ms 1000
//
// Add --wallet-api-port 8545 to serve the browser wallet API (node/wallet-api.js) on loopback HTTP.
// Put it behind a TLS reverse proxy on the wallet's origin; see deploy/Caddyfile.example.
//
// Relay mode verifies and forwards certified chain data without validator signing keys.

import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { ChainNode, createHttpServer } from "./node.js";
import { createWalletApiServer } from "./wallet-api.js";
import { fingerprintOfPem } from "./tls.js";
import { isEncryptedKeyfile, openValidatorKey } from "./keyfile.js";
import { loadNodeIdentity } from "./identity.js";
import { loadTrustList } from "./trustlist.js";
import { normalizeUrl } from "./peerbook.js";
import { isIP } from "node:net";

const MAX_GENESIS_FILE_BYTES = 16 * 1024 * 1024;
const MAX_VALIDATOR_KEY_FILE_BYTES = 256 * 1024;

// Read security-sensitive startup files without following symlinks on platforms that support
// O_NOFOLLOW. lstat + fstat also require a regular file and bound memory use.
function readStartupFile(path, maxBytes, label) {
  let fd;
  try {
    const before = lstatSync(path);
    if (!before.isFile() || before.isSymbolicLink()) {
      throw new Error(`${label} must be a regular file, not a symlink`);
    }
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
  const valueOptions = new Set([
    "--mode", "--port", "--host", "--data", "--genesis", "--validator-key",
    "--identity", "--trust", "--peer", "--round-ms", "--store", "--loss-rate", "--self",
    "--wallet-api-port", "--wallet-api-host",
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (!valueOptions.has(key)) throw new Error(`unknown option: ${key}`);
    const value = argv[++i];
    if (value === undefined || value.startsWith("--")) throw new Error(`missing value for ${key}`);
    if (key === "--peer") {
      args.peers.push(value);
      continue;
    }
    const name = key.slice(2);
    if (Object.hasOwn(args, name)) throw new Error(`duplicate option: ${key}`);
    args[name] = value;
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
const mode = args.mode ?? "validator";
if (mode !== "validator" && mode !== "relay") fail("--mode must be validator or relay");
const host = args.host ?? "127.0.0.1";
const port = Number(args.port);
if (!Number.isInteger(port) || port < 1 || port > 65535 || !args.data || !args.genesis) {
  fail("--port must be an integer between 1 and 65535; --data and --genesis are required");
}

let walletApiPort = null;
const walletApiHost = args["wallet-api-host"] ?? "127.0.0.1";
function isLoopbackHost(host) {
  if (host === "localhost" || host === "::1") return true;
  if (isIP(host) !== 4) return false;
  const octets = host.split(".").map(Number);
  return octets.length === 4 && octets[0] === 127 && octets.every((part) => Number.isInteger(part) && part >= 0 && part <= 255);
}
if (args["wallet-api-port"] !== undefined) {
  if (!isLoopbackHost(walletApiHost)) {
    fail("--wallet-api-host must be localhost, 127.0.0.0/8, or ::1; the wallet API is plain HTTP and must stay behind a same-host TLS reverse proxy");
  }
  walletApiPort = Number(args["wallet-api-port"]);
  if (!Number.isInteger(walletApiPort) || walletApiPort < 1 || walletApiPort > 65535 || walletApiPort === port) {
    fail("--wallet-api-port must be an integer between 1 and 65535 and differ from --port");
  }
} else if (args["wallet-api-host"] !== undefined) {
  fail("--wallet-api-host requires --wallet-api-port");
}

let genesis;
try {
  genesis = JSON.parse(readStartupFile(args.genesis, MAX_GENESIS_FILE_BYTES, "Genesis file"));
} catch (err) {
  fail(`cannot read Genesis file: ${err.message}`);
}

let validator = null;
let nodeIdentity = null;
let tlsIdentity = null;
if (mode === "validator") {
  if (!args["validator-key"]) fail("validator mode requires --validator-key");
  let keyFile;
  try {
    keyFile = JSON.parse(readStartupFile(args["validator-key"], MAX_VALIDATOR_KEY_FILE_BYTES, "validator key file"));
  } catch (err) {
    fail(`cannot read validator key file: ${err.message}`);
  }
  // Plaintext key files remain supported by low-level test helpers only. The node CLI is a
  // production-like entry point and must never start a validator with an unencrypted signing key.
  if (!isEncryptedKeyfile(keyFile)) fail("plaintext validator key files are not accepted by the node CLI; create an encrypted key file");
  try {
    validator = openValidatorKey(keyFile, process.env.SNN_VALIDATOR_PASSPHRASE);
  } catch (err) {
    fail(`cannot open validator key: ${err.message}`);
  }
  const entry = genesis.validators.find((v) => v.publicKey === validator.publicKey);
  if (!entry) fail("validator key is not in the genesis validator set");
  if (!validator.tls?.key || !validator.tls?.cert) fail("validator key file has no TLS identity");
  if (fingerprintOfPem(validator.tls.cert) !== entry.tlsFingerprint) {
    fail("TLS certificate does not match the fingerprint in the genesis");
  }
  tlsIdentity = { key: validator.tls.key, cert: validator.tls.cert };
} else {
  if (args["validator-key"]) fail("relay mode must not receive a validator key");
  if (!args.identity || !args.trust) fail("relay mode requires --identity and --trust");
  try {
    nodeIdentity = loadNodeIdentity(args.identity, process.env.SNN_IDENTITY_PASSPHRASE);
  } catch (err) {
    fail(`cannot open relay identity: ${err.message}`);
  }
  if (!nodeIdentity.tls?.key || !nodeIdentity.tls?.cert ||
      fingerprintOfPem(nodeIdentity.tls.cert) !== nodeIdentity.tls.fingerprint) {
    fail("relay identity must contain a valid encrypted TLS identity; create it with node/tools.js relay-identity");
  }
  tlsIdentity = { key: nodeIdentity.tls.key, cert: nodeIdentity.tls.cert };
}
if (args.identity && !nodeIdentity) {
  try {
    nodeIdentity = loadNodeIdentity(args.identity, process.env.SNN_IDENTITY_PASSPHRASE);
  } catch (err) {
    fail(`cannot open node identity: ${err.message}`);
  }
}
try {
  args.peers = args.peers.map(normalizeUrl);
  if (args.self) args.self = normalizeUrl(args.self);
} catch {
  fail("peer and self URLs must be valid HTTPS URLs without credentials, query strings, or fragments");
}
// --store json (default, chain.json) or log (append-only blocks-log/). Existing nodes keep json unless started with --store log.
const storage = args.store ?? "json";
if (storage !== "json" && storage !== "log") fail("--store must be json or log");
const lossRate = Number(args["loss-rate"] ?? 0);
if (!Number.isFinite(lossRate) || lossRate < 0 || lossRate > 1) fail("--loss-rate must be between 0 and 1");
if (lossRate > 0 && process.env.SNN_ALLOW_TEST_FAULTS !== "1") fail("--loss-rate is test-only; set SNN_ALLOW_TEST_FAULTS=1 to use it");
if (args.trust && !nodeIdentity) fail("--trust requires --identity");
let trustedNodes;
try {
  trustedNodes = args.trust ? loadTrustList(args.trust) : new Map();
} catch (err) {
  fail(`cannot read trust list: ${err.message}`);
}
const node = new ChainNode({
  dataDir: args.data,
  genesis,
  validator: validator ? { publicKey: validator.publicKey, privateKeyDer: validator.privateKeyDer } : null,
  tlsIdentity,
  nodeIdentity,
  lossRate,
  trustedNodes,
  selfUrl: args.self ?? normalizeUrl(`https://${host.includes(":") ? `[${host}]` : host}:${port}`),
  roundMs: Number(args["round-ms"] ?? 1000),
  log: (msg) => console.error(JSON.stringify({ event: "log", msg })),
  storage,
});
const server = createHttpServer(node, tlsIdentity);
const walletApi = walletApiPort === null ? null : createWalletApiServer(node);
let shuttingDown = false;
let serverStartPromise = null;
let serverClosePromise = null;

function closeServer() {
  if (serverClosePromise) return serverClosePromise;
  serverClosePromise = (async () => {
    if (serverStartPromise) {
      try { await serverStartPromise; } catch { return; }
    }
    for (const listener of [walletApi, server]) {
      if (!listener?.listening) continue;
      await new Promise((resolve, reject) => {
        listener.close((error) => error ? reject(error) : resolve());
      });
    }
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
    const onError = (error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
  await serverStartPromise;
  if (walletApi) {
    await new Promise((resolve, reject) => {
      walletApi.once("error", reject);
      walletApi.listen(walletApiPort, walletApiHost, () => {
        walletApi.off("error", reject);
        resolve();
      });
    });
    console.log(JSON.stringify({ event: "wallet-api", url: `http://${walletApiHost.includes(":") ? `[${walletApiHost}]` : walletApiHost}:${walletApiPort}/wallet-api/v1` }));
  }

  if (shuttingDown) {
    await closeServer();
  } else {
    await node.syncFromPeers();
    if (!shuttingDown) {
      node.start();
      console.log(JSON.stringify({ event: "ready", url: node.selfUrl, height: node.tip.height }));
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
