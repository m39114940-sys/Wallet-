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
// Add --wallet-api-port 8545 to serve the browser wallet API (node/wallet-api.js) on loopback HTTP.
// Add --metrics-port 9090 --metrics-token-file ./secrets/metrics-token to expose
// Prometheus metrics on loopback with a bearer token (B125).
// Put it behind a TLS reverse proxy on the wallet's origin; see deploy/Caddyfile.example.
//
// Relay mode verifies and forwards certified chain data without validator signing keys.

import { constants, closeSync, fstatSync, lstatSync, openSync } from "node:fs";
import { ChainNode, createHttpServer } from "./node.js";
import { TxReplayGuard } from "./tx-security.js";
import { createWalletApiServer } from "./wallet-api.js";
import { createMetricsEndpoint } from "./metrics-endpoint.js";
import { redact } from "./redact.js";
import { resolveMetricsConfig } from "./monitoring-config.js";
import { fingerprintOfPem } from "./tls.js";
import { isEncryptedKeyfile, openValidatorKey, rekeyKeyfile } from "./keyfile.js";
import { loadNodeIdentity } from "./identity.js";
import { loadTrustList } from "./trustlist.js";
import { normalizeUrl } from "./peerbook.js";
import { isIP } from "node:net";
import { existsSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { createRemoteValidatorSignerClient } from "./remote-validator-signer-client.js";
import { runStartupRollbackGuard } from "./startup-rollback-guard.js";
import { normalizeP2PAbuseLimits } from "./p2p-abuse-limits.js";
import { normalizePeerSourceLimits } from "./p2p-source-diversity.js";
import { genesisBlock } from "../chain/core.js";
import { parseJsonWithoutDuplicateKeys } from "./strict-json.js";
import { readBoundedFileDescriptor } from "./bounded-file.js";
import { normalizeDurableStoreOptions } from "./durable-store-lifecycle.js";
import { exportStateSnapshot, importStateSnapshot } from "./state-snapshot.js";
import { normalizeElectionOptions } from "../chain/hybrid-elections.js";

const MAX_GENESIS_FILE_BYTES = 16 * 1024 * 1024;
const MAX_VALIDATOR_KEY_FILE_BYTES = 256 * 1024;
const MAX_SIGNER_CA_FILE_BYTES = 256 * 1024;
const MAX_P2P_ABUSE_CONFIG_BYTES = 64 * 1024;
const MAX_P2P_SOURCE_CONFIG_BYTES = 64 * 1024;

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
    if (!opened.isFile() || opened.size > maxBytes || process.platform !== "win32" && (opened.dev !== before.dev || opened.ino !== before.ino)) {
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
    "--identity", "--trust", "--peer", "--round-ms", "--store", "--loss-rate", "--loss-seed", "--self", "--max-mempool-bytes",
    "--delay-ms", "--duplicate-rate", "--reorder-window-ms", "--delay-jitter",
    "--wallet-api-port", "--wallet-api-host",
    "--metrics-port", "--metrics-host", "--metrics-token-file",
    "--signer-endpoint", "--signer-ca", "--signer-fingerprint", "--signer-identity", "--validator-public-key",
    "--rekey-keyfile", "--old-passphrase", "--new-passphrase", "--rekey-iterations",
    "--rollback-guard-checkpoint", "--rollback-guard-policy", "--rollback-guard-revocations",
    "--rollback-guard-ledger", "--rollback-guard-state-root", "--p2p-abuse-config", "--p2p-source-config",
    "--max-tx-transition-entries", "--max-tx-transition-bytes",
    "--max-tx-settlement-entries", "--max-tx-settlement-bytes",
    "--max-mempool-entries", "--max-witness-entries", "--max-witness-bytes",
    "--max-admission-ledger-entries", "--max-admission-ledger-bytes",
    "--max-mining-lease-entries", "--max-mining-lease-bytes",
    "--max-evidence-entries", "--max-evidence-bytes",
    "--audit-retention-depth", "--sealed-segment-max-entries",
    "--election-rule", "--election-minimum-stake", "--election-validator-count",
  ]);
  const flagOptions = new Set(["--rollback-guard"]);
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (flagOptions.has(key)) {
      const name = key.slice(2);
      if (Object.hasOwn(args, name)) throw new Error(`duplicate option: ${key}`);
      args[name] = true;
      continue;
    }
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

const MAX_CHAIN_FILE_BYTES = 64 * 1024 * 1024;

async function runSnapshotCommand(argv) {
  const sub = argv[0];
  if (sub !== "export" && sub !== "import") throw new Error("usage: node node/cli.js snapshot export|import ...");
  const opts = {};
  const valueOpts = new Set(["--data", "--genesis", "--out", "--output", "--destination", "--snapshot", "--input", "--in", "--source", "--segment-size"]);
  for (let i = 1; i < argv.length; i += 1) {
    const key = argv[i];
    if (!valueOpts.has(key)) throw new Error(`unknown option: ${key}`);
    const value = argv[++i];
    if (value === undefined || value.startsWith("--")) throw new Error(`missing value for ${key}`);
    opts[key] = value;
  }
  const get = (...names) => {
    for (const name of names) if (opts[name] !== undefined) return opts[name];
    return undefined;
  };

  if (sub === "export") {
    const dataDir = get("--data");
    const genesisPath = get("--genesis");
    const out = get("--out", "--output", "--destination");
    if (!dataDir) throw new Error("--data is required");
    if (!genesisPath) throw new Error("--genesis is required");
    if (!out) throw new Error("--out is required");
    const genesis = parseJsonWithoutDuplicateKeys(readStartupFile(genesisPath, MAX_GENESIS_FILE_BYTES, "Genesis file"));
    const chainPath = join(dataDir, "chain.json");
    let blocks;
    if (existsSync(chainPath)) {
      const stored = JSON.parse(readStartupFile(chainPath, MAX_CHAIN_FILE_BYTES, "chain file"));
      blocks = Array.isArray(stored.blocks) ? stored.blocks : [genesisBlock(genesis)];
    } else {
      blocks = [genesisBlock(genesis)];
    }
    const segmentSize = get("--segment-size") === undefined ? 256 : Number(get("--segment-size"));
    const result = await exportStateSnapshot({ blocks, config: genesis, outputDir: out, segmentSize });
    console.log(JSON.stringify({ event: "snapshot-export", output: out, height: blocks[blocks.length - 1].height, segments: result.segmentCount }));
    return;
  }

  const dataDir = get("--data");
  const genesisPath = get("--genesis");
  const snap = get("--snapshot", "--input", "--in", "--source");
  if (!dataDir) throw new Error("--data is required");
  if (!genesisPath) throw new Error("--genesis is required");
  if (!snap) throw new Error("--snapshot is required");
  const genesis = parseJsonWithoutDuplicateKeys(readStartupFile(genesisPath, MAX_GENESIS_FILE_BYTES, "Genesis file"));
  let sourceDir;
  let manifestPath;
  const st = statSync(snap);
  if (st.isFile()) manifestPath = snap;
  else sourceDir = snap;
  const result = await importStateSnapshot({ sourceDir, manifestPath, dataDir, config: genesis, overwrite: true });
  console.log(JSON.stringify({ event: "snapshot-import", dataDir, height: result.height, stateRoot: result.stateRoot }));
}


const rawArgs = process.argv.slice(2);
if (rawArgs[0] === "snapshot") {
  try { await runSnapshotCommand(rawArgs.slice(1)); } catch (error) { fail(error?.message ?? String(error)); }
  process.exit(0);
}

let args;
try { args = parseArgs(process.argv.slice(2)); }
catch (error) { fail(error.message); }

if (args["rekey-keyfile"] !== undefined) {
  const oldPass = args["old-passphrase"];
  const newPass = args["new-passphrase"];
  if (typeof oldPass !== "string" || typeof newPass !== "string") {
    fail("--rekey-keyfile requires --old-passphrase and --new-passphrase");
  }
  const iterations = args["rekey-iterations"] === undefined ? undefined : Number(args["rekey-iterations"]);
  try {
    rekeyKeyfile(args["rekey-keyfile"], oldPass, newPass, iterations);
  } catch (error) {
    fail(`rekey failed: ${error?.message ?? error}`);
  }
  console.log("Keyfile passphrase changed successfully.");
  process.exit(0);
}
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
const port = Number(args.port);
if (!Number.isInteger(port) || port < 1 || port > 65535 || !args.data || !args.genesis) {
  fail("--port must be an integer between 1 and 65535; --data and --genesis are required");
}
if (mode === "validator" && !remoteSignerOptionsPresent && !args["validator-key"]) {
  fail("validator mode requires --validator-key or the complete remote signer configuration");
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

// B125: monitoring is off unless both a port and a token file are given. The
// endpoint is loopback-only and needs a bearer token on every scrape.
let metricsConfig = null;
try {
  metricsConfig = resolveMetricsConfig({
    port: args["metrics-port"],
    tokenFile: args["metrics-token-file"],
    host: args["metrics-host"],
    p2pPort: port,
    walletApiPort,
  });
} catch (error) {
  fail(error.message);
}
if (metricsConfig && args["metrics-host"] === undefined) metricsConfig.host = "127.0.0.1";

const rollbackGuardOptionNames = [
  "rollback-guard-checkpoint", "rollback-guard-policy", "rollback-guard-revocations",
  "rollback-guard-ledger", "rollback-guard-state-root",
];
if (args["rollback-guard"] === true) {
  if (!args["rollback-guard-checkpoint"] || !args["rollback-guard-policy"]) {
    fail("--rollback-guard requires --rollback-guard-checkpoint and --rollback-guard-policy");
  }
  if (args["rollback-guard-state-root"] !== undefined &&
      !/^[0-9a-f]{64}$/.test(args["rollback-guard-state-root"])) {
    fail("--rollback-guard-state-root must be a lowercase 64-hex hash");
  }
} else if (rollbackGuardOptionNames.some((name) => args[name] !== undefined)) {
  fail("rollback guard options require --rollback-guard");
}
const rollbackGuard = args["rollback-guard"] === true
  ? {
    enabled: true,
    checkpointPath: args["rollback-guard-checkpoint"],
    policyPath: args["rollback-guard-policy"],
    ...(args["rollback-guard-revocations"] !== undefined ? { revocationsPath: args["rollback-guard-revocations"] } : {}),
    ...(args["rollback-guard-ledger"] !== undefined ? { ledgerPath: args["rollback-guard-ledger"] } : {}),
    ...(args["rollback-guard-state-root"] !== undefined ? { stateRoot: args["rollback-guard-state-root"] } : {}),
  }
  : null;

let p2pAbuseLimits = {};
if (args["p2p-abuse-config"] !== undefined) {
  try {
    p2pAbuseLimits = parseJsonWithoutDuplicateKeys(
      readStartupFile(args["p2p-abuse-config"], MAX_P2P_ABUSE_CONFIG_BYTES, "P2P abuse config file"),
    );
    normalizeP2PAbuseLimits(p2pAbuseLimits);
  } catch (err) {
    fail(`invalid P2P abuse config: ${err.message}`);
  }
}

let peerSourceLimits = {};
if (args["p2p-source-config"] !== undefined) {
  try {
    peerSourceLimits = parseJsonWithoutDuplicateKeys(
      readStartupFile(args["p2p-source-config"], MAX_P2P_SOURCE_CONFIG_BYTES, "P2P source diversity config file"),
    );
    normalizePeerSourceLimits(peerSourceLimits);
  } catch (err) {
    fail(`invalid P2P source diversity config: ${err.message}`);
  }
}

const durableStoreOptions = {};
for (const [flag, name] of Object.entries({
  "max-tx-transition-entries": "maxTxTransitionEntries",
  "max-tx-transition-bytes": "maxTxTransitionBytes",
  "max-tx-settlement-entries": "maxTxSettlementEntries",
  "max-tx-settlement-bytes": "maxTxSettlementBytes",
  "max-mempool-entries": "maxMempoolEntries",
  "max-witness-entries": "maxWitnessEntries",
  "max-witness-bytes": "maxWitnessBytes",
  "max-admission-ledger-entries": "maxAdmissionLedgerEntries",
  "max-admission-ledger-bytes": "maxAdmissionLedgerBytes",
  "max-mining-lease-entries": "maxMiningLeaseEntries",
  "max-mining-lease-bytes": "maxMiningLeaseBytes",
  "max-evidence-entries": "maxEvidenceEntries",
  "max-evidence-bytes": "maxEvidenceBytes",
  "audit-retention-depth": "auditRetentionDepth",
  "sealed-segment-max-entries": "sealedSegmentMaxEntries",
})) {
  if (args[flag] === undefined) continue;
  const value = Number(args[flag]);
  if (!Number.isSafeInteger(value)) fail(`--${flag} must be an integer`);
  durableStoreOptions[name] = value;
}
try {
  normalizeDurableStoreOptions(durableStoreOptions);
} catch (err) {
  fail(err.message);
}

const electionOptions = {};
if (args["election-rule"] !== undefined) electionOptions.electionRule = args["election-rule"];
if (args["election-minimum-stake"] !== undefined) electionOptions.electionMinimumStake = args["election-minimum-stake"];
if (args["election-validator-count"] !== undefined) {
  const value = Number(args["election-validator-count"]);
  if (!Number.isSafeInteger(value)) fail("--election-validator-count must be an integer");
  electionOptions.electionValidatorCount = value;
}
try {
  normalizeElectionOptions(electionOptions);
} catch (err) {
  fail(err.message);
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
const lossSeedRaw = args["loss-seed"];
const lossSeed = (lossSeedRaw === undefined || lossSeedRaw === null) ? null : Number(lossSeedRaw);
if (lossSeed !== null && !Number.isFinite(lossSeed)) fail("--loss-seed must be a finite number");
if (lossRate > 0 && process.env.SNN_ALLOW_TEST_FAULTS !== "1") fail("--loss-rate is test-only; set SNN_ALLOW_TEST_FAULTS=1 to use it");
const delayMs = Number(args["delay-ms"] ?? 0);
if (!Number.isFinite(delayMs) || delayMs < 0) fail("--delay-ms must be a non-negative number");
const duplicateRate = Number(args["duplicate-rate"] ?? 0);
if (!Number.isFinite(duplicateRate) || duplicateRate < 0 || duplicateRate > 1) fail("--duplicate-rate must be between 0 and 1");
const reorderWindowMs = Number(args["reorder-window-ms"] ?? 0);
if (!Number.isFinite(reorderWindowMs) || reorderWindowMs < 0) fail("--reorder-window-ms must be a non-negative number");
const delayJitter = String(args["delay-jitter"] ?? "0") === "1" || String(args["delay-jitter"] ?? "").toLowerCase() === "true";
if ((delayMs > 0 || duplicateRate > 0 || reorderWindowMs > 0) && process.env.SNN_ALLOW_TEST_FAULTS !== "1") fail("test-only fault flags require SNN_ALLOW_TEST_FAULTS=1");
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
  lossSeed,
  delayMs,
  delayJitter,
  duplicateRate,
  reorderWindowMs,
  trustedNodes,
  selfUrl: args.self ?? normalizeUrl(`https://${host.includes(":") ? `[${host}]` : host}:${port}`),
  roundMs: Number(args["round-ms"] ?? 1000),
  maxMempoolBytes: Number(args["max-mempool-bytes"] ?? 8 * 1024 * 1024),
  ...durableStoreOptions,
  ...electionOptions,
  p2pAbuseLimits,
  peerSourceLimits,
  log: (msg) => console.error(JSON.stringify({ event: "log", msg })),
  storage,
});
const server = createHttpServer(node, tlsIdentity);
const walletApi = walletApiPort === null ? null : createWalletApiServer(node);
let metricsEndpoint = null;
let shuttingDown = false;
let serverStartPromise = null;
let serverClosePromise = null;

function closeServer() {
  if (serverClosePromise) return serverClosePromise;
  serverClosePromise = (async () => {
    if (serverStartPromise) {
      try { await serverStartPromise; } catch { return; }
    }
    for (const listener of [metricsEndpoint?.server, walletApi, server]) {
      if (!listener?.listening) continue;
      try { listener.closeAllConnections?.(); } catch {}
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
  if (rollbackGuard !== null) {
    runStartupRollbackGuard({
      dataDir: args.data,
      chainId: genesis.chainId,
      genesisHash: genesisBlock(genesis).hash,
      guard: rollbackGuard,
      log: (msg) => console.error(JSON.stringify({ event: "log", msg })),
    });
  }
  await node.init();
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  // Resume from a SIGSTOP (used by tests and operators) should trigger catch-up immediately
  // instead of waiting for the next periodic sync interval.
  process.on("SIGCONT", () => {
    if (shuttingDown) return;
    (async () => {
      // Re-establish peer connections that may have been dropped while frozen,
      // then catch up aggressively. Every step is bounded and failures are logged.
      try { await node.maintainPeers(); } catch (err) { node.log("sigcont maintainPeers: " + (err?.code ?? "") + " " + (err?.message ?? "")); }
      for (let i = 0; i < 10; i++) {
        try { await node.syncFromPeers({ maxDurationMs: 10_000 }); } catch (err) {
          node.log("sigcont sync: " + (err?.code ?? "") + " " + (err?.message ?? ""));
          if (err?.code === "STORAGE_FAULT") throw err;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    })().catch((err) => { node.log("sigcont handler failed: " + (err?.message ?? String(err))); });
  });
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
  if (metricsConfig) {
    metricsEndpoint = createMetricsEndpoint({ node, token: metricsConfig.token, host: metricsConfig.host, port: metricsConfig.port });
    await metricsEndpoint.ready;
    console.log(JSON.stringify({ event: "metrics", url: `http://${metricsConfig.host}:${metricsEndpoint.port}/metrics` }));
  }

  if (shuttingDown) {
    await closeServer();
  } else {
    // Startup sync is best-effort and bounded: an overloaded or unreachable peer must not
    // block block production or wallet availability forever. Retry with backoff and log failures.
    let startupSyncError = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await node.syncFromPeers({ maxDurationMs: 10_000 });
        startupSyncError = null;
        break;
      } catch (err) {
        startupSyncError = err;
        node.log("startup sync attempt " + (attempt + 1) + " failed: " + (err?.code ?? "") + " " + (err?.message ?? String(err)));
        if (attempt < 2) await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
      }
    }
    if (startupSyncError) node.log("startup sync exhausted retries; starting node: " + (startupSyncError?.code ?? "") + " " + (startupSyncError?.message ?? String(startupSyncError)));
    if (!shuttingDown) {
      node.start();
      console.log(JSON.stringify({ event: "ready", url: node.selfUrl, height: node.tip.height }));
    }
  }
} catch (error) {
  console.error(JSON.stringify({ event: "startup-error", message: redact(error.message) }));
  try { await closeServer(); } catch (closeError) {
    console.error(JSON.stringify({ event: "server-close-error", message: closeError.message }));
  }
  try { await node.close(); } catch (closeError) {
    console.error(JSON.stringify({ event: "storage-lock-release-error", message: closeError.message }));
  }
  process.exitCode = 1;
}
