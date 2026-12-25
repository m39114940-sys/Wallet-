// Durable compare-and-swap operation checkpoints and replay registry for the
// Witness v2 signer runtime (node/witness-v2-signer-runtime.js).
//
// Layout: one private directory under the signer data directory.
//   <operationId>.json          exact operation checkpoint, replaced by compare-and-swap
//   replay-<sha256(tuple)>.json exclusive durable reservation for one consensus tuple
//
// Every write is fsynced and the directory is fsynced after create/rename.
// This is a local file store: it is not an independent monotonic anchor and
// cannot detect restoration of an older, internally valid directory copy.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const OPERATIONS = ["proposal", "prevote", "precommit"];
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const MAX_FILE_BYTES = 4 * 1024 * 1024;

function coded(code, cause) {
  const error = new Error(code);
  error.code = code;
  if (cause) error.cause = cause;
  return error;
}

const sha256 = (value) => createHash("sha256").update(value, "utf8").digest("hex");

export function witnessV2ReplayKey({ chainId, validatorPublicKey, consensusHeight, consensusRound, operationType }) {
  return [chainId, validatorPublicKey, consensusHeight, consensusRound, operationType].join("|");
}

function validateReplayRecord(record) {
  if (!record || typeof record !== "object" || Array.isArray(record) ||
      Object.keys(record).sort().join("|") !==
        "chainId|consensusHeight|consensusRound|messageDigest|operationId|operationType|requestDigest|reservedAt|validatorPublicKey" ||
      !ID.test(record.chainId ?? "") || !HASH.test(record.validatorPublicKey ?? "") ||
      !Number.isSafeInteger(record.consensusHeight) || record.consensusHeight < 1 ||
      !Number.isSafeInteger(record.consensusRound) || record.consensusRound < 0 ||
      !OPERATIONS.includes(record.operationType) ||
      !HASH.test(record.operationId ?? "") || !HASH.test(record.requestDigest ?? "") ||
      !HASH.test(record.messageDigest ?? "") ||
      !Number.isSafeInteger(record.reservedAt) || record.reservedAt < 0) {
    throw coded("WITNESS_V2_REPLAY_LEDGER_CORRUPT");
  }
  return record;
}

function assertPrivateDirectory(dir) {
  let stat;
  try {
    stat = fs.lstatSync(dir);
  } catch (error) {
    throw coded("WITNESS_V2_CHECKPOINT_DIR_INVALID", error);
  }
  const ownerMatches = typeof process.getuid !== "function" || stat.uid === process.getuid();
  if (!stat.isDirectory() || stat.isSymbolicLink() || !ownerMatches || (process.platform !== "win32" && (stat.mode & 0o077) !== 0)) {
    throw coded("WITNESS_V2_CHECKPOINT_DIR_INVALID");
  }
}

function readBoundedRegularFile(path, corruptCode) {
  let before;
  try {
    before = fs.lstatSync(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw coded(corruptCode, error);
  }
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 ||
      before.size > MAX_FILE_BYTES) {
    throw coded(corruptCode);
  }
  let fd;
  let text;
  try {
    fd = fs.openSync(path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || process.platform !== "win32" && (opened.dev !== before.dev || opened.ino !== before.ino) ||
        opened.size !== before.size || opened.size > MAX_FILE_BYTES) {
      throw coded(corruptCode);
    }
    text = fs.readFileSync(fd, "utf8");
  } catch (error) {
    if (error?.code === corruptCode) throw error;
    throw coded(corruptCode, error);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw coded(corruptCode, error);
  }
}

export class WitnessV2FileCheckpointStore {
  constructor(dir) {
    if (typeof dir !== "string" || dir.length === 0 || dir.length > 4096 || !isAbsolute(dir)) {
      throw coded("WITNESS_V2_CHECKPOINT_DIR_INVALID");
    }
    this.dir = resolve(dir);
    try {
      assertPrivateDirectory(this.dir);
    } catch (error) {
      if (error?.cause?.code !== "ENOENT") throw error;
      try {
        fs.mkdirSync(this.dir, { mode: DIR_MODE });
      } catch (mkdirError) {
        throw coded("WITNESS_V2_CHECKPOINT_DIR_INVALID", mkdirError);
      }
      assertPrivateDirectory(this.dir);
    }
  }

  #syncDir() {
    let fd;
    try {
      fd = fs.openSync(this.dir, fs.constants.O_RDONLY);
      fs.fsyncSync(fd);
    } catch (error) {
      throw coded("WITNESS_V2_CHECKPOINT_WRITE_FAILED", error);
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  #writeAtomic(path, value) {
    const temporary = join(this.dir, `.tmp-${process.pid}-${randomUUID()}`);
    let fd;
    try {
      fd = fs.openSync(
        temporary,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL |
          (fs.constants.O_NOFOLLOW ?? 0),
        FILE_MODE,
      );
      fs.writeSync(fd, JSON.stringify(value), null, "utf8");
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(temporary, path);
      this.#syncDir();
    } catch (error) {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch {}
      }
      try { fs.unlinkSync(temporary); } catch {}
      throw coded("WITNESS_V2_CHECKPOINT_WRITE_FAILED", error);
    }
  }

  async loadOperationCheckpoint(operationId) {
    if (typeof operationId !== "string" || !HASH.test(operationId)) {
      throw coded("WITNESS_V2_CHECKPOINT_CORRUPT");
    }
    const loaded = readBoundedRegularFile(
      join(this.dir, `${operationId}.json`),
      "WITNESS_V2_CHECKPOINT_CORRUPT",
    );
    if (loaded === null) return null;
    if (!loaded || typeof loaded !== "object" || Array.isArray(loaded) ||
        loaded.operation?.operationId !== operationId) {
      throw coded("WITNESS_V2_CHECKPOINT_CORRUPT");
    }
    return loaded;
  }

  async persistOperationCheckpoint(update) {
    if (!update || typeof update !== "object" || Array.isArray(update) ||
        (update.expected !== null && typeof update.expected !== "string") ||
        !update.next || typeof update.next !== "object" || Array.isArray(update.next)) {
      return false;
    }
    const operationId = update.next.operation?.operationId;
    if (typeof operationId !== "string" || !HASH.test(operationId) ||
        typeof update.next.phase !== "string") {
      return false;
    }
    const current = await this.loadOperationCheckpoint(operationId);
    const currentPhase = current === null ? null : current.phase;
    if (currentPhase !== update.expected) return false;
    this.#writeAtomic(join(this.dir, `${operationId}.json`), update.next);
    return true;
  }

  // Reserve the consensus tuple before the INTENT gate or key provider runs.
  // Any repeat (even with the same message) fails closed as a replay.
  reserveReplay(record) {
    const validated = validateReplayRecord(record);
    const key = witnessV2ReplayKey(validated);
    const path = join(this.dir, `replay-${sha256(key)}.json`);
    let fd;
    try {
      fd = fs.openSync(
        path,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL |
          (fs.constants.O_NOFOLLOW ?? 0),
        FILE_MODE,
      );
      fs.writeSync(fd, JSON.stringify(validated), null, "utf8");
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      this.#syncDir();
    } catch (error) {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch {}
      }
      if (error?.code === "EEXIST") throw coded("WITNESS_V2_REPLAY_DETECTED");
      throw coded("WITNESS_V2_REPLAY_STORE_FAILED", error);
    }
    return key;
  }

  // Verify every durable record at startup. Any corrupt, unexpected, or
  // mismatched file keeps the runtime closed.
  verifyIntegrity() {
    let names;
    try {
      names = fs.readdirSync(this.dir).sort();
    } catch (error) {
      throw coded("WITNESS_V2_CHECKPOINT_CORRUPT", error);
    }
    for (const name of names) {
      if (name.startsWith(".tmp-")) continue;
      const path = join(this.dir, name);
      let match;
      if ((match = /^([0-9a-f]{64})\.json$/.exec(name))) {
        const checkpoint = readBoundedRegularFile(path, "WITNESS_V2_CHECKPOINT_CORRUPT");
        if (!checkpoint || typeof checkpoint !== "object" || Array.isArray(checkpoint) ||
            checkpoint.operation?.operationId !== match[1] ||
            typeof checkpoint.phase !== "string") {
          throw coded("WITNESS_V2_CHECKPOINT_CORRUPT");
        }
      } else if ((match = /^replay-([0-9a-f]{64})\.json$/.exec(name))) {
        const record = validateReplayRecord(
          readBoundedRegularFile(path, "WITNESS_V2_REPLAY_LEDGER_CORRUPT"),
        );
        if (sha256(witnessV2ReplayKey(record)) !== match[1]) {
          throw coded("WITNESS_V2_REPLAY_LEDGER_CORRUPT");
        }
      } else {
        throw coded("WITNESS_V2_CHECKPOINT_CORRUPT");
      }
    }
    return true;
  }
}
