// Opt-in startup rollback guard. It verifies an operator-supplied anchor checkpoint
// and compares its monotonic security counter with the node's persisted high-water
// floor from AnchorQuorumStore. The guard is disabled unless explicitly enabled.
// It does not change block headers, consensus rules, or signing paths.
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
} from "node:fs";
import { join } from "node:path";
import { AnchorQuorumStore, verifyAnchorCheckpoint } from "./anchor-quorum-store.js";
import { readBoundedFileDescriptor } from "./bounded-file.js";
import { parseJsonWithoutDuplicateKeys } from "./strict-json.js";

const HASH = /^[0-9a-f]{64}$/;
const MAX_CHECKPOINT_BYTES = 1024 * 1024;
const MAX_POLICY_BYTES = 1024 * 1024;
const ZERO_HASH = "0".repeat(64);

export class StartupRollbackGuardError extends Error {
  constructor(code, message = code, cause = undefined) {
    super(message);
    this.name = "StartupRollbackGuardError";
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

function fail(code, message = code, cause = undefined) {
  throw new StartupRollbackGuardError(code, message, cause);
}

function readSecureText(path, label, { missingCode, readCode, maxBytes }) {
  if (typeof path !== "string" || path.length === 0 || path.length > 4096) {
    fail(readCode, `${label} path is invalid`);
  }
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if (error?.code === "ENOENT") fail(missingCode, `${label} does not exist: ${path}`, error);
    fail(readCode, `${label} cannot be read: ${error?.message ?? String(error)}`, error);
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    fail(readCode, `${label} must be a regular file, not a symlink: ${path}`);
  }
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile() || process.platform !== "win32" && (opened.dev !== stat.dev || opened.ino !== stat.ino) ||
        opened.size > maxBytes) {
      fail(readCode, `${label} changed, is not regular, or exceeds the size limit: ${path}`);
    }
    return readBoundedFileDescriptor(fd, maxBytes, label, opened.size);
  } catch (error) {
    if (error instanceof StartupRollbackGuardError) throw error;
    fail(readCode, `${label} cannot be read: ${error?.message ?? String(error)}`, error);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function parseJsonText(text, label, code) {
  try {
    return parseJsonWithoutDuplicateKeys(text);
  } catch (error) {
    fail(code, `${label} is not valid JSON: ${error?.message ?? String(error)}`, error);
  }
}

// Read a payload field without invoking accessors. The value is used only for
// error classification after signature checks have already succeeded, or before
// the verifier rejects the malformed envelope.
function ownPayloadField(envelope, field) {
  try {
    if (envelope === null || typeof envelope !== "object" || Array.isArray(envelope)) return undefined;
    const payloadDescriptor = Object.getOwnPropertyDescriptor(envelope, "payload");
    if (!payloadDescriptor || !Object.hasOwn(payloadDescriptor, "value")) return undefined;
    const payload = payloadDescriptor.value;
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return undefined;
    const fieldDescriptor = Object.getOwnPropertyDescriptor(payload, field);
    if (!fieldDescriptor || !Object.hasOwn(fieldDescriptor, "value")) return undefined;
    return fieldDescriptor.value;
  } catch {
    return undefined;
  }
}

function candidateStateRoot(envelope) {
  const value = ownPayloadField(envelope, "stateRoot");
  return typeof value === "string" && HASH.test(value) ? value : ZERO_HASH;
}

function candidateCounter(envelope) {
  const value = ownPayloadField(envelope, "counter");
  return Number.isSafeInteger(value) && value >= 1 ? value : null;
}

function validateGuardShape(guard) {
  if (guard === null || guard === undefined) return false;
  if (typeof guard !== "object" || Array.isArray(guard)) {
    fail("STARTUP_ROLLBACK_GUARD_CONFIG_INVALID", "rollback guard configuration must be an object");
  }
  if (guard.enabled === undefined || guard.enabled === false) return false;
  if (guard.enabled !== true) {
    fail("STARTUP_ROLLBACK_GUARD_CONFIG_INVALID", "rollback guard enabled must be true or false");
  }
  return true;
}

function pickPolicy(guard) {
  if (guard.policy !== undefined && guard.policyPath !== undefined) {
    fail("STARTUP_ROLLBACK_GUARD_CONFIG_INVALID", "rollback guard must supply either policy or policyPath, not both");
  }
  if (guard.policy !== undefined) return guard.policy;
  if (guard.policyPath === undefined) {
    fail("STARTUP_ROLLBACK_GUARD_CONFIG_INVALID", "rollback guard requires policy or policyPath");
  }
  const text = readSecureText(guard.policyPath, "rollback guard policy file", {
    missingCode: "STARTUP_ROLLBACK_GUARD_CONFIG_INVALID",
    readCode: "STARTUP_ROLLBACK_GUARD_CONFIG_INVALID",
    maxBytes: MAX_POLICY_BYTES,
  });
  return parseJsonText(text, "rollback guard policy file", "STARTUP_ROLLBACK_GUARD_CONFIG_INVALID");
}

function pickRevocations(guard) {
  if (guard.revocations !== undefined && guard.revocationsPath !== undefined) {
    fail("STARTUP_ROLLBACK_GUARD_CONFIG_INVALID", "rollback guard must supply either revocations or revocationsPath, not both");
  }
  if (guard.revocations !== undefined) return guard.revocations;
  if (guard.revocationsPath === undefined) return undefined;
  const text = readSecureText(guard.revocationsPath, "rollback guard revocations file", {
    missingCode: "STARTUP_ROLLBACK_GUARD_CONFIG_INVALID",
    readCode: "STARTUP_ROLLBACK_GUARD_CONFIG_INVALID",
    maxBytes: MAX_POLICY_BYTES,
  });
  const parsed = parseJsonText(text, "rollback guard revocations file", "STARTUP_ROLLBACK_GUARD_CONFIG_INVALID");
  if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) &&
      Array.isArray(parsed.revocations)) {
    return parsed.revocations;
  }
  return parsed;
}

// Verify an operator-supplied checkpoint file. This helper performs file reading
// and cryptographic verification only; it does not compare or persist the floor.
export function loadVerifiedCheckpointFile({ checkpointPath, policy, chainId, genesisHash, stateRoot = null, revocations = undefined }) {
  if (typeof checkpointPath !== "string" || checkpointPath.length === 0) {
    fail("STARTUP_ROLLBACK_GUARD_CONFIG_INVALID", "checkpointPath is required");
  }
  if (stateRoot !== null && (typeof stateRoot !== "string" || !HASH.test(stateRoot))) {
    fail("STARTUP_ROLLBACK_GUARD_CONFIG_INVALID", "rollback guard stateRoot must be a lowercase 64-hex hash");
  }
  const text = readSecureText(checkpointPath, "rollback checkpoint file", {
    missingCode: "STARTUP_ROLLBACK_GUARD_CHECKPOINT_MISSING",
    readCode: "STARTUP_ROLLBACK_GUARD_CHECKPOINT_CORRUPT",
    maxBytes: MAX_CHECKPOINT_BYTES,
  });
  const envelope = parseJsonText(text, "rollback checkpoint file", "STARTUP_ROLLBACK_GUARD_CHECKPOINT_CORRUPT");
  const effectiveStateRoot = stateRoot ?? candidateStateRoot(envelope);
  const options = {
    policy,
    chainId,
    genesisHash,
    stateRoot: effectiveStateRoot,
    highest: null,
  };
  if (revocations !== undefined) options.revocations = revocations;
  const verified = verifyAnchorCheckpoint(envelope, options);
  return { envelope, verified, stateRoot: effectiveStateRoot };
}

// Run the startup check. It returns { enabled: false } when the guard is off.
// Any error is fail-closed and must abort node startup.
export function runStartupRollbackGuard({
  dataDir,
  chainId,
  genesisHash,
  guard,
  log = null,
} = {}) {
  if (!validateGuardShape(guard)) {
    return Object.freeze({ enabled: false });
  }
  if (typeof dataDir !== "string" || dataDir.length === 0) {
    fail("STARTUP_ROLLBACK_GUARD_CONFIG_INVALID", "dataDir is required when the rollback guard is enabled");
  }
  if (typeof chainId !== "string" || chainId.length === 0 || chainId.length > 128) {
    fail("STARTUP_ROLLBACK_GUARD_CONFIG_INVALID", "chainId is invalid for the rollback guard");
  }
  if (typeof genesisHash !== "string" || !HASH.test(genesisHash)) {
    fail("STARTUP_ROLLBACK_GUARD_CONFIG_INVALID", "genesisHash must be a lowercase 64-hex hash");
  }
  if (guard.checkpointPath !== undefined && guard.checkpointFile !== undefined) {
    fail("STARTUP_ROLLBACK_GUARD_CONFIG_INVALID", "rollback guard must supply either checkpointPath or checkpointFile, not both");
  }
  const checkpointPath = guard.checkpointPath ?? guard.checkpointFile;
  if (typeof checkpointPath !== "string" || checkpointPath.length === 0) {
    fail("STARTUP_ROLLBACK_GUARD_CONFIG_INVALID", "rollback guard requires checkpointPath");
  }
  if (guard.stateRoot !== undefined && guard.stateRoot !== null &&
      (typeof guard.stateRoot !== "string" || !HASH.test(guard.stateRoot))) {
    fail("STARTUP_ROLLBACK_GUARD_CONFIG_INVALID", "rollback guard stateRoot must be a lowercase 64-hex hash");
  }
  const configuredStateRoot = guard.stateRoot ?? null;
  if (guard.storedCounter !== undefined && guard.storedCounter !== null &&
      (!Number.isSafeInteger(guard.storedCounter) || guard.storedCounter < 0)) {
    fail("STARTUP_ROLLBACK_GUARD_CONFIG_INVALID", "rollback guard storedCounter must be a non-negative safe integer");
  }
  const explicitStoredCounter = guard.storedCounter ?? null;
  const ledgerPath = guard.ledgerPath ?? join(dataDir, "anchor-checkpoints.jsonl");
  if (typeof ledgerPath !== "string" || ledgerPath.length === 0) {
    fail("STARTUP_ROLLBACK_GUARD_CONFIG_INVALID", "rollback guard ledgerPath is invalid");
  }

  const policy = pickPolicy(guard);
  const revocations = pickRevocations(guard);

  const text = readSecureText(checkpointPath, "rollback checkpoint file", {
    missingCode: "STARTUP_ROLLBACK_GUARD_CHECKPOINT_MISSING",
    readCode: "STARTUP_ROLLBACK_GUARD_CHECKPOINT_CORRUPT",
    maxBytes: MAX_CHECKPOINT_BYTES,
  });
  const envelope = parseJsonText(text, "rollback checkpoint file", "STARTUP_ROLLBACK_GUARD_CHECKPOINT_CORRUPT");
  const effectiveStateRoot = configuredStateRoot ?? candidateStateRoot(envelope);
  const verifyOptions = {
    policy,
    chainId,
    genesisHash,
    stateRoot: effectiveStateRoot,
  };
  if (revocations !== undefined) verifyOptions.revocations = revocations;

  let store;
  try {
    store = new AnchorQuorumStore(ledgerPath, {
      policy,
      chainId,
      genesisHash,
      ...(revocations !== undefined ? { revocations } : {}),
    });
  } catch (error) {
    if (error?.code?.startsWith("ANCHOR_")) throw error;
    fail("STARTUP_ROLLBACK_GUARD_FLOOR_INVALID", `cannot open the persisted checkpoint floor: ${error?.message ?? String(error)}`, error);
  }

  try {
    const floor = store.readHighest();

    const assertNodeCounter = (checkpointCounter) => {
      if (explicitStoredCounter !== null && explicitStoredCounter < checkpointCounter) {
        fail(
          "STARTUP_ROLLBACK_DETECTED",
          `stored security counter ${explicitStoredCounter} is below verified checkpoint counter ${checkpointCounter}`,
        );
      }
    };

    const verifiedEnvelope = (highest) => {
      const options = { ...verifyOptions, highest };
      return verifyAnchorCheckpoint(envelope, options);
    };

    if (floor === null) {
      const verified = verifiedEnvelope(null);
      assertNodeCounter(verified.payload.counter);
      store.accept(envelope, { stateRoot: effectiveStateRoot });
      const result = Object.freeze({
        enabled: true,
        status: "accepted",
        advanced: true,
        checkpointCounter: verified.payload.counter,
        floorCounter: verified.payload.counter,
        checkpointHash: verified.hash,
        signers: verified.signers,
        revokedSigners: verified.revokedSigners,
      });
      if (typeof log === "function") {
        log(`rollback guard: recorded initial checkpoint floor ${verified.payload.counter}`);
      }
      return result;
    }

    // The floor exists. First ask the existing verifier to validate the checkpoint
    // against the floor. This checks signatures, quorum, chain binding, revocation,
    // and hash-chain continuity before we decide the counter relationship.
    try {
      const verified = verifiedEnvelope(floor);
      assertNodeCounter(verified.payload.counter);
      // A higher checkpoint that links to the floor is a legitimate advance.
      store.accept(envelope, { stateRoot: effectiveStateRoot });
      const result = Object.freeze({
        enabled: true,
        status: "accepted",
        advanced: true,
        checkpointCounter: verified.payload.counter,
        floorCounter: verified.payload.counter,
        checkpointHash: verified.hash,
        signers: verified.signers,
        revokedSigners: verified.revokedSigners,
      });
      if (typeof log === "function") {
        log(`rollback guard: advanced checkpoint floor ${floor.payload.counter} -> ${verified.payload.counter}`);
      }
      return result;
    } catch (error) {
      if (error?.code === "ANCHOR_CHECKPOINT_DUPLICATE") {
        assertNodeCounter(floor.payload.counter);
        const result = Object.freeze({
          enabled: true,
          status: "accepted",
          advanced: false,
          checkpointCounter: floor.payload.counter,
          floorCounter: floor.payload.counter,
          checkpointHash: floor.hash,
          signers: [],
          revokedSigners: [],
        });
        if (typeof log === "function") {
          log(`rollback guard: checkpoint counter ${floor.payload.counter} equals the recorded floor`);
        }
        return result;
      }
      if (error?.code === "ANCHOR_CHECKPOINT_STALE") {
        // A valid older checkpoint is accepted only because the recorded floor is
        // higher. The floor is never lowered.
        const checkpointCounter = candidateCounter(envelope) ?? floor.payload.counter;
        assertNodeCounter(checkpointCounter);
        const result = Object.freeze({
          enabled: true,
          status: "accepted",
          advanced: false,
          staleCheckpoint: true,
          checkpointCounter,
          floorCounter: floor.payload.counter,
          checkpointHash: floor.hash,
          signers: [],
          revokedSigners: [],
        });
        if (typeof log === "function") {
          log(`rollback guard: kept floor ${floor.payload.counter}; supplied checkpoint ${checkpointCounter} is older`);
        }
        return result;
      }
      if (error?.code === "ANCHOR_CHECKPOINT_PREVIOUS_MISMATCH") {
        const checkpointCounter = candidateCounter(envelope);
        if (checkpointCounter !== null && checkpointCounter > floor.payload.counter) {
          fail(
            "STARTUP_ROLLBACK_DETECTED",
            `stored security counter ${floor.payload.counter} is below checkpoint counter ${checkpointCounter}, and the checkpoint does not continue the stored floor`,
            error,
          );
        }
      }
      throw error;
    }
  } finally {
    try { store.close(); } catch { /* Preserve the startup verification result or error. */ }
  }
}

export default runStartupRollbackGuard;
