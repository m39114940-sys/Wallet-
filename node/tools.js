// Creates the files a network needs: a genesis config and one key file per validator.
// Usage: SNN_VALIDATOR_PASSPHRASE=... node node/tools.js validator-identity <file> <commonName>
//        node node/tools.js assemble-genesis <template.json> <roster.json> <output.json>
//        SNN_VALIDATOR_PASSPHRASE=... [SNN_BLOCK_MAX_TXS=... SNN_BLOCK_MAX_BYTES=...] node node/tools.js init <dir> <chainId> <address> [<address> ...]
// Default: 4 validators with equal stake and a 40% weight cap, so a 4-node test network can run.
// Production networks need at least 10 validators for a 10% cap (see docs/consensus-design.md).

import { mkdirSync, writeFileSync, readFileSync, lstatSync, realpathSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createAccount, toHex } from "../js/signing.js";
import { createGenesisConfig } from "../chain/core.js";
import { validateBlockLimits } from "../chain/blocklimits.js";
import { createTlsIdentity } from "./tls.js";
import { encryptKeyfile } from "./keyfile.js";
import { createNodeIdentity, saveNodeIdentity } from "./identity.js";
import { assembleGenesisFromPublicRoster } from "./genesis-roster.js";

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
  const stat = lstatSync(dir);
  // Reject symlinked ancestors too, not only a symlink at the final directory component.
  if (realpathSync(dir) !== dir) {
    const error = new Error("VALIDATOR_KEY_DIR_UNSAFE: parent path must not traverse symlinks");
    error.code = "VALIDATOR_KEY_DIR_UNSAFE";
    throw error;
  }
  const ownerMatches = typeof process.getuid !== "function" || stat.uid === process.getuid();
  if (!stat.isDirectory() || stat.isSymbolicLink() || !ownerMatches ||
      (process.platform !== "win32" && (stat.mode & 0o077) !== 0)) {
    const error = new Error("VALIDATOR_KEY_DIR_UNSAFE: parent directory must be owned by this user, non-symlink, and private (0700 or stricter)");
    error.code = "VALIDATOR_KEY_DIR_UNSAFE";
    throw error;
  }
}

export async function createValidatorIdentityFile(file, commonName, passphrase) {
  if (typeof file !== "string" || file.length === 0) throw new Error("مسار ملف هوية المدقق مطلوب.");
  assertPrivateKeyDirectory(file);
  const key = await generateValidatorKey();
  const tls = createTlsIdentity(commonName);
  const encrypted = encryptKeyfile({ ...key, tls }, passphrase);
  // Exclusive creation prevents accidental replacement of an existing validator identity.
  writeFileSync(file, JSON.stringify(encrypted, null, 2), { flag: "wx", mode: 0o600 });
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
    writeFileSync(path, content, { flag: "wx", mode: 0o600 });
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
  if (process.argv[2] === "validator-identity") {
    const file = process.argv[3];
    const commonName = process.argv[4];
    const passphrase = process.env.SNN_VALIDATOR_PASSPHRASE;
    if (!file || !commonName || !passphrase) {
      console.error("usage: SNN_VALIDATOR_PASSPHRASE=... node node/tools.js validator-identity <file> <commonName>");
      process.exit(2);
    }
    try {
      const identity = await createValidatorIdentityFile(file, commonName, passphrase);
      console.log(JSON.stringify(identity));
    } catch (error) {
      console.error(error.message);
      process.exit(2);
    }
    process.exit(0);
  }
  if (process.argv[2] === "assemble-genesis") {
    const templatePath = process.argv[3];
    const rosterPath = process.argv[4];
    const outputPath = process.argv[5];
    if (!templatePath || !rosterPath || !outputPath) {
      console.error("usage: node node/tools.js assemble-genesis <template.json> <roster.json> <output.json>");
      process.exit(2);
    }
    try {
      const template = JSON.parse(readFileSync(templatePath, "utf8"));
      const roster = JSON.parse(readFileSync(rosterPath, "utf8"));
      const result = assembleGenesisFromPublicRoster(template, roster);
      writeFileSync(outputPath, JSON.stringify(result.config, null, 2), { flag: "wx", mode: 0o600 });
      console.log(JSON.stringify({
        genesisHash: result.genesisHash,
        validatorCount: result.validatorCount,
        enrollmentVerification: result.enrollmentVerification,
        launchAuthorization: result.launchAuthorization,
      }));
    } catch (error) {
      console.error(error.message);
      process.exit(2);
    }
    process.exit(0);
  }
  if (process.argv[2] === "identity" || process.argv[2] === "relay-identity") {
    const command = process.argv[2];
    const file = process.argv[3];
    const passphrase = process.env.SNN_IDENTITY_PASSPHRASE;
    if (!file || !passphrase) {
      console.error(`usage: SNN_IDENTITY_PASSPHRASE=... node node/tools.js ${command} <file>`);
      process.exit(2);
    }
    const identity = await createNodeIdentity();
    if (command === "relay-identity") {
      identity.tls = createTlsIdentity(`snn-relay-${identity.nodeId.slice(0, 8)}`);
    }
    saveNodeIdentity(file, identity, passphrase);
    console.log(JSON.stringify({
      nodeId: identity.nodeId,
      publicKey: identity.publicKey,
      ...(identity.tls ? { tlsFingerprint: identity.tls.fingerprint } : {}),
      file,
    }));
    process.exit(0);
  }
  const [command, dir, chainId, ...allocations] = process.argv.slice(2);
  if (command !== "init" || !dir || !chainId || allocations.length === 0) {
    console.error("usage: node node/tools.js init <dir> <chainId> <address> [<address> ...]");
    process.exit(2);
  }
  const passphrase = process.env.SNN_VALIDATOR_PASSPHRASE;
  if (!passphrase) {
    console.error("set SNN_VALIDATOR_PASSPHRASE to encrypt the validator key files");
    process.exit(2);
  }
  const maxTxsRaw = process.env.SNN_BLOCK_MAX_TXS;
  const maxBytesRaw = process.env.SNN_BLOCK_MAX_BYTES;
  if ((maxTxsRaw === undefined) !== (maxBytesRaw === undefined)) {
    console.error("set both SNN_BLOCK_MAX_TXS and SNN_BLOCK_MAX_BYTES, or neither");
    process.exit(2);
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
    process.exit(2);
  }
  await initNetwork(dir, chainId, allocations, { passphrase, blockLimits });
  console.log(`network files written to ${dir}`);
}
