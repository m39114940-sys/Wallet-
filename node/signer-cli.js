#!/usr/bin/env node
// Runs one isolated remote validator signer for one Genesis validator.
// This is a reference deployment process, not an HSM or multi-host signer.
import {
  constants, closeSync, existsSync, fstatSync, lstatSync, openSync,
} from "node:fs";
import { validateGenesis } from "../chain/core.js";
import { signText, verifyText } from "../chain/crypto.js";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseJsonWithoutDuplicateKeys } from "./strict-json.js";
import { readBoundedFileDescriptor } from "./bounded-file.js";
import { isEncryptedKeyfile, openValidatorKey } from "./keyfile.js";
import { loadNodeIdentity } from "./identity.js";
import { fingerprintOfPem } from "./tls.js";
import { ValidatorSignerJournal } from "./validator-signer-journal.js";
import { signMessageWithKeyProvider } from "./key-provider.js";
import { createEnforcedKeyProvider, normalizeKeyPolicyMode } from "./production-key-policy.js";
import { RemoteValidatorSignerService } from "./remote-validator-signer-service.js";
import { createRemoteValidatorSignerHttpsServer } from "./remote-validator-signer-https.js";
import { reconcileSignerStartup } from "./signer-startup-reconciliation.js";
import { loadSignerWitnessTrustAnchor } from "./signer-witness-trust-anchor.js";
import { createRemoteSignerWitnessClient } from "./signer-anti-rollback-witness.js";
import { createWitnessV2SignerRuntime } from "./witness-v2-signer-runtime.js";
import { transferOwnership, assertSigningAllowed, validateOwnershipRecord } from "./signer-ownership.js";

const MAX_GENESIS_BYTES = 16 * 1024 * 1024;
const MAX_KEYFILE_BYTES = 256 * 1024;
const MAX_CA_BYTES = 256 * 1024;
const HASH = /^[0-9a-f]{64}$/;
const INSTANCE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

// Check the opened file identity and size, then enforce the byte ceiling during the
// descriptor read itself so an in-place growth cannot bypass the startup limit.
function readRegularFile(path, maxBytes, label) {
  let fd;
  try {
    const before = lstatSync(path);
    if (!before.isFile() || before.isSymbolicLink()) throw new Error(`${label} must be a regular file`);
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size < 1 || opened.size > maxBytes ||
        process.platform !== "win32" && (opened.dev !== before.dev || opened.ino !== before.ino)) {
      throw new Error(`${label} is invalid or exceeds its size limit`);
    }
    return readBoundedFileDescriptor(fd, maxBytes, label, opened.size);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function parseArgs(argv) {
  const args = { clientFingerprints: [] };
  const values = new Set([
    "--host", "--port", "--data", "--genesis", "--validator-key", "--provider-module",
    "--key-provider", "--validator-public-key", "--identity", "--client-ca", "--client-fingerprint",
    "--startup-reconciliation-module", "--witness-trust-anchor",
    "--signer-instance-id", "--anti-rollback-witness-endpoint",
    "--anti-rollback-witness-fingerprint", "--anti-rollback-witness-identity",
    "--witness-v2-module", "--ownership", "--signing-key",
  ]);
  const flags = new Set(["--initialize-signer-journal", "--allow-legacy-witness-v1", "--production"]);
  for (let i = 0; i < argv.length; i += 1) {
    const option = argv[i];
    if (flags.has(option)) {
      const name = option.slice(2);
      if (Object.hasOwn(args, name)) throw new Error(`duplicate option: ${option}`);
      args[name] = true;
      continue;
    }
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
  for (const name of [
    "data", "genesis", "identity", "client-ca", "startup-reconciliation-module", "witness-trust-anchor",
    "signer-instance-id", "anti-rollback-witness-endpoint", "anti-rollback-witness-fingerprint",
    "anti-rollback-witness-identity", "port",
  ]) {
    if (!args[name]) throw new Error(`--${name} is required`);
  }
  if (!INSTANCE_ID.test(args["signer-instance-id"])) {
    throw new Error("--signer-instance-id must be 1-128 characters of [A-Za-z0-9._:-]");
  }
  if (!HASH.test(args["anti-rollback-witness-fingerprint"])) {
    throw new Error("--anti-rollback-witness-fingerprint must be a lowercase SHA-256 SPKI fingerprint");
  }
  const hasKeyfile = Boolean(args["validator-key"]);
  const hasProvider = Boolean(args["provider-module"]);
  const hasKeyProvider = Boolean(args["key-provider"]);
  const modeCount = [hasKeyfile, hasProvider, hasKeyProvider].filter(Boolean).length;
  if (modeCount !== 1) {
    if (!hasKeyProvider) {
      throw new Error("exactly one of --validator-key or --provider-module is required");
    }
    throw new Error("exactly one of --validator-key, --provider-module, or --key-provider is required");
  }
  if ((hasProvider || hasKeyProvider) && (!args["validator-public-key"] || !HASH.test(args["validator-public-key"]))) {
    throw new Error("--provider-module/--key-provider requires a valid --validator-public-key");
  }
  if (hasKeyfile && args["validator-public-key"]) {
    throw new Error("--validator-public-key is only valid with --provider-module or --key-provider");
  }
  if (hasKeyProvider) {
    let parsed;
    try { parsed = JSON.parse(args["key-provider"]); } catch { throw new Error("--key-provider must be valid JSON"); }
    if (!parsed || typeof parsed !== "object" || typeof parsed.type !== "string") {
      throw new Error("--key-provider must be an object with a type field");
    }
  }
  if (args["witness-v2-module"] && args["allow-legacy-witness-v1"]) {
    throw new Error("SIGNER_WITNESS_V2_AND_LEGACY_EXCLUSIVE: --witness-v2-module cannot be combined with --allow-legacy-witness-v1");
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
  if (args.ownership) {
    let record;
    try {
      record = parseJsonWithoutDuplicateKeys(args.ownership);
    } catch (error) {
      console.error(JSON.stringify({ event: "signer-ownership-error", message: "invalid ownership JSON" }));
      process.exitCode = 2;
      return;
    }
    try {
      validateOwnershipRecord(record);
    } catch (error) {
      console.error(JSON.stringify({ event: "signer-ownership-error", message: error.code ?? error.message }));
      process.exitCode = 2;
      return;
    }
    if (args["signing-key"]) {
      if (!/^[0-9a-fA-F]{64}$/.test(args["signing-key"])) {
        console.error(JSON.stringify({ event: "signer-ownership-error", message: "invalid signing key" }));
        process.exitCode = 2;
        return;
      }
      try {
        assertSigningAllowed({
          record,
          signingPublicKey: args["signing-key"],
          epoch: record.ownerEpoch,
        });
      } catch (error) {
        console.error(JSON.stringify({ event: "signer-ownership-error", message: error.code ?? error.message }));
        process.exitCode = 2;
        return;
      }
    }
    console.log(JSON.stringify({
      ownerEpoch: record.ownerEpoch,
      activeSigningPublicKey: record.activeSigningPublicKey,
    }));
    process.exitCode = 0;
    return;
  }
  const port = validateArgs(args);
  // Two explicit signing modes exist. The Witness v2 mode requires an operator
  // module that supplies the four-authority INTENT/key gates; the CLI composes
  // them with the durable evidence gate, checkpoint/replay store and pipeline.
  // The legacy single-witness journal path stays a conspicuous test-only opt-in.
  const v2Mode = Boolean(args["witness-v2-module"]);
  if (!v2Mode) {
    if (args["allow-legacy-witness-v1"] !== true) {
      throw new Error("SIGNER_WITNESS_V2_RUNTIME_REQUIRED: legacy Witness v1 signing is disabled by default; use --witness-v2-module for the Witness v2 path or --allow-legacy-witness-v1 only for controlled test environments");
    }
    if (process.env.NODE_ENV === "production") {
      throw new Error("LEGACY_WITNESS_V1_FORBIDDEN_IN_PRODUCTION: the compatibility path cannot be enabled in production");
    }
    if (process.env.NODE_ENV !== "test") {
      throw new Error("LEGACY_WITNESS_V1_TEST_ONLY: the compatibility path is permitted only when NODE_ENV=test");
    }
  }
  const host = args.host ?? "127.0.0.1";

  const genesis = parseJsonWithoutDuplicateKeys(
    readRegularFile(args.genesis, MAX_GENESIS_BYTES, "Genesis file"),
  );
  validateGenesis(genesis);
  let validator = null;
  let publicKey;
  let genesisEntry;
  if (args["provider-module"] || args["key-provider"]) {
    publicKey = args["validator-public-key"];
    genesisEntry = genesis.validators?.find((entry) => entry.publicKey === publicKey);
    if (!genesisEntry) throw new Error("provider public key is not present in the supplied Genesis");
  } else {
    const keyFile = parseJsonWithoutDuplicateKeys(
      readRegularFile(args["validator-key"], MAX_KEYFILE_BYTES, "validator key file"),
    );
    if (!isEncryptedKeyfile(keyFile)) throw new Error("signer process accepts encrypted validator keyfiles only");
    validator = openValidatorKey(keyFile, process.env.SNN_VALIDATOR_PASSPHRASE);
    publicKey = validator.publicKey;
    genesisEntry = genesis.validators?.find((entry) => entry.publicKey === publicKey);
    if (!genesisEntry) throw new Error("validator public key is not present in the supplied Genesis");
    if (!validator.tls?.cert || fingerprintOfPem(validator.tls.cert) !== genesisEntry.tlsFingerprint) {
      throw new Error("validator keyfile TLS certificate does not match its Genesis fingerprint");
    }
  }
  if (typeof genesisEntry.tlsFingerprint !== "string" || !HASH.test(genesisEntry.tlsFingerprint)) {
    throw new Error("remote signer requires a Genesis-registered validator TLS fingerprint");
  }
  if (validator) {
    const startupChallenge = `SNN-REMOTE-SIGNER-STARTUP-v1|${genesis.chainId}|${publicKey}`;
    const startupSignature = await signText(validator.privateKeyDer, startupChallenge);
    if (!(await verifyText(publicKey, startupChallenge, startupSignature))) {
      throw new Error("validator private key does not match its Genesis public key");
    }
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

  // The anti-rollback witness client uses its own mTLS identity, separate from
  // the signer server, signer clients, and the validator peer identity.
  const witnessClientIdentity = loadNodeIdentity(
    args["anti-rollback-witness-identity"],
    process.env.SNN_WITNESS_CLIENT_IDENTITY_PASSPHRASE,
  );
  if (!witnessClientIdentity.tls?.key || !witnessClientIdentity.tls?.cert ||
      fingerprintOfPem(witnessClientIdentity.tls.cert) !== witnessClientIdentity.tls.fingerprint) {
    throw new Error("anti-rollback witness client identity must contain a valid encrypted TLS identity");
  }
  const witnessClientFingerprint = witnessClientIdentity.tls.fingerprint;
  if (witnessClientFingerprint === serverIdentity.tls.fingerprint ||
      witnessClientFingerprint === genesisEntry.tlsFingerprint ||
      args.clientFingerprints.includes(witnessClientFingerprint)) {
    throw new Error("anti-rollback witness client identity must be separate from signer server, signer client, and validator peer identities");
  }
  const witnessClient = createRemoteSignerWitnessClient({
    endpoint: args["anti-rollback-witness-endpoint"],
    identity: {
      chainId: genesis.chainId,
      validatorPublicKey: publicKey,
      signerInstanceId: args["signer-instance-id"],
    },
    clientIdentity: { key: witnessClientIdentity.tls.key, cert: witnessClientIdentity.tls.cert },
    serverFingerprint: args["anti-rollback-witness-fingerprint"],
  });

  const clientCa = readRegularFile(args["client-ca"], MAX_CA_BYTES, "signer client CA file");
  let provider = null;
  let reconciliationProvider = null;
  let v2Gates = null;
  let witnessV2Runtime = null;
  let reconciliationReceipt = null;
  let journal = null;
  let service;
  let server;
  try {
    // First enrollment must be explicit. Without --initialize-signer-journal a
    // missing journal halts startup (it may have been deleted or rolled back).
    // With it, an existing journal is refused, and the empty journal is written
    // only after startup reconciliation proves the external Witness holds the
    // matching enrollment (generation 0, canonical empty digest).
    const initializeJournal = args["initialize-signer-journal"] === true;
    if (initializeJournal && existsSync(join(args.data, "validator-signer-journal.json"))) {
      throw new Error("--initialize-signer-journal is only valid for first enrollment; a signer journal already exists");
    }
    let journalConfig = {
      dataDir: args.data,
      chainId: genesis.chainId,
      publicKey,
      onMissingJournal: initializeJournal ? "create" : "halt",
      witness: witnessClient,
    };
    const keyPolicyMode = normalizeKeyPolicyMode(args.production ? "production" : "development");
    if (keyPolicyMode === "production" && args["validator-key"]) {
      throw new Error("production mode requires --key-provider with a pkcs11 HSM; a local validator key file is not allowed");
    }
    if (keyPolicyMode === "production" && args["provider-module"]) {
      throw new Error("production mode requires --key-provider with a pkcs11 HSM; signer provider modules are not allowed");
    }
    if (args["provider-module"]) {
      const providerPath = resolve(args["provider-module"]);
      const providerStat = lstatSync(providerPath);
      if (!providerStat.isFile() || providerStat.isSymbolicLink()) {
        throw new Error("provider module must be a regular, non-symlink file");
      }
      const providerModule = await import(pathToFileURL(providerPath).href);
      if (typeof providerModule.createSignerProvider !== "function") {
        throw new Error("provider module must export createSignerProvider()");
      }
      provider = await providerModule.createSignerProvider({
        chainId: genesis.chainId,
        validator: publicKey,
        genesis: structuredClone(genesis),
      });
      if (!provider || provider.publicKey !== publicKey || typeof provider.signMessage !== "function") {
        throw new Error("signer provider must expose the configured publicKey and signMessage(preimage)");
      }
      const challenge = `SNN-REMOTE-SIGNER-STARTUP-v1|${genesis.chainId}|${publicKey}`;
      const challengeSignature = await provider.signMessage(challenge);
      if (!(await verifyText(publicKey, challenge, challengeSignature))) {
        throw new Error("signer provider failed its startup key-identity challenge");
      }
      journalConfig.signMessage = (message) => provider.signMessage(message);
    } else if (args["key-provider"]) {
      const config = JSON.parse(args["key-provider"]);
      // B125: in production the provider must be a healthy pkcs11 HSM; the policy
      // module refuses software seeds before they are read and never falls back.
      const kp = createEnforcedKeyProvider(config.type, config, { mode: keyPolicyMode });
      if (kp.publicKey.toLowerCase() !== publicKey.toLowerCase()) {
        throw new Error("key provider public key does not match --validator-public-key");
      }
      if (typeof kp.health === "function") {
        const h = kp.health();
        if (!h || h.ok !== true) throw new Error("key provider is unhealthy");
      }
      const challenge = `SNN-REMOTE-SIGNER-STARTUP-v1|${genesis.chainId}|${publicKey}`;
      const signMessage = signMessageWithKeyProvider(kp);
      const challengeSignature = await signMessage(challenge);
      if (!(await verifyText(publicKey, challenge, challengeSignature))) {
        throw new Error("key provider failed its startup key-identity challenge");
      }
      journalConfig.keyProvider = kp;
    } else {
      journalConfig.privateKeyDer = validator.privateKeyDer;
    }
    journal = new ValidatorSignerJournal(journalConfig);
    // Contract section 6: the local journal must equal the witnessed generation
    // and digest (or, on first enrollment, the witnessed empty journal at
    // generation 0) before chain reconciliation. Any mismatch halts startup.
    const witnessState = await journal.attachWitness();
    if (initializeJournal && witnessState.generation !== 0) {
      throw new Error("first enrollment requires the anti-rollback witness at generation 0");
    }
    const reconciliationPath = resolve(args["startup-reconciliation-module"]);
    const reconciliationStat = lstatSync(reconciliationPath);
    if (!reconciliationStat.isFile() || reconciliationStat.isSymbolicLink()) {
      throw new Error("startup reconciliation module must be a regular, non-symlink file");
    }
    const reconciliationModule = await import(pathToFileURL(reconciliationPath).href);
    if (typeof reconciliationModule.createStartupReconciliationProvider !== "function") {
      throw new Error("startup reconciliation module must export createStartupReconciliationProvider()");
    }
    reconciliationProvider = await reconciliationModule.createStartupReconciliationProvider({
      chainId: genesis.chainId,
      validator: publicKey,
      genesis: structuredClone(genesis),
      dataDir: resolve(args.data),
      journal,
    });
    if (typeof reconciliationProvider?.signerInstanceId !== "string" ||
        !/^[A-Za-z0-9._:-]{1,128}$/.test(reconciliationProvider.signerInstanceId)) {
      throw new Error("startup reconciliation provider must expose its configured signerInstanceId");
    }
    if (reconciliationProvider.signerInstanceId !== args["signer-instance-id"]) {
      throw new Error("startup reconciliation signerInstanceId must match --signer-instance-id");
    }
    const trustContext = loadSignerWitnessTrustAnchor(
      resolve(args["witness-trust-anchor"]),
      genesis.chainId,
    );
    reconciliationReceipt = await reconcileSignerStartup({
      provider: reconciliationProvider,
      journal,
      genesis,
      chainId: genesis.chainId,
      validator: publicKey,
      signerInstanceId: reconciliationProvider.signerInstanceId,
      trustContext,
    });
    if (reconciliationReceipt.status !== "reconciled" || reconciliationReceipt.signingAllowed !== true) {
      throw new Error("startup reconciliation did not authorize signing");
    }
    if (initializeJournal) {
      if (reconciliationReceipt.signerGeneration !== 0 || reconciliationReceipt.signerRecordCount !== 0) {
        throw new Error("first enrollment must reconcile the empty journal at generation 0");
      }
      journal.ensurePersisted();
    }
    if (v2Mode) {
      const modulePath = resolve(args["witness-v2-module"]);
      const moduleStat = lstatSync(modulePath);
      if (!moduleStat.isFile() || moduleStat.isSymbolicLink()) {
        throw new Error("witness v2 module must be a regular, non-symlink file");
      }
      const witnessV2Module = await import(pathToFileURL(modulePath).href);
      if (typeof witnessV2Module.createWitnessV2Gates !== "function") {
        throw new Error("witness v2 module must export createWitnessV2Gates()");
      }
      v2Gates = await witnessV2Module.createWitnessV2Gates({
        chainId: genesis.chainId,
        validator: publicKey,
        signerInstanceId: args["signer-instance-id"],
        genesis: structuredClone(genesis),
        dataDir: resolve(args.data),
        journal,
      });
      if (!v2Gates || typeof v2Gates.createGates !== "function") {
        throw new Error("witness v2 module must return an object exposing createGates()");
      }
      witnessV2Runtime = createWitnessV2SignerRuntime({
        chainId: genesis.chainId,
        validatorPublicKey: publicKey,
        signerInstanceId: args["signer-instance-id"],
        durableDir: resolve(args.data),
        evidenceDir: join(resolve(args.data), "signer-startup-evidence"),
        reconciliation: reconciliationReceipt,
        createGates: v2Gates.createGates,
      });
      // Fail closed before the TLS listener starts: no signature is possible
      // until the durable startup evidence passes and durable state is verified.
      await witnessV2Runtime.restore();
    }
    service = new RemoteValidatorSignerService({
      authorizations: args.clientFingerprints.map((clientFingerprint) => ({
        clientFingerprint,
        chainId: genesis.chainId,
        validator: publicKey,
        journal,
        ...(witnessV2Runtime ? { signer: witnessV2Runtime } : {}),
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
    try {
      if (service) await service.close();
      else if (journal) await journal.closeAsync();
    } finally {
      if (provider && typeof provider.close === "function") await provider.close();
      if (reconciliationProvider && typeof reconciliationProvider.close === "function") await reconciliationProvider.close();
      if (v2Gates && typeof v2Gates.close === "function") await v2Gates.close();
    }
    throw error;
  }

  let closePromise;
  const shutdown = () => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      const failures = [];
      try {
        await new Promise((resolve, reject) => {
          if (!server.listening) return resolve();
          server.close((error) => error ? reject(error) : resolve());
        });
      } catch (error) {
        failures.push(error);
      }
      try {
        await service.close();
      } catch (error) {
        failures.push(error);
      }
      try {
        if (provider && typeof provider.close === "function") await provider.close();
      } catch (error) {
        failures.push(error);
      }
      try {
        if (reconciliationProvider && typeof reconciliationProvider.close === "function") {
          await reconciliationProvider.close();
        }
      } catch (error) {
        failures.push(error);
      }
      try {
        if (v2Gates && typeof v2Gates.close === "function") await v2Gates.close();
      } catch (error) {
        failures.push(error);
      }
      if (failures.length > 0) {
        console.error(JSON.stringify({
          event: "signer-shutdown-error",
          failures: failures.map((error) => error.message),
        }));
        process.exitCode = 1;
      } else {
        process.exitCode = 0;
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
    validator: publicKey,
    authorizedClients: args.clientFingerprints.length,
    startupReconciliation: reconciliationReceipt.status,
    startupChainTipHeight: reconciliationReceipt.chainTipHeight,
    antiRollbackWitness: "attached",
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
