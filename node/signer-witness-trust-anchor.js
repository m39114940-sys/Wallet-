import {
  constants, closeSync, fstatSync, lstatSync, openSync,
} from "node:fs";
import { dirname } from "node:path";
import { readBoundedFileDescriptor } from "./bounded-file.js";
import { parseJsonWithoutDuplicateKeys } from "./strict-json.js";

const MAX_TRUST_ANCHOR_BYTES = 8 * 1024 * 1024;
const IDENTIFIER = /^[A-Za-z0-9._:-]{1,128}$/;

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

/**
 * Load the signer trust anchor only from a locally provisioned file.
 * The file and its parent directory must be owned by the signer OS user;
 * neither may be group/world writable. Symlinks and oversized files fail closed.
 */
export function loadSignerWitnessTrustAnchor(path, expectedChainId) {
  if (typeof path !== "string" || path.length === 0 ||
      typeof expectedChainId !== "string" || !IDENTIFIER.test(expectedChainId)) {
    fail("SIGNER_TRUST_ANCHOR_ARGUMENT_INVALID");
  }
  if (typeof process.getuid !== "function") {
    fail("SIGNER_TRUST_ANCHOR_UNSUPPORTED_PLATFORM");
  }

  let fd;
  try {
    const directory = lstatSync(dirname(path));
    if (!directory.isDirectory() || directory.isSymbolicLink() ||
        directory.uid !== process.getuid() || (directory.mode & 0o022) !== 0) {
      fail("SIGNER_TRUST_ANCHOR_DIRECTORY_UNSAFE");
    }
    const before = lstatSync(path);
    if (!before.isFile() || before.isSymbolicLink() ||
        before.uid !== process.getuid() || (before.mode & 0o277) !== 0 ||
        before.size < 1 || before.size > MAX_TRUST_ANCHOR_BYTES) {
      fail("SIGNER_TRUST_ANCHOR_FILE_UNSAFE");
    }
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.uid !== process.getuid() ||
        opened.dev !== before.dev || opened.ino !== before.ino ||
        opened.size < 1 || opened.size > MAX_TRUST_ANCHOR_BYTES ||
        (opened.mode & 0o277) !== 0) {
      fail("SIGNER_TRUST_ANCHOR_FILE_CHANGED");
    }
    const bytes = readBoundedFileDescriptor(fd, MAX_TRUST_ANCHOR_BYTES, "Witness trust anchor", opened.size);
    const value = parseJsonWithoutDuplicateKeys(bytes);
    const keys = ["version", "chainId", "trustedLightBlock", "options"].sort().join("|");
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        Object.keys(value).sort().join("|") !== keys ||
        value.version !== 1 ||
        !value.trustedLightBlock || typeof value.trustedLightBlock !== "object" ||
        Array.isArray(value.trustedLightBlock) ||
        !value.options || typeof value.options !== "object" || Array.isArray(value.options)) {
      fail("SIGNER_TRUST_ANCHOR_SCHEMA_INVALID");
    }
    if (value.chainId !== expectedChainId) fail("SIGNER_TRUST_ANCHOR_IDENTITY_INVALID");
    const header = value.trustedLightBlock.signed_header?.header;
    if (!header || header.chain_id !== expectedChainId ||
        typeof header.height !== "string" || !/^[1-9][0-9]*$/.test(header.height)) {
      fail("SIGNER_TRUST_ANCHOR_IDENTITY_INVALID");
    }
    return Object.freeze({
      version: 1,
      chainId: value.chainId,
      trustedLightBlock: structuredClone(value.trustedLightBlock),
      options: Object.freeze(structuredClone(value.options)),
    });
  } catch (error) {
    if (error?.code?.startsWith("SIGNER_TRUST_ANCHOR_")) throw error;
    fail("SIGNER_TRUST_ANCHOR_LOAD_FAILED");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
