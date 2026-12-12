#!/usr/bin/env node
// Starts a validator or a standalone relay. Validator example (validator 1 of a 4-validator network):
//   node node/cli.js --port 8001 --data ./data/1 --genesis ./net/genesis.json \
//     --validator-key ./net/validator-1.json --peer https://127.0.0.1:8002 --round-ms 1000
// Remote signer mode (no local consensus key is loaded into this process):
//   node node/cli.js --port 8001 --data ./data/1 --genesis ./net/genesis.json \
//     --identity ./net/validator-node-identity.json --validator-public-key <64-hex-public-key> \
//     --signer-endpoint https://signer.example:9443 --signer-ca ./net/signer-ca.pem \
//     --signer-fingerprint <64-hex-SPKI-fingerprint> --signer-identity ./net/signer-client-identity.json
//
// Relay mode verifies and forwards certified chain data without validator signing keys.

import { constants, closeSync, fstatSync, lstatSync, openSync } from "node:fs";
import { ChainNode, createHttpServer } from "./node.js";
import { createClientApiServer } from "./client-api.js";
import { fingerprintOfPem } from "./tls.js";
import { isEncryptedKeyfile, openValidatorKey } from "./keyfile.js";
import { loadNodeIdentity } from "./identity.js";
import { loadTrustList } from "./trustlist.js";
import { normalizeUrl } from "./peerbook.js";
import { createRemoteValidatorSignerClient } from "./remote-validator-signer-client.js";
import { parseJsonWithoutDuplicateKeys } from "./strict-json.js";
import { readBoundedFileDescriptor } from "./bounded-file.js";

const MAX_GENESIS_FILE_BYTES = 16 * 1024 * 1024;
const MAX_VALIDATOR_KEY_FILE_BYTES = 256 * 1024;
const MAX_SIGNER_CA_FILE_BYTES = 256 * 1024;
const MAX_CLIENT_API_TLS_FILE_BYTES = 256 * 1024;

// Read security-sensitive startup files without following symlinks on platforms that support
// O_NOFOLLOW. lstat + fstat validate the opened object; the descriptor read independently
// enforces the byte ceiling even if the file grows after those checks.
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
    return readBoundedFileDescriptor(fd, maxBytes, label);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function parseArgs(argv) {
  const args = { peers: [] };
  const valueOptions = new Set([
    "--mode", "--port", "--host", "--data", "--genesis", "--validator-key",
    "--identity", "--trust", "--peer", "--round-ms", "--store", "--loss-rate", "--self",
    "--signer-endpoint", "--signer-ca", "--signer-fingerprint", "--signer-identity", "--validator-public-key",
    "--client-api-port", "--client-api-host", "--client-api-key", "--client-api-cert", "--client-api-origin",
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
    if (key === "--client-api-origin") {
      args.clientApiOrigins ??= [];
      args.clientApiOrigins.push(value);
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
const remoteSignerOptionNames = ["signer-endpoint", "signer-ca", "signer-fingerprint", "signer-identity", "validator-public-key"];
const remoteSignerOptionsPresent = remoteSignerOptionNames.some((name) => args[name] !== undefined);
const remoteSignerOptionsComplete = remoteSignerOptionNames.every((name) => args[name] !== undefined);
if (mode === "validator" && remoteSignerOptionsPresent && !remoteSignerOptionsComplete) {
  fail("remote signer mode requires --signer-endpoint, --signer-ca, --signer-fingerprint, --signer-identity, and --validator-public-key together");
}
if (mode === "validator" && remoteSignerOptionsPresent && args["validator-key"]) {
  fail("remote signer mode and --validator-key are mutually exclusive; local fallback is not permitted");
}
if (mode === "relay" && remoteSignerOptionsPresent) {
  fail("relay mode cannot be configured with a validator remote signer");
}
const host = args.host ?? "127.0.0.1";
const clientApiOptionsPresent = ["client-api-port", "client-api-key", "client-api-cert"].some((name) => args[name] !== undefined);
const clientApiOptionsComplete = ["client-api-port", "client-api-key", "client-api-cert"].every((name) => args[name] !== undefined);
if (clientApiOptionsPresent && !clientApiOptionsComplete) fail("wallet client API requires --client-api-port, --client-api-key, and --client-api-cert together");
if (!clientApiOptionsPresent && (args["client-api-host"] !== undefined || (args.clientApiOrigins?.length ?? 0) > 0)) fail("--client-api-host and --client-api-origin require the complete wallet client API option set");
const clientApiPort = clientApiOptionsPresent ? Number(args["client-api-port"]) : null;
if (clientApiOptionsPresent && (!Number.isInteger(clientApiPort) || clientApiPort < 1 || clientApiPort > 65535 || clientApiPort === Number(args.port))) fail("--client-api-port must be a valid port different from the peer --port");
const port = Number(args.port);
if (!Number.isInteger(port) || port < 1 || port > 65535 || !args.data || !args.genesis) {
  fail("--port must be an integer between 1 and 65535; --data and --genesis are required");
}
if (mode === "validator" && !remoteSignerOptionsPresent && !args["validator-key"]) {
  fail("validator mode requires --validator-key or the complete remote signer configuration");
}

let genesis;
try {
  genesis = parseJsonWithoutDuplicateKeys(readStartupFile(args.genesis, MAX_GENESIS_FILE_BYTES, "Genesis file"));
} catch (err) {
  fail(`cannot read Genesis file: ${err.message}`);
}

let validator = null;
let nodeIdentity = null;
let tlsIdentity = null;
if (mode === "validator" && remoteSignerOptionsPresent) {
  if (!args.identity) fail("remote signer validator mode requires --identity for the validator node TLS identity");
  if (!/^[0-9a-f]{64}$/.test(args["validator-public-key"])) fail("--validator-public-key must be a lowercase 32-byte hex public key");
  const entry = genesis.validators.find((v) => v.publicKey === args["validator-public-key"]);
  if (!entry) fail("remote signer public key is not in the genesis validator set");
  try {
    nodeIdentity = loadNodeIdentity(args.identity, process.env.SNN_IDENTITY_PASSPHRASE);
  } catch (err) {
    fail(`cannot open validator node identity: ${err.message}`);
  }
  if (!nodeIdentity.tls?.key || !nodeIdentity.tls?.cert ||
      fingerprintOfPem(nodeIdentity.tls.cert) !== entry.tlsFingerprint ||
      nodeIdentity.tls.fingerprint !== entry.tlsFingerprint) {
    fail("validator node TLS identity does not match the validator certificate fingerprint in Genesis");
  }
  let signerIdentity;
  try {
    signerIdentity = loadNodeIdentity(args["signer-identity"], process.env.SNN_SIGNER_IDENTITY_PASSPHRASE);
  } catch (err) {
    fail(`cannot open remote signer client identity: ${err.message}`);
  }
  if (!signerIdentity.tls?.key || !signerIdentity.tls?.cert ||
      fingerprintOfPem(signerIdentity.tls.cert) !== signerIdentity.tls.fingerprint) {
    fail("remote signer client identity must contain a valid encrypted TLS identity");
  }
  if (signerIdentity.tls.fingerprint === nodeIdentity.tls.fingerprint) {
    fail("remote signer mTLS identity must be separate from the validator node TLS identity");
  }
  let signerCa;
  try {
    signerCa = readStartupFile(args["signer-ca"], MAX_SIGNER_CA_FILE_BYTES, "remote signer CA file");
  } catch (err) {
    fail(`cannot read remote signer CA file: ${err.message}`);
  }
  if (!/^[0-9a-f]{64}$/.test(args["signer-fingerprint"])) {
    fail("--signer-fingerprint must be a lowercase SHA-256 SPKI fingerprint");
  }
  try {
    validator = createRemoteValidatorSignerClient({
      endpoint: args["signer-endpoint"],
      chainId: genesis.chainId,
      validator: args["validator-public-key"],
      identity: { key: signerIdentity.tls.key, cert: signerIdentity.tls.cert },
      ca: signerCa,
      serverFingerprint: args["signer-fingerprint"],
    });
  } catch (err) {
    fail(`cannot configure remote validator signer: ${err.message}`);
  }
  tlsIdentity = { key: nodeIdentity.tls.key, cert: nodeIdentity.tls.cert };
} else if (mode === "validator") {
  let keyFile;
  try {
    keyFile = parseJsonWithoutDuplicateKeys(
      readStartupFile(args["validator-key"], MAX_VALIDATOR_KEY_FILE_BYTES, "validator key file"),
    );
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
  // Preserve the remote signer interface; never silently downgrade to a local private key.
  validator: validator
    ? (typeof validator.sign === "function" ? validator : { publicKey: validator.publicKey, privateKeyDer: validator.privateKeyDer })
    : null,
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
let clientApiServer = null;
if (clientApiOptionsPresent) {
  let clientApiKey;
  let clientApiCert;
  try {
    clientApiKey = readStartupFile(args["client-api-key"], MAX_CLIENT_API_TLS_FILE_BYTES, "wallet client API private key").toString("utf8");
    clientApiCert = readStartupFile(args["client-api-cert"], MAX_CLIENT_API_TLS_FILE_BYTES, "wallet client API certificate").toString("utf8");
  } catch (err) { fail("cannot read wallet client API TLS files: " + err.message); }
  try {
    clientApiServer = createClientApiServer(node, { tlsOptions: { key: clientApiKey, cert: clientApiCert }, allowedOrigins: args.clientApiOrigins ?? [] });
  } catch (err) { fail("cannot configure wallet client API: " + err.message); }
}
let shuttingDown = false;
let serverStartPromise = null;
let serverClosePromise = null;
let clientApiStartPromise = null;
let clientApiClosePromise = null;

function closeServer() {
  if (serverClosePromise) return serverClosePromise;
  serverClosePromise = (async () => {
    if (serverStartPromise) {
      try { await serverStartPromise; } catch { return; }
    }
    if (!server.listening) return;
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  })();
  return serverClosePromise;
}

function closeClientApiServer() {
  if (clientApiClosePromise) return clientApiClosePromise;
  clientApiClosePromise = (async () => {
    if (clientApiStartPromise) { try { await clientApiStartPromise; } catch { return; } }
    if (!clientApiServer?.listening) return;
    await new Promise((resolve, reject) => clientApiServer.close((error) => error ? reject(error) : resolve()));
  })();
  return clientApiClosePromise;
}

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    node.stop();
    await closeServer();
    await closeClientApiServer();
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

  if (clientApiServer) {
    const clientApiHost = args["client-api-host"] ?? "127.0.0.1";
    clientApiStartPromise = new Promise((resolve, reject) => {
      const onError = (error) => { clientApiServer.off("listening", onListening); reject(error); };
      const onListening = () => { clientApiServer.off("error", onError); resolve(); };
      clientApiServer.once("error", onError);
      clientApiServer.once("listening", onListening);
      clientApiServer.listen(clientApiPort, clientApiHost);
    });
    await clientApiStartPromise;
  }

  if (shuttingDown) {
    await closeServer();
    await closeClientApiServer();
  } else {
    await node.syncFromPeers();
    if (!shuttingDown) {
      node.start();
      console.log(JSON.stringify({ event: "ready", url: node.selfUrl, height: node.tip.height, walletClientApi: clientApiServer ? ("https://" + (args["client-api-host"] ?? "127.0.0.1") + ":" + clientApiPort) : null }));
    }
  }
} catch (error) {
  console.error(JSON.stringify({ event: "startup-error", message: error.message }));
  try { await closeServer(); await closeClientApiServer(); } catch (closeError) {
    console.error(JSON.stringify({ event: "server-close-error", message: closeError.message }));
  }
  try { await node.close(); } catch (closeError) {
    console.error(JSON.stringify({ event: "storage-lock-release-error", message: closeError.message }));
  }
  process.exitCode = 1;
}
