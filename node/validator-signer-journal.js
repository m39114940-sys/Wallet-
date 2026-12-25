// Durable anti-equivocation journal for a single-process validator signer.
// This is a local reference implementation, not a remote/HSM signer transport.
import {
  constants,
  closeSync,
  existsSync,
  fsyncSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { proposalMessage, voteMessage, NIL } from "../chain/core.js";
import { readBoundedFileDescriptor } from "./bounded-file.js";
import { signText, verifyText, canonicalJson } from "../chain/crypto.js";
import { signMessageWithKeyProvider } from "./key-provider.js";

const MAX_SIGNER_JOURNAL_BYTES = 16 * 1024 * 1024;
const HASH = /^[0-9a-f]{64}$/;
const OPERATIONS = new Set(["proposal", "prevote", "precommit"]);
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

function assertPrivateDataDir(dataDir) {
  const resolved = resolve(dataDir);
  // A private leaf directory is not enough if an ancestor is a symlink or can be
  // replaced by another account. Resolve the complete path before trusting it.
  if (process.platform !== "win32" && realpathSync(resolved) !== resolved) {
    const error = new Error("SIGNER_DATA_DIR_UNSAFE: dataDir path must not traverse symlinks");
    error.code = "SIGNER_DATA_DIR_UNSAFE";
    throw error;
  }
  const stat = lstatSync(resolved);
  const ownerMatches = typeof process.getuid !== "function" || stat.uid === process.getuid();
  if (!stat.isDirectory() || stat.isSymbolicLink() || !ownerMatches || (process.platform !== "win32" && (stat.mode & 0o077) !== 0)) {
    const error = new Error("SIGNER_DATA_DIR_UNSAFE: dataDir must be an owned, non-symlink directory with mode 0700 or stricter");
    error.code = "SIGNER_DATA_DIR_UNSAFE";
    throw error;
  }

  // Permit sticky shared ancestors such as /tmp, but reject writable non-sticky
  // ancestors that could let another user replace the private directory. This
  // check narrows path attacks; it is not an openat-style race-free transaction.
  if (process.platform !== "win32") {
    let current = resolved;
    for (;;) {
      const ancestor = lstatSync(current);
      if (!ancestor.isDirectory() || ancestor.isSymbolicLink()) {
        const error = new Error("SIGNER_DATA_DIR_UNSAFE: every ancestor must be a real directory");
        error.code = "SIGNER_DATA_DIR_UNSAFE";
        throw error;
      }
      const writableByOthers = (ancestor.mode & 0o022) !== 0;
      const sticky = (ancestor.mode & 0o1000) !== 0;
      if (writableByOthers && !sticky) {
        const error = new Error("SIGNER_DATA_DIR_UNSAFE: writable ancestors must have the sticky bit set");
        error.code = "SIGNER_DATA_DIR_UNSAFE";
        throw error;
      }
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
}
const tupleKey = (e) => [e.chainId, e.validator, e.height, e.round, e.operation].join("|");

function validateEnvelope(e, chainId, publicKey) {
  const expectedKeys = e?.operation === "proposal"
    ? ["chainId", "height", "operation", "polkaRound", "round", "targetHash", "validator", "version"]
    : ["chainId", "height", "operation", "round", "targetHash", "validator", "version"];
  if (!e || typeof e !== "object" || Array.isArray(e) ||
      Object.keys(e).sort().join("|") !== expectedKeys.join("|") ||
      e.version !== 1 || typeof e.chainId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(e.chainId) ||
      e.chainId !== chainId || e.validator !== publicKey ||
      !Number.isSafeInteger(e.height) || e.height < 1 ||
      !Number.isSafeInteger(e.round) || e.round < 0 ||
      !OPERATIONS.has(e.operation)) {
    throw new Error("SIGNER_ENVELOPE_INVALID");
  }
  if (e.operation === "proposal") {
    if (!Number.isSafeInteger(e.polkaRound) || e.polkaRound < -1 || e.polkaRound >= e.round ||
        typeof e.targetHash !== "string" || !HASH.test(e.targetHash)) {
      throw new Error("SIGNER_ENVELOPE_INVALID");
    }
    return proposalMessage(e.chainId, e.height, e.round, e.polkaRound, e.targetHash);
  }
  if (e.polkaRound !== undefined || !(e.targetHash === NIL || (typeof e.targetHash === "string" && HASH.test(e.targetHash)))) {
    throw new Error("SIGNER_ENVELOPE_INVALID");
  }
  return voteMessage(e.chainId, e.operation, e.height, e.round, e.targetHash);
}


function envelopeFromMessage(message, chainId, publicKey) {
  if (typeof message !== "string") throw new Error("SIGNER_MESSAGE_INVALID");
  const parts = message.split("|");
  const parseInteger = (value) => {
    if (typeof value !== "string" || !/^(0|[1-9]\d*)$/.test(value)) throw new Error("SIGNER_MESSAGE_INVALID");
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed)) throw new Error("SIGNER_MESSAGE_INVALID");
    return parsed;
  };
  let envelope;
  if (parts.length === 6 && parts[0] === "SNN-PROPOSAL-v1") {
    envelope = {
      version: 1, chainId: parts[1], validator: publicKey,
      height: parseInteger(parts[2]), round: parseInteger(parts[3]),
      operation: "proposal", polkaRound: parts[4] === "-1" ? -1 : parseInteger(parts[4]),
      targetHash: parts[5],
    };
  } else if (parts.length === 6 && parts[0] === "SNN-VOTE-v1") {
    envelope = {
      version: 1, chainId: parts[1], validator: publicKey,
      operation: parts[2], height: parseInteger(parts[3]),
      round: parseInteger(parts[4]), targetHash: parts[5],
    };
  } else {
    throw new Error("SIGNER_MESSAGE_INVALID");
  }
  if (envelope.chainId !== chainId) throw new Error("SIGNER_MESSAGE_INVALID");
  return envelope;
}

function sortedRecords(state) {
  return Object.values(state.records).sort((a, b) => {
    const left = tupleKey(a.envelope);
    const right = tupleKey(b.envelope);
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

// Canonical journal digest shared by history snapshots, startup reconciliation
// and the anti-rollback witness. It covers every record, including status and
// signature, so the intent -> signed transition changes the digest.
export function computeSignerJournalDigest(state) {
  return sha256(canonicalJson({
    version: state.version,
    chainId: state.chainId,
    publicKey: state.publicKey,
    records: sortedRecords(state),
  }));
}

function witnessFault(code, cause) {
  const error = new Error(code);
  error.code = code;
  if (cause !== undefined) error.cause = cause;
  return error;
}

export class ValidatorSignerJournal {
  constructor({ dataDir, chainId, publicKey, privateKeyDer, keyProvider = null, signMessage = null, lockIo = null, onMissingJournal = "create", witness = null }) {
    const hasSoftwareKey = typeof privateKeyDer === "string" && privateKeyDer.length > 0;
    const hasKeyProvider = keyProvider !== null && keyProvider !== undefined;
    if (hasKeyProvider) {
      if (typeof keyProvider !== "object" || Array.isArray(keyProvider) ||
          typeof keyProvider.publicKey !== "string" || !HASH.test(keyProvider.publicKey) ||
          typeof keyProvider.sign !== "function") {
        throw new TypeError("validator signer journal configuration is invalid");
      }
      if (keyProvider.publicKey.toLowerCase() !== publicKey.toLowerCase()) {
        throw new TypeError("validator signer journal configuration is invalid");
      }
    }
    if (typeof dataDir !== "string" || !dataDir || typeof chainId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(chainId) ||
        typeof publicKey !== "string" || !HASH.test(publicKey) ||
        (signMessage !== null && typeof signMessage !== "function") ||
        (hasKeyProvider && (hasSoftwareKey || typeof signMessage === "function")) ||
        (!hasKeyProvider && typeof signMessage !== "function" && !hasSoftwareKey) ||
        (!hasKeyProvider && typeof signMessage === "function" && privateKeyDer !== undefined) ||
        !["create", "halt"].includes(onMissingJournal) ||
        (witness !== null && (typeof witness !== "object" ||
          typeof witness.read !== "function" || typeof witness.advance !== "function" ||
          typeof witness.updateDigest !== "function"))) {
      throw new TypeError("validator signer journal configuration is invalid");
    }
    // "halt" is the production mode: an absent journal cannot be distinguished
    // from deletion, disk loss, or rollback to a snapshot predating enrollment,
    // so it must never be silently replaced by an empty in-memory journal.
    // "create" is reserved for tests and an explicit first-enrollment ceremony.
    this.onMissingJournal = onMissingJournal;
    // Optional anti-rollback witness client (node/signer-anti-rollback-witness.js).
    // When configured, signing stays disabled until attachWitness() proves the
    // local journal equals the witnessed generation/digest, and every intent and
    // signed transition is witnessed (advance / updateDigest) in contract order.
    this.witness = witness;
    this.witnessCursor = null;
    this.chainId = chainId;
    this.publicKey = publicKey;
    // External providers keep private-key material outside this journal process.
    // The callback must return a lowercase Ed25519 signature for the exact message.
    this.keyProvider = hasKeyProvider ? keyProvider : null;
    if (hasKeyProvider) {
      this.signMessage = signMessageWithKeyProvider(keyProvider);
    } else {
      this.signMessage = signMessage ?? ((message) => signText(privateKeyDer, message));
    }
    this.fault = null;
    this.signingQueue = Promise.resolve();
    this.pendingSignings = 0;
    this.closing = false;
    this.path = join(dataDir, "validator-signer-journal.json");
    this.lockPath = join(dataDir, "validator-signer-journal.lock");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    assertPrivateDataDir(dataDir);
    this.lockContents = JSON.stringify({ pid: process.pid, chainId, publicKey });
    this.lockFd = null;
    // Injectable only for deterministic lock-creation failure tests.
    this.lockIo = lockIo ?? { openSync, writeFileSync, fsyncSync, fstatSync, closeSync, lstatSync, unlinkSync };
    // A stale lock is intentionally not auto-removed: operator review is required after a crash.
    // If this process creates the lock but cannot durably initialize it, remove only that
    // exact inode. Never remove a pre-existing or replacement lock during recovery.
    let lockIdentity = null;
    let lockDirFd;
    try {
      this.lockFd = this.lockIo.openSync(this.lockPath, "wx", 0o600);
      lockIdentity = this.lockIo.fstatSync(this.lockFd);
      this.lockIo.writeFileSync(this.lockFd, this.lockContents);
      this.lockIo.fsyncSync(this.lockFd);
      lockDirFd = this.lockIo.openSync(dataDir, "r");
      try { if (process.platform !== "win32") this.lockIo.fsyncSync(lockDirFd); } finally {
        this.lockIo.closeSync(lockDirFd);
        lockDirFd = undefined;
      }
    } catch (error) {
      if (lockDirFd !== undefined) {
        try { this.lockIo.closeSync(lockDirFd); } catch {}
      }
      let lockDescriptorClosed = this.lockFd === null;
      if (this.lockFd !== null) {
        try {
          this.lockIo.closeSync(this.lockFd);
          lockDescriptorClosed = true;
          this.lockFd = null;
        } catch {
          // If close fails, retain the lock path. Unlinking it could let another
          // process acquire a second lock while this descriptor may still be open.
          lockDescriptorClosed = false;
        }
      }
      if (lockIdentity !== null && lockDescriptorClosed) {
        try {
          const current = this.lockIo.lstatSync(this.lockPath);
          if (current.isFile() && !current.isSymbolicLink() &&
              process.platform === "win32" || (current.dev === lockIdentity.dev && current.ino === lockIdentity.ino)) {
            this.lockIo.unlinkSync(this.lockPath);
          }
        } catch {}
        try {
          const cleanupDirFd = this.lockIo.openSync(dataDir, "r");
          try { if (process.platform !== "win32") this.lockIo.fsyncSync(cleanupDirFd); } finally { this.lockIo.closeSync(cleanupDirFd); }
        } catch {}
      }
      throw error;
    }
    this.lockIdentity = lockIdentity;
    try {
      this.state = this.load();
      // Derive the anti-regression floor once from the fully validated durable journal.
      // It is intentionally not persisted as a second source of truth.
      this.highWater = this.computeHighWater(this.state.records);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  computeHighWater(records) {
    let height = -1;
    let round = -1;
    for (const record of Object.values(records)) {
      const envelope = record.envelope;
      if (envelope.height > height) {
        height = envelope.height;
        round = envelope.round;
      } else if (envelope.height === height && envelope.round > round) {
        round = envelope.round;
      }
    }
    return { height, round };
  }

  advanceHighWater(envelope) {
    if (envelope.height > this.highWater.height ||
        (envelope.height === this.highWater.height && envelope.round > this.highWater.round)) {
      this.highWater = { height: envelope.height, round: envelope.round };
    }
  }

  load() {
    if (!existsSync(this.path)) {
      if (this.onMissingJournal === "halt") throw new Error("SIGNER_JOURNAL_MISSING");
      return { version: 1, chainId: this.chainId, publicKey: this.publicKey, records: {} };
    }
    let parsed;
    let fd;
    try {
      const stat = lstatSync(this.path);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new Error("SIGNER_JOURNAL_UNSAFE_FILE");
      }
      fd = openSync(this.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const opened = fstatSync(fd);
      if (!opened.isFile() || process.platform !== "win32" && (opened.dev !== stat.dev || opened.ino !== stat.ino)) {
        throw new Error("SIGNER_JOURNAL_UNSAFE_FILE");
      }
      // Bound allocation before reading attacker-controlled durable state.
      if (opened.size > MAX_SIGNER_JOURNAL_BYTES) {
        throw new Error("SIGNER_JOURNAL_TOO_LARGE");
      }
      const serialized = readBoundedFileDescriptor(
        fd, MAX_SIGNER_JOURNAL_BYTES, "SIGNER_JOURNAL", opened.size,
      );
      parsed = JSON.parse(serialized);
      // JSON.parse accepts duplicate keys and silently keeps the last occurrence.
      // Persisted journals are compact JSON.stringify output; require an unambiguous
      // round-trip so duplicate-key encodings cannot conceal conflicting state.
      if (JSON.stringify(parsed) !== serialized) {
        throw new Error("SIGNER_JOURNAL_NON_CANONICAL_ENCODING");
      }
    } catch (error) {
      if (error?.code === "ENOENT") throw new Error("SIGNER_JOURNAL_MISSING_DURING_READ");
      if (error?.message === "SIGNER_JOURNAL_UNSAFE_FILE" ||
          error?.message === "SIGNER_JOURNAL_TOO_LARGE") throw error;
      throw new Error("SIGNER_JOURNAL_CORRUPT");
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    if (!parsed || Object.keys(parsed).sort().join("|") !== "chainId|publicKey|records|version") {
      throw new Error("SIGNER_JOURNAL_CORRUPT");
    }
    if (parsed.version !== 1 || parsed.chainId !== this.chainId ||
        parsed.publicKey !== this.publicKey || !parsed.records ||
        typeof parsed.records !== "object" || Array.isArray(parsed.records)) {
      throw new Error("SIGNER_JOURNAL_IDENTITY_OR_SCHEMA_MISMATCH");
    }
    let migratedOperationIds = false;
    for (const [key, record] of Object.entries(parsed.records)) {
      const legacyKeys = record?.status === "signed"
        ? "envelope|message|requestId|signature|status"
        : "envelope|message|requestId|status";
      const currentKeys = record?.status === "signed"
        ? "envelope|message|operationId|requestId|signature|status"
        : "envelope|message|operationId|requestId|status";
      const actualKeys = record && typeof record === "object" && !Array.isArray(record)
        ? Object.keys(record).sort().join("|") : "";
      const legacyRecord = actualKeys === legacyKeys;
      if (!record || typeof record !== "object" || Array.isArray(record) ||
          (!legacyRecord && actualKeys !== currentKeys) ||
          !record.envelope || key !== tupleKey(record.envelope) ||
          record.requestId !== sha256(canonicalJson(record.envelope)) ||
          typeof record.message !== "string" ||
          record.message !== validateEnvelope(record.envelope, this.chainId, this.publicKey) ||
          !["intent", "signed"].includes(record.status) ||
          (record.status === "signed" && (typeof record.signature !== "string" || !/^[0-9a-f]{128}$/.test(record.signature)))) {
        throw new Error("SIGNER_JOURNAL_CORRUPT");
      }
      if (legacyRecord) {
        // Upgrade older local journals with a durable random operation identity.
        // Existing unresolved intents remain blocked; this ID exists only to make
        // later Witness reconciliation refer to the same exact signing request.
        record.operationId = randomBytes(32).toString("hex");
        migratedOperationIds = true;
      } else if (typeof record.operationId !== "string" || !/^[0-9a-f]{64}$/.test(record.operationId)) {
        throw new Error("SIGNER_JOURNAL_CORRUPT");
      }
    }
    if (migratedOperationIds) this.persist(parsed);
    return parsed;
  }

  /**
   * Durably write the current journal if it has never been written. Used once
   * by the first-enrollment path after the external Witness has authorized the
   * canonical empty state, so a later restart in "halt" mode finds the journal.
   * Returns true when a new file was created.
   */
  ensurePersisted() {
    if (this.closing || this.lockFd === null || this.lockFd === undefined) throw new Error("SIGNER_JOURNAL_CLOSED");
    if (this.fault) throw new Error("SIGNER_JOURNAL_STORAGE_FAULT");
    if (existsSync(this.path)) return false;
    if (Object.keys(this.state.records).length !== 0) throw new Error("SIGNER_JOURNAL_CORRUPT");
    this.persist(this.state);
    return true;
  }

  persist(nextState) {
    const serialized = JSON.stringify(nextState);
    if (Buffer.byteLength(serialized, "utf8") > MAX_SIGNER_JOURNAL_BYTES) {
      const error = new Error("SIGNER_JOURNAL_TOO_LARGE");
      error.code = "SIGNER_JOURNAL_TOO_LARGE";
      this.fault = error;
      throw error;
    }
    const directory = dirname(this.path);
    const temporary = join(directory, `.validator-signer-journal.${process.pid}.${randomUUID()}.tmp`);
    let fd;
    try {
      fd = openSync(temporary, "wx", 0o600);
      writeFileSync(fd, serialized);
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(temporary, this.path);
      if (process.platform !== "win32") {
        const dirFd = openSync(directory, "r");
        try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
      }
    } catch (error) {
      this.fault = error;
      if (fd !== undefined) closeSync(fd);
      try { unlinkSync(temporary); } catch {}
      throw error;
    }
  }

  historySnapshot({ challenge, maxRecords = 128, cursor = null } = {}) {
    if (this.closing || this.lockFd === null || this.lockFd === undefined) throw new Error("SIGNER_JOURNAL_CLOSED");
    if (this.fault) throw new Error("SIGNER_JOURNAL_STORAGE_FAULT");
    if (typeof challenge !== "string" || !HASH.test(challenge) ||
        !Number.isSafeInteger(maxRecords) || maxRecords < 1 || maxRecords > 256 ||
        (cursor !== null && (typeof cursor !== "string" || cursor.length > 512))) {
      throw new Error("SIGNER_HISTORY_REQUEST_INVALID");
    }
    // Each request derives a fresh synchronous snapshot. Continuation cursors are
    // bound to its challenge and full digest, so a write between pages invalidates
    // the continuation rather than silently mixing two journal generations.
    const allRecords = sortedRecords(this.state);
    if (allRecords.length > 10_000) throw new Error("SIGNER_HISTORY_TOO_LARGE");
    const stateDigest = computeSignerJournalDigest(this.state);
    let offset = 0;
    if (cursor !== null) {
      let decoded;
      try {
        const bytes = Buffer.from(cursor, "base64url");
        if (bytes.toString("base64url") !== cursor) throw new Error("invalid cursor encoding");
        decoded = JSON.parse(bytes.toString("utf8"));
      } catch {
        const error = new Error("SIGNER_HISTORY_CURSOR_INVALID");
        error.code = "SIGNER_HISTORY_CURSOR_INVALID";
        throw error;
      }
      if (!decoded || typeof decoded !== "object" || Array.isArray(decoded) ||
          Object.keys(decoded).sort().join("|") !== "challenge|offset|stateDigest|version" ||
          decoded.version !== 1 || decoded.challenge !== challenge ||
          decoded.stateDigest !== stateDigest ||
          !Number.isSafeInteger(decoded.offset) || decoded.offset < 1 ||
          decoded.offset >= allRecords.length) {
        const code = decoded?.stateDigest !== stateDigest
          ? "SIGNER_HISTORY_SNAPSHOT_CHANGED"
          : "SIGNER_HISTORY_CURSOR_INVALID";
        const error = new Error(code);
        error.code = code;
        throw error;
      }
      offset = decoded.offset;
    }
    const records = allRecords.slice(offset, offset + maxRecords).map((record) => structuredClone(record));
    const nextOffset = offset + records.length;
    const complete = nextOffset === allRecords.length;
    const nextCursor = complete ? null : Buffer.from(JSON.stringify({
      version: 1, challenge, stateDigest, offset: nextOffset,
    })).toString("base64url");
    return {
      version: 1,
      chainId: this.chainId,
      validator: this.publicKey,
      challenge,
      recordCount: allRecords.length,
      offset,
      returnedCount: records.length,
      complete,
      nextCursor,
      records,
      stateDigest,
      // A local digest and challenge do not establish anti-rollback freshness.
      freshness: "unproven-local",
    };
  }

  /**
   * Verify the configured anti-rollback witness against the local journal before
   * any signing. The witnessed generation must equal the local record count, the
   * witnessed digest must equal the exact local journal digest, and the last
   * witnessed operation must be settled (enrollment, or an advance followed by its
   * digest-only update). Any other state halts: it indicates rollback, a missing
   * or newer journal, or an interrupted transition that needs operator recovery.
   */
  async attachWitness() {
    if (!this.witness) throw witnessFault("SIGNER_WITNESS_NOT_CONFIGURED");
    if (this.closing || this.lockFd === null || this.lockFd === undefined) throw new Error("SIGNER_JOURNAL_CLOSED");
    if (this.fault) throw new Error("SIGNER_JOURNAL_STORAGE_FAULT");
    if (this.pendingSignings > 0) throw witnessFault("SIGNER_WITNESS_ATTACH_BUSY");
    let state;
    try {
      state = await this.witness.read();
    } catch (error) {
      throw witnessFault("SIGNER_WITNESS_UNAVAILABLE", error);
    }
    if (state?.chainId !== this.chainId || state?.validatorPublicKey !== this.publicKey) {
      throw witnessFault("SIGNER_WITNESS_IDENTITY_MISMATCH");
    }
    if (state.status === "unenrolled") throw witnessFault("SIGNER_WITNESS_UNENROLLED");
    if (state.status !== "enrolled") throw witnessFault("SIGNER_WITNESS_REVOKED");
    const recordCount = Object.keys(this.state.records).length;
    const localDigest = computeSignerJournalDigest(this.state);
    const settledSequence = state.generation === 0 ? 1 : 2 * state.generation + 1;
    if (state.generation === recordCount && state.journalDigest === localDigest &&
        state.lastCommittedSequence !== settledSequence) {
      // The local intent is witnessed but its digest-only settlement is not.
      throw witnessFault("SIGNER_WITNESS_DIGEST_UPDATE_PENDING");
    }
    if (state.generation !== recordCount || state.journalDigest !== localDigest) {
      throw witnessFault("SIGNER_WITNESS_JOURNAL_MISMATCH");
    }
    this.witnessCursor = { generation: state.generation, digest: state.journalDigest };
    return Object.freeze({ generation: state.generation, journalDigest: state.journalDigest });
  }

  sign(envelopeOrMessage, { signal } = {}) {
    if (this.closing || this.lockFd === null || this.lockFd === undefined) {
      return Promise.reject(new Error("SIGNER_JOURNAL_CLOSED"));
    }
    if (signal?.aborted) return Promise.reject(new Error("SIGNER_REQUEST_ABORTED"));
    // Count queued work immediately, not only when it starts: close() must never
    // release the process lock while a signing request is waiting in this queue.
    this.pendingSignings += 1;
    const result = this.signingQueue.then(async () => {
      try {
        // A deadline may expire while this request waits behind another signing
        // operation. Do not begin a new durable intent or private-key operation
        // for a request that was cancelled before it reached the queue head.
        if (signal?.aborted) throw new Error("SIGNER_REQUEST_ABORTED");
        return await this.signOne(
          typeof envelopeOrMessage === "string"
            ? envelopeFromMessage(envelopeOrMessage, this.chainId, this.publicKey)
            : envelopeOrMessage,
        );
      } finally {
        this.pendingSignings -= 1;
      }
    });
    this.signingQueue = result.catch(() => {});
    return result;
  }

  async signOne(envelope) {
    if (this.lockFd === null || this.lockFd === undefined) throw new Error("SIGNER_JOURNAL_CLOSED");
    if (this.fault) throw new Error("SIGNER_JOURNAL_STORAGE_FAULT");
    if (this.witness && !this.witnessCursor) throw witnessFault("SIGNER_WITNESS_NOT_ATTACHED");
    const message = validateEnvelope(envelope, this.chainId, this.publicKey);
    const normalized = structuredClone(envelope);
    const requestId = sha256(canonicalJson(normalized));
    const key = tupleKey(normalized);

    // The signer independently enforces monotonic height and round floors across
    // every operation. The node journal is not the signer's only anti-equivocation layer.
    const { height: highestHeight, round: highestRound } = this.highWater;
    if (normalized.height < highestHeight) {
      const error = new Error("SIGNER_HEIGHT_REGRESSION");
      error.code = "SIGNER_HEIGHT_REGRESSION";
      throw error;
    }
    if (normalized.height === highestHeight && normalized.round < highestRound) {
      const error = new Error("SIGNER_ROUND_REGRESSION");
      error.code = "SIGNER_ROUND_REGRESSION";
      throw error;
    }

    const prior = this.state.records[key];
    if (prior && (prior.requestId !== requestId || prior.message !== message ||
        canonicalJson(prior.envelope) !== canonicalJson(normalized))) {
      const error = new Error("SIGNER_ANTI_EQUIVOCATION_CONFLICT");
      error.code = "SIGNER_ANTI_EQUIVOCATION_CONFLICT";
      throw error;
    }
    if (prior?.status === "signed") {
      if (!(await verifyText(this.publicKey, message, prior.signature))) {
        throw new Error("SIGNER_JOURNAL_SIGNATURE_INVALID");
      }
      return prior.signature;
    }

    let createdIntent = false;
    if (!prior) {
      const intent = { envelope: normalized, message, operationId: randomBytes(32).toString("hex"), requestId, status: "intent" };
      const next = { ...this.state, records: { ...this.state.records, [key]: intent } };
      this.persist(next); // durable write-ahead intent before private-key use
      this.state = next;
      createdIntent = true;
      // Advance only after the intent is durably committed. An ambiguous signing
      // outcome must still prevent any lower height/round from being signed.
      this.advanceHighWater(normalized);
      if (this.witness) {
        // Contract section 5, steps 4-6: witness the durable intent before the
        // private key is used. Failure or timeout is never proof the advance did
        // not commit, so the journal faults persistently and the key is not used.
        const expected = this.witnessCursor;
        const nextDigest = computeSignerJournalDigest(next);
        const nextGeneration = Object.keys(next.records).length;
        try {
          if (nextGeneration !== expected.generation + 1) throw new Error("generation drift");
          await this.witness.advance({
            expectedGeneration: expected.generation,
            expectedDigest: expected.digest,
            nextGeneration,
            nextDigest,
          });
        } catch (error) {
          let resolved = false;
          try {
            const state = await this.witness.read();
            if (state?.generation === nextGeneration && state?.journalDigest === nextDigest) resolved = true;
          } catch {}
          if (!resolved) {
            this.fault = witnessFault("SIGNER_WITNESS_ADVANCE_FAILED", error);
            throw this.fault;
          }
        }
        this.witnessCursor = { generation: nextGeneration, digest: nextDigest, pendingDigestUpdate: true };
      }
    } else if (prior.status === "intent") {
      // A durable intent does not prove whether the external key provider was
      // invoked before a crash or transport failure. Re-invoking it could create
      // a second signature operation with an unknown first outcome. Fail closed:
      // recover only from a separately persisted signed record or operator action.
      const error = new Error("SIGNER_KEY_INVOCATION_OUTCOME_UNKNOWN");
      error.code = "SIGNER_KEY_INVOCATION_OUTCOME_UNKNOWN";
      throw error;
    }

    // Only the call that created and durably persisted this intent may invoke the
    // provider. Any later attempt sees the unresolved intent above and is blocked.
    if (!createdIntent) throw new Error("SIGNER_KEY_INVOCATION_OUTCOME_UNKNOWN");
    let signature;
    try {
      signature = await this.signMessage(message);
      if (!(await verifyText(this.publicKey, message, signature))) {
        throw new Error("SIGNER_KEY_IDENTITY_MISMATCH");
      }
    } catch (error) {
      // With a witness, the advance for this intent is committed and the next
      // advance is refused until its digest update. Fault explicitly instead of
      // letting unrelated tuples fail later with an opaque witness conflict.
      if (this.witness) this.fault = witnessFault("SIGNER_WITNESS_INTENT_UNSETTLED", error);
      throw error;
    }
    const signed = { ...this.state.records[key], status: "signed", signature };
    const next = { ...this.state, records: { ...this.state.records, [key]: signed } };
    this.persist(next);
    this.state = next;
    if (this.witness) {
      // Step 7: settle the signed record with a digest-only update before the
      // signature is released. An ambiguous outcome withholds the signature and
      // faults; the tuple stays bound to this exact request.
      const expected = this.witnessCursor;
      const nextDigest = computeSignerJournalDigest(next);
      try {
        await this.witness.updateDigest({
          expectedGeneration: expected.generation,
          expectedDigest: expected.digest,
          nextDigest,
        });
      } catch (error) {
        let resolved = false;
        try {
          const state = await this.witness.read();
          if (state?.generation === expected.generation && state?.journalDigest === nextDigest) resolved = true;
        } catch {}
        if (!resolved) {
          this.fault = witnessFault("SIGNER_WITNESS_DIGEST_UPDATE_FAILED", error);
          throw this.fault;
        }
      }
      this.witnessCursor = { generation: expected.generation, digest: nextDigest };
    }
    return signature;
  }

  close() {
    this.closing = true;
    if (this.pendingSignings > 0) {
      throw new Error("SIGNER_JOURNAL_BUSY: await closeAsync() before releasing the signer lock");
    }
    if (this.lockFd === null || this.lockFd === undefined) return;

    const fd = this.lockFd;
    const identity = this.lockIdentity;
    let ownsDescriptor = false;
    try {
      const opened = this.lockIo.fstatSync(fd);
      ownsDescriptor = Boolean(identity && opened.isFile() &&
        process.platform === "win32" || (opened.dev === identity.dev && opened.ino === identity.ino));
    } catch {}

    // Keep the directory entry in place until the owned descriptor is closed.
    // Otherwise another process could create a second lock in the unlink/close window.
    // If close fails, retain the path and descriptor reference: fail closed.
    this.lockIo.closeSync(fd);
    this.lockFd = null;

    if (ownsDescriptor) {
      try {
        const current = this.lockIo.lstatSync(this.lockPath);
        if (current.isFile() && !current.isSymbolicLink() &&
            process.platform === "win32" || (current.dev === identity.dev && current.ino === identity.ino)) {
          this.lockIo.unlinkSync(this.lockPath);
        }
      } catch {}
    }
    this.lockIdentity = null;
  }

  async closeAsync() {
    // Stop accepting new requests, then let every already-queued intent/signature
    // sequence finish before releasing the exclusive process lock.
    this.closing = true;
    await this.signingQueue;
    this.close();
  }
}
