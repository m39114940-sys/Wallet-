import { constants, closeSync, existsSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

function syncDirectory(path, io) {
  if (process.platform === "win32") return;
  const fd = io.openSync(path, "r");
  try { io.fsyncSync(fd); } finally { io.closeSync(fd); }
}

// Durable anti-equivocation journal. The write-ahead vote intent is flushed before a signature
// is created, so a crash cannot erase the fact that this validator committed to a vote target.
export class ConsensusSafetyStore {
  constructor({ dataDir, chainId, validator, io = null }) {
    this.path = join(dataDir, "consensus-safety.json");
    this.chainId = chainId;
    this.validator = validator;
    this.state = null;
    // Injectable only to make persistence failure paths deterministic in tests.
    this.io = io ?? { openSync, writeSync, fsyncSync, closeSync, renameSync };
  }

  load({ chainHeight, blocks = [], allowInitialize = false }) {
    if (!existsSync(this.path)) {
      // A validator with an existing chain may have signed under an older, non-persistent
      // implementation. It must be explicitly migrated by its operator, never silently reset.
      if (!allowInitialize || chainHeight > 0) {
        const error = new Error("لا يمكن تشغيل المدقق: سجل أمان الإجماع غير موجود لسلسلة موجودة؛ يلزم ترحيل آمن صريح.");
        error.code = "CONSENSUS_SAFETY_MIGRATION_REQUIRED";
        throw error;
      }
      const initialState = { version: 1, chainId: this.chainId, validator: this.validator, height: 1, committedHeight: 0, committedHash: null, votes: {}, lock: null };
      this.persist(initialState);
      this.state = initialState;
      return;
    }

    const stat = lstatSync(this.path);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("ملف أمان الإجماع يجب أن يكون ملفاً عادياً.");
    const fd = openSync(this.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let raw;
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) throw new Error("تغير ملف أمان الإجماع أثناء فتحه.");
      raw = readFileSync(fd, "utf8");
    } finally { closeSync(fd); }

    const parsed = JSON.parse(raw);
    const validVoteEntries = parsed?.votes && typeof parsed.votes === "object" && !Array.isArray(parsed.votes) &&
      Object.entries(parsed.votes).every(([key, hash]) => /^(0|[1-9]\d*)\|(prevote|precommit)$/.test(key) && Number.isSafeInteger(Number(key.split("|")[0])) &&
        (hash === "nil" || (typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash))));
    if (parsed?.version !== 1 || parsed.chainId !== this.chainId || parsed.validator !== this.validator ||
        !Number.isSafeInteger(parsed.height) || parsed.height < 1 || !Number.isSafeInteger(parsed.committedHeight) || parsed.committedHeight < 0 || parsed.committedHeight > parsed.height ||
        (parsed.committedHeight > 0 && (typeof parsed.committedHash !== "string" || !/^[0-9a-f]{64}$/.test(parsed.committedHash))) ||
        !validVoteEntries ||
        (parsed.lock !== null && (!Number.isSafeInteger(parsed.lock.round) || parsed.lock.round < 0 ||
          typeof parsed.lock.hash !== "string" || !/^[0-9a-f]{64}$/.test(parsed.lock.hash) ||
          (parsed.lock.block !== undefined && (parsed.lock.block === null || typeof parsed.lock.block !== "object" || parsed.lock.block.hash !== parsed.lock.hash)) ||
          (parsed.lock.polka !== undefined && !Array.isArray(parsed.lock.polka))))) {
      throw new Error("ملف أمان الإجماع غير صالح أو لا يطابق هوية السلسلة والمدقق.");
    }
    if (parsed.committedHeight > chainHeight) {
      const error = new Error("السلسلة أقدم من آخر ارتفاع نهائي مسجل؛ تم إيقاف المدقق لمنع rollback.");
      error.code = "CONSENSUS_SAFETY_ROLLBACK";
      throw error;
    }
    if (parsed.committedHeight > 0 && blocks[parsed.committedHeight]?.hash !== parsed.committedHash) {
      const error = new Error("بصمة آخر ارتفاع نهائي في سجل أمان الإجماع لا تطابق السلسلة؛ تم إيقاف المدقق لمنع rollback.");
      error.code = "CONSENSUS_SAFETY_ROLLBACK";
      throw error;
    }
    // The chain is replay-verified by ChainNode before this method is called. It may be ahead
    // of the journal after a crash between durable chain persistence and journal reconciliation.
    // A journal ahead by more than one height means the chain may have been rolled back.
    if (parsed.height > chainHeight + 1) {
      const error = new Error("حالة السلسلة أقدم من سجل أمان الإجماع؛ تم إيقاف المدقق لمنع إعادة التصويت بعد rollback.");
      error.code = "CONSENSUS_SAFETY_ROLLBACK";
      throw error;
    }
    // Startup reconciliation must not bless a replay-valid chain that conflicts with a durable lock.
    this.assertCanCommitChain(blocks, parsed);
    // Publish the parsed journal only after every startup reconciliation check succeeds.
    this.state = parsed;
  }

  beginHeight(height) {
    if (!this.state) throw new Error("لم يتم تحميل سجل أمان الإجماع.");
    if (!Number.isSafeInteger(height)) throw new Error("ارتفاع أمان الإجماع غير صالح.");
    if (height < this.state.height) {
      const error = new Error("رفض الرجوع إلى ارتفاع سبق تسجيل تصويتات له.");
      error.code = "CONSENSUS_SAFETY_ROLLBACK";
      throw error;
    }
    if (height > this.state.height) {
      const nextState = { ...this.state, height, votes: {}, lock: null };
      this.persist(nextState);
      this.state = nextState;
    }
    return this.snapshot();
  }

  snapshot() {
    return {
      height: this.state.height,
      votes: { ...this.state.votes },
      lock: this.state.lock ? structuredClone(this.state.lock) : null,
    };
  }

  getVote(height, round, type) {
    if (height !== this.state.height) return undefined;
    return this.state.votes[`${round}|${type}`];
  }

  recordVote(height, round, type, hash) {
    if (height !== this.state.height || !Number.isSafeInteger(round) || round < 0 ||
        !["prevote", "precommit"].includes(type) ||
        !(hash === "nil" || (typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash)))) {
      throw new Error("نية التصويت غير صالحة أو لا تطابق الارتفاع الحالي.");
    }
    const key = `${round}|${type}`;
    const prior = this.state.votes[key];
    if (prior !== undefined && prior !== hash) {
      const error = new Error("رفض توقيع تصويت متعارض مع سجل أمان دائم.");
      error.code = "CONSENSUS_DOUBLE_SIGN_BLOCKED";
      throw error;
    }

    // A validator resumes at the highest durable vote round (or after its durable lock).
    // Older round intents can therefore never be needed again. Reject any attempted
    // regression before signing, and compact legacy multi-round journals on the next write.
    let highWaterRound = this.state.lock?.round ?? -1;
    for (const voteKey of Object.keys(this.state.votes)) {
      const persistedRound = Number(voteKey.slice(0, voteKey.indexOf("|")));
      if (persistedRound > highWaterRound) highWaterRound = persistedRound;
    }
    if (round < highWaterRound) {
      const error = new Error("رفض التصويت في جولة أقدم من أعلى جولة دائمة في سجل أمان الإجماع.");
      error.code = "CONSENSUS_ROUND_REGRESSION";
      throw error;
    }

    const retainedVotes = {};
    for (const [voteKey, voteHash] of Object.entries(this.state.votes)) {
      if (Number(voteKey.slice(0, voteKey.indexOf("|"))) === round) retainedVotes[voteKey] = voteHash;
    }
    if (prior === undefined) retainedVotes[key] = hash;

    // Persist compaction and the new intent atomically in the same journal replacement.
    if (Object.keys(retainedVotes).length !== Object.keys(this.state.votes).length || prior === undefined) {
      const nextState = { ...this.state, votes: retainedVotes };
      this.persist(nextState);
      this.state = nextState;
    }
  }

  setLock(height, round, block, polka) {
    const hash = block?.hash;
    if (height !== this.state.height || !Number.isSafeInteger(round) || round < 0 ||
        !block || typeof block !== "object" || typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash) ||
        !Array.isArray(polka)) {
      throw new Error("قفل الإجماع أو إثبات الأغلبية غير صالح أو لا يطابق الارتفاع الحالي.");
    }
    if (this.state.lock && round < this.state.lock.round) return;
    if (this.state.lock && round === this.state.lock.round) {
      if (hash !== this.state.lock.hash) {
        const error = new Error("رفض تغيير هدف القفل في الجولة نفسها.");
        error.code = "CONSENSUS_LOCK_CONFLICT";
        throw error;
      }
      return;
    }
    // Keep the block and its verified polka so a validator can safely re-propose its lock after restart.
    // Detach nested caller-owned objects before persisting and publishing the lock.
    const nextState = { ...this.state, lock: { round, hash, block: structuredClone(block), polka: structuredClone(polka) } };
    this.persist(nextState);
    this.state = nextState;
  }

  // A replay-verified candidate must not overwrite a durable lock at the same height.
  // A commit certificate alone does not carry the higher-round prevote polka needed to
  // demonstrate that this validator could safely unlock a conflicting value.
  assertCanCommitChain(blocks, state = this.state) {
    if (!state || !Array.isArray(blocks)) throw new Error("سلسلة الالتزام غير متاحة لفحص قفل الإجماع.");
    const lock = state.lock;
    if (!lock) return;
    const committedAtLockHeight = blocks[state.height];
    if (committedAtLockHeight && committedAtLockHeight.hash !== lock.hash) {
      const error = new Error("رفض اعتماد سلسلة تتعارض مع قفل إجماع دائم؛ يلزم إثبات فك القفل أو تدخل تشغيلي آمن.");
      error.code = "CONSENSUS_LOCK_CONFLICT";
      throw error;
    }
  }

  markCommitted(height, hash, blocks = null) {
    if (this.state?.lock) {
      const lockedBlock = Array.isArray(blocks) ? blocks[this.state.height] : null;
      if (!lockedBlock || lockedBlock.hash !== this.state.lock.hash) {
        const error = new Error("لا يمكن اعتماد ارتفاع مع وجود قفل دائم دون سلسلة تثبت تضمين الكتلة المقفلة.");
        error.code = "CONSENSUS_LOCK_CONFLICT";
        throw error;
      }
    }
    if (blocks !== null) this.assertCanCommitChain(blocks);
    if (!Number.isSafeInteger(height) || height < this.state.height || typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash) ||
        height < this.state.committedHeight ||
        (height === this.state.committedHeight && this.state.committedHash !== null && hash !== this.state.committedHash)) {
      const error = new Error("علامة الكتلة النهائية أقدم من سجل أمان الإجماع أو تتعارض مع بصمة نهائية سابقة.");
      error.code = "CONSENSUS_SAFETY_ROLLBACK";
      throw error;
    }
    let nextState = this.state;
    if (height > nextState.height) {
      nextState = { ...nextState, height, votes: {}, lock: null };
    }
    nextState = { ...nextState, committedHeight: height, committedHash: hash };
    this.persist(nextState);
    this.state = nextState;
  }

  persist(state = this.state) {
    if (state === null) throw new Error("لم يتم تحميل سجل أمان الإجماع.");
    const dir = dirname(this.path);
    const tmp = join(dir, `consensus-safety.${randomUUID()}.tmp`);
    try {
      const fd = this.io.openSync(tmp, "wx", 0o600);
      try {
        const bytes = Buffer.from(JSON.stringify(state), "utf8");
        let offset = 0;
        while (offset < bytes.length) {
          const count = this.io.writeSync(fd, bytes, offset, bytes.length - offset);
          if (count <= 0) throw new Error("تعذرت كتابة سجل أمان الإجماع كاملاً.");
          offset += count;
        }
        this.io.fsyncSync(fd);
      } finally { this.io.closeSync(fd); }
      this.io.renameSync(tmp, this.path);
      syncDirectory(dir, this.io);
    } finally {
      // A failed write or rename must not leave abandoned temporary journals behind.
      // Cleanup is best-effort; the canonical journal is never removed here.
      try { unlinkSync(tmp); } catch { /* already renamed or unavailable for cleanup */ }
    }
  }
}

