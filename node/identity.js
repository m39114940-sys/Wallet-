// Node identity: an Ed25519 key pair per node. The node ID is a fixed digest of the public key, so a
// node cannot claim an ID it does not hold the key for. The private key is stored sealed with a
// passphrase and is never sent to another node.

import { createHash } from "node:crypto";
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createAccount, toHex } from "../js/signing.js";
import { signText, verifyText } from "../chain/crypto.js";
import { ChainError } from "../chain/core.js";
import { sealSecret, openSecret } from "./keyfile.js";

export const IDENTITY_FORMAT = "snn-node-identity";
const LABEL = "snn-node-identity-v1";
const MAX_IDENTITY_FILE_BYTES = 256 * 1024;

// Identity files contain sealed private-key material. Bound reads and refuse symlinks before parsing.
function readIdentityFile(path) {
  let fd;
  try {
    const before = lstatSync(path);
    if (!before.isFile() || before.isSymbolicLink()) throw new Error("identity path is not a regular file");
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > MAX_IDENTITY_FILE_BYTES || opened.dev !== before.dev || opened.ino !== before.ino) throw new Error("identity file is invalid, replaced, or too large");
    return readFileSync(fd, "utf8");
  } catch {
    throw new ChainError("BAD_IDENTITY", "تعذر قراءة ملف هوية العقدة بأمان؛ يجب أن يكون ملفاً عادياً وألا يتجاوز الحد المسموح.");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export const nodeIdOf = (publicKeyHex) =>
  createHash("sha256").update(`snn-node-id-v1|${publicKeyHex}`).digest("hex");

export async function createNodeIdentity() {
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  return { publicKey, privateKeyDer: toHex(account.privateKeyDer), nodeId: nodeIdOf(publicKey) };
}

// Writes the identity file. The private key is sealed; the public parts are readable.
export function saveNodeIdentity(path, identity, passphrase) {
  const file = {
    format: IDENTITY_FORMAT,
    version: 1,
    nodeId: identity.nodeId,
    publicKey: identity.publicKey,
    sealed: sealSecret(identity.privateKeyDer, `${LABEL}|${identity.publicKey}`, passphrase),
  };
  // Refuse to replace an existing identity or follow a pre-created symlink: doing so can
  // silently rotate the node ID and permanently orphan its authenticated peer relationships.
  writeFileSync(path, JSON.stringify(file, null, 2), { flag: "wx", mode: 0o600 });
}

export function loadNodeIdentity(path, passphrase) {
  let file;
  try {
    file = JSON.parse(readIdentityFile(path));
  } catch (err) {
    if (err instanceof ChainError) throw err;
    throw new ChainError("BAD_IDENTITY", "ملف هوية العقدة ليس JSON صالحاً.");
  }
  if (file === null || typeof file !== "object" || Array.isArray(file) ||
      file.format !== IDENTITY_FORMAT || file.version !== 1 ||
      typeof file.publicKey !== "string" || !/^[0-9a-f]{64}$/.test(file.publicKey) ||
      typeof file.nodeId !== "string" || !/^[0-9a-f]{64}$/.test(file.nodeId)) {
    throw new ChainError("BAD_IDENTITY", "ملف الهوية لا يطابق الصيغة المطلوبة.");
  }
  const privateKeyDer = openSecret(file.sealed, `${LABEL}|${file.publicKey}`, passphrase);
  if (nodeIdOf(file.publicKey) !== file.nodeId) throw new ChainError("BAD_IDENTITY", "معرف العقدة لا يطابق المفتاح العام.");
  return { publicKey: file.publicKey, privateKeyDer, nodeId: file.nodeId };
}

// The message a node signs to prove it holds its key. It binds the chain, the verifier, the nonce
// and the claimed ID, so a signature cannot be replayed to another chain, another verifier, or another nonce.
export const helloMessage = ({ chainId, verifierId, nonce, nodeId }) =>
  `snn-hello-v1|${chainId}|${verifierId}|${nonce}|${nodeId}`;

export async function signHello(identity, { chainId, verifierId, nonce }) {
  return signText(identity.privateKeyDer, helloMessage({ chainId, verifierId, nonce, nodeId: identity.nodeId }));
}

