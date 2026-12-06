#!/usr/bin/env node
// Starts one validator node. Example (validator 1 of a 4-validator network):
//   node node/cli.js --port 8001 --data ./data/1 --genesis ./net/genesis.json \
//     --validator-key ./net/validator-1.json --peer https://127.0.0.1:8002 --round-ms 1000
//
// Every node is a validator for now. Relay nodes need their own pinned identity, which is not built yet.

import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { ChainNode, createHttpServer } from "./node.js";
import { fingerprintOfPem } from "./tls.js";
import { isEncryptedKeyfile, openValidatorKey } from "./keyfile.js";
import { loadNodeIdentity } from "./identity.js";
import { loadTrustList } from "./trustlist.js";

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
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`missing value for ${key}`);
    if (key === "--peer") args.peers.push(value);
    else args[key.replace(/^--/, "")] = value;
  }
  return args;
}

function fail(message) {
  console.error(message);
  process.exit(2);
}

const args = parseArgs(process.argv.slice(2));
const host = args.host ?? "127.0.0.1";
const port = Number(args.port);
if (!Number.isInteger(port) || !args.data || !args.genesis || !args["validator-key"]) {
  fail(
    "required: --port <n> --data <dir> --genesis <file> --validator-key <file> [--peer <https-url>]... [--round-ms <n>] [--store json|log]",
  );
}

let genesis;
let keyFile;
try {
  genesis = JSON.parse(readStartupFile(args.genesis, MAX_GENESIS_FILE_BYTES, "Genesis file"));
} catch (err) {
  fail(`cannot read Genesis file: ${err.message}`);
}
try {
  keyFile = JSON.parse(readStartupFile(args["validator-key"], MAX_VALIDATOR_KEY_FILE_BYTES, "validator key file"));
} catch (err) {
  fail(`cannot read validator key file: ${err.message}`);
}
// Plaintext key files remain supported by low-level test helpers only. The node CLI is a
// production-like entry point and must never start a validator with an unencrypted signing key.
if (!isEncryptedKeyfile(keyFile)) {
  fail("plaintext validator key files are not accepted by the node CLI; create an encrypted key file");
}
// Encrypted key files need SNN_VALIDATOR_PASSPHRASE in the environment. It is never accepted as an argument.
let validator;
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
for (const peer of args.peers) {
  if (!peer.startsWith("https://")) fail(`peer must use https: ${peer}`);
}
// --store json (default, chain.json) or log (append-only blocks-log/). Existing nodes keep json unless started with --store log.
const storage = args.store ?? "json";
if (storage !== "json" && storage !== "log") fail("--store must be json or log");
const lossRate = Number(args["loss-rate"] ?? 0);
if (!Number.isFinite(lossRate) || lossRate < 0 || lossRate > 1) fail("--loss-rate must be between 0 and 1");
if (lossRate > 0 && process.env.SNN_ALLOW_TEST_FAULTS !== "1") fail("--loss-rate is test-only; set SNN_ALLOW_TEST_FAULTS=1 to use it");

if (args.trust && !args.identity) fail("--trust requires --identity");
const node = new ChainNode({
  dataDir: args.data,
  genesis,
  validator: { publicKey: validator.publicKey, privateKeyDer: validator.privateKeyDer },
  tlsIdentity: { key: validator.tls.key, cert: validator.tls.cert },
  // Optional Ed25519 node identity, sealed with SNN_IDENTITY_PASSPHRASE.
  nodeIdentity: args.identity ? loadNodeIdentity(args.identity, process.env.SNN_IDENTITY_PASSPHRASE) : null,
  // --loss-rate is test-only fault injection: it drops that fraction of outbound peer messages.
  // It is refused unless SNN_ALLOW_TEST_FAULTS=1 is set, so a production node cannot drop traffic by accident.
  lossRate,
  trustedNodes: args.trust ? loadTrustList(args.trust) : new Map(),
  selfUrl: args.self ?? `https://${host}:${port}`,
  roundMs: Number(args["round-ms"] ?? 1000),
  log: (msg) => console.error(JSON.stringify({ event: "log", msg })),
  storage,
});
const server = createHttpServer(node, { key: validator.tls.key, cert: validator.tls.cert });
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
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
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
