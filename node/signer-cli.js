#!/usr/bin/env node
// Runs one isolated remote validator signer for one Genesis validator.
// This is a reference deployment process, not an HSM or multi-host signer.
import {
  constants, closeSync, fstatSync, lstatSync, openSync, readFileSync,
} from "node:fs";
import { validateGenesis } from "../chain/core.js";
import { signText, verifyText } from "../chain/crypto.js";
import { parseJsonWithoutDuplicateKeys } from "./strict-json.js";
import { isEncryptedKeyfile, openValidatorKey } from "./keyfile.js";
import { loadNodeIdentity } from "./identity.js";
import { fingerprintOfPem } from "./tls.js";
import { ValidatorSignerJournal } from "./validator-signer-journal.js";
import { RemoteValidatorSignerService } from "./remote-validator-signer-service.js";
import { createRemoteValidatorSignerHttpsServer } from "./remote-validator-signer-https.js";

const MAX_GENESIS_BYTES = 16 * 1024 * 1024;
const MAX_KEYFILE_BYTES = 256 * 1024;
const MAX_CA_BYTES = 256 * 1024;
const HASH = /^[0-9a-f]{64}$/;

function readRegularFile(path, maxBytes, label) {
  let fd;
  try {
    const before = lstatSync(path);
    if (!before.isFile() || before.isSymbolicLink()) throw new Error(`${label} must be a regular file`);
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size < 1 || opened.size > maxBytes ||
        opened.dev !== before.dev || opened.ino !== before.ino) {
      throw new Error(`${label} is invalid or exceeds its size limit`);
    }
    return readFileSync(fd, "utf8");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function parseArgs(argv) {
  const args = { clientFingerprints: [] };
  const values = new Set([
    "--host", "--port", "--data", "--genesis", "--validator-key",
    "--identity", "--client-ca", "--client-fingerprint",
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const option = argv[i];
    if (!values.has(option)) throw new Error(`unknown option: ${option}`);
    const value = argv[++i];
    if (value === undefined || value.startsWith("--")) throw new Error(`missing value for ${option}`);
    if (option === "--client-fingerprint") {
      args.clientFingerprints.push(value);
      continue;
    }
    const name = option.slice(2);
    if (Object.hasOwn(args, name)) throw new Error(`duplicate option: ${option}`);
    args[name] = value;
  }
  return args;
}

function validateArgs(args) {
  for (const name of ["data", "genesis", "validator-key", "identity", "client-ca", "port"]) {
    if (!args[name]) throw new Error(`--${name} is required`);
  }
  const port = Number(args.port);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error("--port must be an integer between 1 and 65535");
  }
  if (args.clientFingerprints.length === 0 ||
      args.clientFingerprints.some((value) => !HASH.test(value)) ||
      new Set(args.clientFingerprints).size !== args.clientFingerprints.length) {
    throw new Error("one or more unique lowercase --client-fingerprint values are required");
  }
  return port;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const port = validateArgs(args);
  const host = args.host ?? "127.0.0.1";

  const genesis = parseJsonWithoutDuplicateKeys(
    readRegularFile(args.genesis, MAX_GENESIS_BYTES, "Genesis file"),
  );
  validateGenesis(genesis);
  const keyFile = parseJsonWithoutDuplicateKeys(
    readRegularFile(args["validator-key"], MAX_KEYFILE_BYTES, "validator key file"),
  );
  if (!isEncryptedKeyfile(keyFile)) throw new Error("signer process accepts encrypted validator keyfiles only");
  const validator = openValidatorKey(keyFile, process.env.SNN_VALIDATOR_PASSPHRASE);
  const genesisEntry = genesis.validators?.find((entry) => entry.publicKey === validator.publicKey);
  if (!genesisEntry) throw new Error("validator public key is not present in the supplied Genesis");
  if (!validator.tls?.cert || fingerprintOfPem(validator.tls.cert) !== genesisEntry.tlsFingerprint) {
    throw new Error("validator keyfile TLS certificate does not match its Genesis fingerprint");
  }
  if (typeof genesisEntry.tlsFingerprint !== "string" || !HASH.test(genesisEntry.tlsFingerprint)) {
    throw new Error("remote signer requires a Genesis-registered validator TLS fingerprint");
  }
  const startupChallenge = `SNN-REMOTE-SIGNER-STARTUP-v1|${genesis.chainId}|${validator.publicKey}`;
  const startupSignature = await signText(validator.privateKeyDer, startupChallenge);
  if (!(await verifyText(validator.publicKey, startupChallenge, startupSignature))) {
    throw new Error("validator private key does not match its Genesis public key");
  }

  const serverIdentity = loadNodeIdentity(args.identity, process.env.SNN_SIGNER_IDENTITY_PASSPHRASE);
  if (!serverIdentity.tls?.key || !serverIdentity.tls?.cert ||
      fingerprintOfPem(serverIdentity.tls.cert) !== serverIdentity.tls.fingerprint) {
    throw new Error("signer server identity must contain a valid encrypted TLS identity");
  }
  if (serverIdentity.tls.fingerprint === genesisEntry.tlsFingerprint ||
      args.clientFingerprints.includes(serverIdentity.tls.fingerprint)) {
    throw new Error("signer server TLS identity must be separate from validator peer and signer client identities");
  }
  if (args.clientFingerprints.includes(genesisEntry.tlsFingerprint)) {
    throw new Error("signer client identity must be separate from the validator peer TLS identity");
  }

  const clientCa = readRegularFile(args["client-ca"], MAX_CA_BYTES, "signer client CA file");
  const journal = new ValidatorSignerJournal({
    dataDir: args.data,
    chainId: genesis.chainId,
    publicKey: validator.publicKey,
    privateKeyDer: validator.privateKeyDer,
  });
  let service;
  let server;
  try {
    service = new RemoteValidatorSignerService({
      authorizations: args.clientFingerprints.map((clientFingerprint) => ({
        clientFingerprint,
        chainId: genesis.chainId,
        validator: validator.publicKey,
        journal,
      })),
    });
    server = createRemoteValidatorSignerHttpsServer({
      service,
      key: serverIdentity.tls.key,
      cert: serverIdentity.tls.cert,
      clientCa,
    });
    await new Promise((resolve, reject) => {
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
  } catch (error) {
    if (service) await service.close();
    else journal.close();
    throw error;
  }

  let closePromise;
  const shutdown = () => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      try {
        await new Promise((resolve, reject) => {
          if (!server.listening) return resolve();
          server.close((error) => error ? reject(error) : resolve());
        });
        await service.close();
        process.exitCode = 0;
      } catch (error) {
        console.error(JSON.stringify({ event: "signer-shutdown-error", message: error.message }));
        process.exitCode = 1;
      }
    })();
    return closePromise;
  };
  const address = server.address();
  console.log(JSON.stringify({
    event: "signer-ready",
    host: typeof address === "object" && address ? address.address : host,
    port: typeof address === "object" && address ? address.port : port,
    chainId: genesis.chainId,
    validator: validator.publicKey,
    authorizedClients: args.clientFingerprints.length,
    tls: "TLSv1.3+mTLS",
  }));
  // Keep the service alive while listening; a signal closes HTTP first, then drains
  // in-flight signer work and releases the exclusive journal lock.
  await new Promise((resolve) => {
    const onSignal = () => { void shutdown().finally(resolve); };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  });
}

try {
  await main();
} catch (error) {
  console.error(JSON.stringify({ event: "signer-startup-error", message: error.message }));
  process.exitCode = 2;
}
