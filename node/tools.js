// Creates the files a network needs: a genesis config and one key file per validator.
// Usage: SNN_VALIDATOR_PASSPHRASE=... node node/tools.js validator-identity <file> <commonName>
//        SNN_VALIDATOR_PASSPHRASE=... SNN_IDENTITY_PASSPHRASE=... node node/tools.js validator-node-identity <validator-keyfile> <output-file>
 //        SNN_SIGNER_IDENTITY_PASSPHRASE=... node node/tools.js signer-identity <file> <commonName>
//        node node/tools.js assemble-genesis <template.json> <roster.json> <output.json>
//        SNN_VALIDATOR_PASSPHRASE=... [SNN_BLOCK_MAX_TXS=... SNN_BLOCK_MAX_BYTES=...] node node/tools.js init <dir> <chainId> <address> [<address> ...]
// Default: 4 validators with equal stake and a 40% weight cap, so a 4-node test network can run.
// Production networks need at least 10 validators for a 10% cap (see docs/consensus-design.md).

import { constants, mkdirSync, writeFileSync, readFileSync, lstatSync, realpathSync, unlinkSync, openSync, fstatSync, closeSync, fsyncSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createAccount, toHex } from "../js/signing.js";
import { createGenesisConfig } from "../chain/core.js";
import { validateBlockLimits } from "../chain/blocklimits.js";
import { createTlsIdentity, fingerprintOfPem } from "./tls.js";
import { encryptKeyfile, isEncryptedKeyfile, openValidatorKey } from "./keyfile.js";
import { createNodeIdentity, saveNodeIdentity } from "./identity.js";
import { assembleGenesisFromPublicRoster } from "./genesis-roster.js";
import { parseJsonWithoutDuplicateKeys } from "./strict-json.js";

export const DEFAULT_VALIDATORS = 4;
export const DEFAULT_MAX_SHARE_BPS = 4000; // 40%, for a 4-validator test network
export const DEFAULT_STAKE = "1000000000"; // 1000 SNN in micro-units

export async function generateValidatorKey() {
  const account = await createAccount();
  return { privateKeyDer: toHex(account.privateKeyDer), publicKey: toHex(account.publicKey) };
}

 // Generate one operator-local validator identity. Only the encrypted keyfile is persisted;
 // the public key and TLS fingerprint are safe to publish for a later, separately approved roster.
 // This does NOT create a proof of possession or enroll the identity into any Genesis.
function assertPrivateKeyDirectory(file) {
  const dir = resolve(dirname(file));
  const unsafe = (reason) => {
    const error = new Error(`VALIDATOR_KEY_DIR_UNSAFE: ${reason}`);
    error.code = "VALIDATOR_KEY_DIR_UNSAFE";
    throw error;
  };
  // Reject symlinked ancestors too, not only a symlink at the final directory component.
  if (realpathSync(dir) !== dir) unsafe("parent path must not traverse symlinks");

  const finalStat = lstatSync(dir);
  const ownerMatches = typeof process.getuid !== "function" || finalStat.uid === process.getuid();
  if (!finalStat.isDirectory() || finalStat.isSymbolicLink() || !ownerMatches ||
      (process.platform !== "win32" && (finalStat.mode & 0o077) !== 0)) {
    unsafe("parent directory must be owned by this user, non-symlink, and private (0700 or stricter)");
  }

  // A private leaf is not sufficient if an ancestor can be replaced by another user.
  // Sticky shared directories (for example /tmp) are allowed; writable non-sticky
  // ancestors are rejected. This is a path-hardening check, not an openat-style
  // race-free filesystem transaction.
  if (process.platform !== "win32") {
    let current = dir;
    for (;;) {
      const stat = lstatSync(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        unsafe("every parent path component must be a real directory");
      }
      const writableByOthers = (stat.mode & 0o022) !== 0;
      const sticky = (stat.mode & 0o1000) !== 0;
      if (writableByOthers && !sticky) {
        unsafe("writable ancestor directories must have the sticky bit set");
      }
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
}

function readEncryptedValidatorKeyfile(path) {
  let fd;
  try {
    const before = lstatSync(path);
    if (!before.isFile() || before.isSymbolicLink() || before.size < 1 || before.size > 256 * 1024) {
      throw new Error("validator keyfile must be a regular file no larger than 256 KiB");
    }
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size !== before.size || process.platform !== "win32" && (opened.dev !== before.dev || opened.ino !== before.ino)) {
      throw new Error("validator keyfile changed or is not a regular file");
    }
    return parseJsonWithoutDuplicateKeys(readFileSync(fd, "utf8"));
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// Create a node identity that carries only the Genesis-registered peer TLS key,
// not the validator consensus private key. Run this provisioning step offline.
export async function createValidatorNodeIdentityFile(validatorKeyPath, outputFile, validatorPassphrase, identityPassphrase) {
  if (typeof validatorKeyPath !== "string" || !validatorKeyPath ||
      typeof outputFile !== "string" || !outputFile ||
      typeof validatorPassphrase !== "string" || !validatorPassphrase ||
      typeof identityPassphrase !== "string" || !identityPassphrase) {
    throw new Error("validator keyfile, output file, and both passphrases are required");
  }
  assertPrivateKeyDirectory(outputFile);
  const keyFile = readEncryptedValidatorKeyfile(validatorKeyPath);
  if (!isEncryptedKeyfile(keyFile)) throw new Error("validator-node-identity requires an encrypted validator keyfile");
  const validator = openValidatorKey(keyFile, validatorPassphrase);
  if (!validator.tls?.key || !validator.tls?.cert) throw new Error("validator keyfile has no TLS identity");
  const identity = await createNodeIdentity();
  identity.tls = {
    key: validator.tls.key,
    cert: validator.tls.cert,
    fingerprint: fingerprintOfPem(validator.tls.cert),
  };
  saveNodeIdentity(outputFile, identity, identityPassphrase);
  return {
    nodeId: identity.nodeId,
    publicKey: identity.publicKey,
    tlsFingerprint: identity.tls.fingerprint,
    file: outputFile,
    consensusPrivateKeyPersisted: false,
  };
}

export async function createValidatorIdentityFile(file, commonName, passphrase) {
  if (typeof file !== "string" || file.length === 0) throw new Error("مسار ملف هوية المدقق مطلوب.");
  assertPrivateKeyDirectory(file);
  const key = await generateValidatorKey();
  const tls = createTlsIdentity(commonName);
  const encrypted = encryptKeyfile({ ...key, tls }, passphrase);
  // Exclusive creation prevents accidental replacement of an existing validator identity.
  writeExclusiveFileSync(file, JSON.stringify(encrypted, null, 2));
  return {
    publicKey: key.publicKey,
    tlsFingerprint: tls.fingerprint,
    tlsCertificate: tls.cert,
    file,
    enrollment: "not-enrolled",
    proofOfPossession: "not-generated",
  };
}

// passphrase: when set, every validator file is encrypted with it. When null, files are plaintext (tests only).
// rules and powTarget are optional; both absent gives the Testnet rules.
function assertNetworkOutputsAreNew(dir, count) {
  const paths = [join(dir, "genesis.json"), ...Array.from({ length: count }, (_, i) => join(dir, `validator-${i + 1}.json`))];
  for (const path of paths) {
    try {
      lstatSync(path); // lstat also detects dangling symlinks.
      throw new Error(`Refusing to overwrite existing network file: ${path}`);
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
  }
}

function writeExclusiveFileSync(path, content) {
  const fd = openSync(path, "wx", 0o600);
  try {
    const bytes = Buffer.from(content, "utf8");
    let offset = 0;
    while (offset < bytes.length) {
      const written = writeSync(fd, bytes, offset, bytes.length - offset);
      if (written <= 0) throw new Error("تعذر كتابة ملف هوية العقدة كاملة.");
      offset += written;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    const dirFd = openSync(dirname(path), "r");
    try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
  } catch {
    // Directory fsync is not supported on every platform; ignore.
  }
}

export async function initNetwork(dir, chainId, allocations, { count = DEFAULT_VALIDATORS, maxShareBps = DEFAULT_MAX_SHARE_BPS, passphrase = null, rules, powTarget, blockLimits } = {}) {
  // Limits remain opt-in: never invent consensus parameters, but validate any operator-supplied pair.
  const checkedBlockLimits = blockLimits === undefined ? undefined : validateBlockLimits(blockLimits);
  mkdirSync(dir, { recursive: true });
  // Never replace a Genesis or validator key: doing so can silently change network identity
  // or destroy access to an existing validator. Exclusive writes below also close the race
  // between this preflight and file creation.
  assertNetworkOutputsAreNew(dir, count);
  const createdFiles = [];
  const writeNew = (path, content) => {
    writeExclusiveFileSync(path, content);
    createdFiles.push(path);
  };
  const validators = [];
  for (let i = 1; i <= count; i++) {
    const key = await generateValidatorKey();
    key.tls = createTlsIdentity(`snn-validator-${i}`); // { key, cert, fingerprint }
    validators.push(key);
  }
  const genesis = createGenesisConfig({
    chainId,
    timestamp: Math.floor(Date.now() / 1000),
    allocations,
    validators: validators.map((v) => ({
      publicKey: v.publicKey,
      stake: DEFAULT_STAKE,
      tlsFingerprint: v.tls.fingerprint,
    })),
    maxShareBps,
    rules,
    powTarget,
    blockLimits: checkedBlockLimits,
  });
  try {
    validators.forEach((key, i) => {
      const { fingerprint, ...tls } = key.tls; // the file keeps the key material, not the derived fingerprint
      const file = passphrase === null ? { ...key, tls } : encryptKeyfile({ ...key, tls }, passphrase);
      writeNew(join(dir, `validator-${i + 1}.json`), JSON.stringify(file, null, 2));
    });
    // Publish Genesis last: its presence indicates that all validator files were written.
    writeNew(join(dir, "genesis.json"), JSON.stringify(genesis, null, 2));
  } catch (err) {
    for (const path of createdFiles.reverse()) {
      try { unlinkSync(path); } catch { /* preserve the original write error */ }
    }
    throw err;
  }
  return { genesis, validators };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  (async () => {
  if (process.argv[2] === "validator-node-identity") {
    const validatorKeyPath = process.argv[3];
    const outputFile = process.argv[4];
    const validatorPassphrase = process.env.SNN_VALIDATOR_PASSPHRASE;
    const identityPassphrase = process.env.SNN_IDENTITY_PASSPHRASE;
    if (!validatorKeyPath || !outputFile || !validatorPassphrase || !identityPassphrase) {
      console.error("usage: SNN_VALIDATOR_PASSPHRASE=... SNN_IDENTITY_PASSPHRASE=... node node/tools.js validator-node-identity <validator-keyfile> <output-file>");
      process.exitCode = 2; return;
    }
    try {
      const identity = await createValidatorNodeIdentityFile(
        validatorKeyPath, outputFile, validatorPassphrase, identityPassphrase,
      );
      console.log(JSON.stringify(identity));
    } catch (error) {
      console.error(error.message);
      process.exitCode = 2; return;
    }
    return;
  }
  if (process.argv[2] === "validator-identity") {
    const file = process.argv[3];
    const commonName = process.argv[4];
    const passphrase = process.env.SNN_VALIDATOR_PASSPHRASE;
    if (!file || !commonName || !passphrase) {
      console.error("usage: SNN_VALIDATOR_PASSPHRASE=... node node/tools.js validator-identity <file> <commonName>");
      process.exitCode = 2; return;
    }
    try {
      const identity = await createValidatorIdentityFile(file, commonName, passphrase);
      console.log(JSON.stringify(identity));
    } catch (error) {
      console.error(error.message);
      process.exitCode = 2; return;
    }
    return;
  }
  if (process.argv[2] === "assemble-genesis") {
    const templatePath = process.argv[3];
    const rosterPath = process.argv[4];
    const outputPath = process.argv[5];
    if (!templatePath || !rosterPath || !outputPath) {
      console.error("usage: node node/tools.js assemble-genesis <template.json> <roster.json> <output.json>");
      process.exitCode = 2; return;
    }
    try {
      const template = parseJsonWithoutDuplicateKeys(readFileSync(templatePath, "utf8"));
      const roster = parseJsonWithoutDuplicateKeys(readFileSync(rosterPath, "utf8"));
      const result = assembleGenesisFromPublicRoster(template, roster);
      writeExclusiveFileSync(outputPath, JSON.stringify(result.config, null, 2));
      console.log(JSON.stringify({
        genesisHash: result.genesisHash,
        validatorCount: result.validatorCount,
        enrollmentVerification: result.enrollmentVerification,
        launchAuthorization: result.launchAuthorization,
      }));
      await new Promise((resolve) => setTimeout(resolve, 100));
    } catch (error) {
      console.error(error.message);
      process.exitCode = 2; return;
    }
    return;
  }
  if (["identity", "relay-identity", "signer-identity"].includes(process.argv[2])) {
    const command = process.argv[2];
    const file = process.argv[3];
    const commonName = process.argv[4] ?? `snn-${command}-${Date.now()}`;
    const passphrase = command === "signer-identity"
      ? process.env.SNN_SIGNER_IDENTITY_PASSPHRASE
      : process.env.SNN_IDENTITY_PASSPHRASE;
    if (!file || !passphrase) {
      const variable = command === "signer-identity" ? "SNN_SIGNER_IDENTITY_PASSPHRASE" : "SNN_IDENTITY_PASSPHRASE";
      console.error(`usage: ${variable}=... node node/tools.js ${command} <file> [commonName]`);
      process.exitCode = 2; return;
    }
    const identity = await createNodeIdentity();
    if (command === "relay-identity" || command === "signer-identity") {
      identity.tls = createTlsIdentity(`snn-${command}-${identity.nodeId.slice(0, 8)}`);
    }
    saveNodeIdentity(file, identity, passphrase);
    console.log(JSON.stringify({
      nodeId: identity.nodeId,
      publicKey: identity.publicKey,
      ...(identity.tls ? { tlsFingerprint: identity.tls.fingerprint } : {}),
      ...(command === "signer-identity" && identity.tls ? { tlsCertificate: identity.tls.cert } : {}),
      file,
    }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    return;
  }
  const [command, dir, chainId, ...allocations] = process.argv.slice(2);
  if (command !== "init" || !dir || !chainId || allocations.length === 0) {
    console.error("usage: node node/tools.js init <dir> <chainId> <address> [<address> ...]");
    process.exitCode = 2; return;
  }
  const passphrase = process.env.SNN_VALIDATOR_PASSPHRASE;
  if (!passphrase) {
    console.error("set SNN_VALIDATOR_PASSPHRASE to encrypt the validator key files");
    process.exitCode = 2; return;
  }
  const maxTxsRaw = process.env.SNN_BLOCK_MAX_TXS;
  const maxBytesRaw = process.env.SNN_BLOCK_MAX_BYTES;
  if ((maxTxsRaw === undefined) !== (maxBytesRaw === undefined)) {
    console.error("set both SNN_BLOCK_MAX_TXS and SNN_BLOCK_MAX_BYTES, or neither");
    process.exitCode = 2; return;
  }
  const parseLimit = (name, raw) => {
    if (!/^[1-9][0-9]*$/.test(raw ?? "")) throw new Error(`${name} must be a positive safe integer`);
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive safe integer`);
    return value;
  };
  let blockLimits;
  try {
    if (maxTxsRaw !== undefined) {
      blockLimits = validateBlockLimits({
        maxTxs: parseLimit("SNN_BLOCK_MAX_TXS", maxTxsRaw),
        maxBytes: parseLimit("SNN_BLOCK_MAX_BYTES", maxBytesRaw),
      });
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2; return;
  }
  await initNetwork(dir, chainId, allocations, { passphrase, blockLimits });
  console.log(`network files written to ${dir}`);
  await new Promise((resolve) => setTimeout(resolve, 100));
  })();
}
