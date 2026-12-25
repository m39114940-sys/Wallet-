import {
  constants, closeSync, fstatSync, lstatSync, openSync,
} from "node:fs";
import { dirname, parse, resolve } from "node:path";
import { readBoundedFileDescriptor } from "./bounded-file.js";
import { parseJsonWithoutDuplicateKeys } from "./strict-json.js";

const MAX_TRUST_ANCHOR_BYTES = 8 * 1024 * 1024;
const IDENTIFIER = /^[A-Za-z0-9._:-]{1,128}$/;

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function rejectSymlinkedAncestors(path) {
  const absolute = resolve(path);
  const root = parse(absolute).root;
  let current = absolute;
  const ancestors = [];
  while (true) {
    const parent = dirname(current);
    if (parent === current) break;
    ancestors.push(parent);
    current = parent;
  }
  for (const directory of ancestors) {
    if (directory === root) continue;
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      fail("SIGNER_TRUST_ANCHOR_DIRECTORY_UNSAFE");
    }
  }
}

function validatePinnedLightBlock(block, chainId) {
  const header = block?.signed_header?.header;
  const commit = block?.signed_header?.commit;
  if (!header || typeof header !== "object" || Array.isArray(header) ||
      header.chain_id !== chainId ||
      typeof header.height !== "string" || !/^[1-9][0-9]*$/.test(header.height) ||
      !commit || typeof commit !== "object" || Array.isArray(commit) ||
      String(commit.height) !== header.height || !Array.isArray(commit.signatures) ||
      !block.validator_set || !Array.isArray(block.validator_set.validators) ||
      block.validator_set.validators.length === 0 ||
      !block.next_validator_set || !Array.isArray(block.next_validator_set.validators) ||
      block.next_validator_set.validators.length === 0 ||
      typeof block.provider !== "string" || block.provider.length === 0) {
    fail("SIGNER_TRUST_ANCHOR_LIGHT_BLOCK_INVALID");
  }
}

function validateTrustOptions(options) {
  const allowed = ["clock_drift", "trust_threshold", "trusting_period"].sort().join("|");
  if (!options || typeof options !== "object" || Array.isArray(options) ||
      Object.keys(options).sort().join("|") !== allowed) {
    fail("SIGNER_TRUST_ANCHOR_OPTIONS_INVALID");
  }
  const threshold = options.trust_threshold;
  if (!Array.isArray(threshold) || threshold.length !== 2 ||
      !Number.isSafeInteger(threshold[0]) || !Number.isSafeInteger(threshold[1]) ||
      threshold[0] < 1 || threshold[1] < 2 || threshold[0] >= threshold[1] ||
      !Number.isSafeInteger(options.trusting_period) || options.trusting_period <= 0 ||
      !Number.isSafeInteger(options.clock_drift) || options.clock_drift < 0) {
    fail("SIGNER_TRUST_ANCHOR_OPTIONS_INVALID");
  }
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
  const windows = process.platform === "win32";
  const enforcePosix = !windows && typeof process.getuid === "function";
  if (!windows && typeof process.getuid !== "function") {
    fail("SIGNER_TRUST_ANCHOR_UNSUPPORTED_PLATFORM");
  }

  let fd;
  try {
    // Reject symlink traversal in every ancestor, not only the immediate parent.
    rejectSymlinkedAncestors(path);
    const directory = lstatSync(dirname(path));
    if (!directory.isDirectory() || directory.isSymbolicLink() ||
        (enforcePosix && (directory.uid !== process.getuid() || (directory.mode & 0o022) !== 0))) {
      fail("SIGNER_TRUST_ANCHOR_DIRECTORY_UNSAFE");
    }
    const before = lstatSync(path);
    if (!before.isFile() || before.isSymbolicLink() ||
        (enforcePosix && (before.uid !== process.getuid() || (before.mode & 0o277) !== 0)) ||
        before.size < 1 || before.size > MAX_TRUST_ANCHOR_BYTES) {
      fail("SIGNER_TRUST_ANCHOR_FILE_UNSAFE");
    }
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile() ||
        (enforcePosix && (opened.uid !== process.getuid() || (opened.mode & 0o277) !== 0)) ||
        process.platform !== "win32" && (opened.dev !== before.dev || opened.ino !== before.ino) ||
        opened.size < 1 || opened.size > MAX_TRUST_ANCHOR_BYTES) {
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
    validatePinnedLightBlock(value.trustedLightBlock, expectedChainId);
    validateTrustOptions(value.options);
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
