import { constants, closeSync, existsSync, fstatSync, fsyncSync, lstatSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { proposalMessage } from "../chain/core.js";
import { readBoundedFileDescriptor } from "./bounded-file.js";

function highestDurableRound(state) {
  let highWaterRound = state.lock?.round ?? -1;
  for (const voteKey of Object.keys(state.votes ?? {})) {
    const persistedRound = Number(voteKey.slice(0, voteKey.indexOf("|")));
    if (Number.isSafeInteger(persistedRound) && persistedRound > highWaterRound) highWaterRound = persistedRound;
  }
  for (const proposalRound of Object.keys(state.proposals ?? {})) {
    const persistedRound = Number(proposalRound);
    if (Number.isSafeInteger(persistedRound) && persistedRound > highWaterRound) highWaterRound = persistedRound;
  }
  return highWaterRound;
}

function syncDirectory(path, io) {
  if (process.platform === "win32") return;
  const fd = io.openSync(path, "r");
  try { io.fsyncSync(fd); } finally { io.closeSync(fd); }
}


function hasFinalityOverrideProof(block) {
  if (!block || typeof block !== "object" || Array.isArray(block)) return false;
  const candidates = [
    block.certificate,
    block.commitCertificate,
    block.finalityProof,
    block.finalityCertificate,
    block.proof,
  ];
  for (const candidate of candidates) {
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) return true;
    if (Array.isArray(candidate) && candidate.length > 0) return true;
  }
  if (Array.isArray(block.polka) && block.polka.length > 0) return true;
  if (Array.isArray(block.signatures) && block.signatures.length > 0) return true;
  return false;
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
      const initialState = { version: 2, chainId: this.chainId, validator: this.validator, height: 1, committedHeight: 0, committedHash: null, votes: {}, proposals: {}, lock: null };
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
      if (!opened.isFile() || process.platform !== "win32" && (opened.dev !== stat.dev || opened.ino !== stat.ino)) throw new Error("تغير ملف أمان الإجماع أثناء فتحه.");
      raw = readBoundedFileDescriptor(fd, opened.size, "CONSENSUS_SAFETY_JOURNAL", opened.size);
    } finally { closeSync(fd); }

    let parsed = JSON.parse(raw);
    // JSON.parse silently accepts duplicate object keys and keeps only the last value.
    // Journals are written as compact JSON.stringify output, so require an exact
    // canonical round-trip before trusting any anti-equivocation evidence.
    if (JSON.stringify(parsed) !== raw) {
      const error = new Error("سجل أمان الإجماع يحتوي ترميزاً غير قياسي أو مفاتيح JSON مكررة.");
      error.code = "CONSENSUS_SAFETY_JOURNAL_CORRUPT";
      throw error;
    }
    if (parsed?.version === 1) {
      const error = new Error("سجل أمان الإجماع القديم لا يحفظ نوايا الاقتراحات؛ يلزم ترحيل آمن صريح قبل تشغيل المدقق.");
      error.code = "CONSENSUS_SAFETY_MIGRATION_REQUIRED";
      throw error;
    }
    const validVoteEntries = parsed?.votes && typeof parsed.votes === "object" && !Array.isArray(parsed.votes) &&
      Object.entries(parsed.votes).every(([key, hash]) => /^(0|[1-9]\d*)\|(prevote|precommit)$/.test(key) && Number.isSafeInteger(Number(key.split("|")[0])) &&
        (hash === "nil" || (typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash))));
    const validProposalEntries = parsed?.proposals && typeof parsed.proposals === "object" && !Array.isArray(parsed.proposals) &&
      Object.entries(parsed.proposals).every(([key, intent]) => /^(0|[1-9]\d*)$/.test(key) && Number.isSafeInteger(Number(key)) &&
        intent && typeof intent === "object" && !Array.isArray(intent) &&
        Number.isSafeInteger(intent.polkaRound) && intent.polkaRound >= -1 && intent.polkaRound < Number(key) &&
        typeof intent.hash === "string" && /^[0-9a-f]{64}$/.test(intent.hash) &&
        typeof intent.message === "string" && intent.message.length > 0 && intent.message.length <= 4096 &&
        intent.message === proposalMessage(this.chainId, parsed.height, Number(key), intent.polkaRound, intent.hash) &&
        intent.block && typeof intent.block === "object" && !Array.isArray(intent.block) && intent.block.hash === intent.hash &&
        Array.isArray(intent.polka));
    if (parsed?.version !== 2 || parsed.chainId !== this.chainId || parsed.validator !== this.validator ||
        !Number.isSafeInteger(parsed.height) || parsed.height < 1 || !Number.isSafeInteger(parsed.committedHeight) || parsed.committedHeight < 0 || parsed.committedHeight > parsed.height ||
        (parsed.committedHeight > 0 && (typeof parsed.committedHash !== "string" || !/^[0-9a-f]{64}$/.test(parsed.committedHash))) ||
        !validVoteEntries || !validProposalEntries ||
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
    // Startup recovery for an orphaned durable lock: if the local chain has already
    // advanced to or past the lock height with a different block (or the lock has no
    // durable quorum proof and is not present in the local chain), the lock is stale and
    // would otherwise halt the node on the next sync. Clear it before publishing state.
    // A lock whose block is present in the local chain, or that carries a verified proof,
    // is preserved so conflicting chains still fail closed.
    if (parsed.lock) {
      const lockHeight = parsed.height;
      const localAtLock = Array.isArray(blocks) ? blocks[lockHeight] : null;
      const lockInLocalChain = !!localAtLock && localAtLock.hash === parsed.lock.hash;
      const hasProof = Array.isArray(parsed.lock.polka) && parsed.lock.polka.length > 0;
      // An orphaned lock is one whose block is absent from the local chain and carries no
      // verified quorum proof. Such a lock cannot be reconciled with any chain and would only
      // halt the node, so recover it before publishing state.
      const orphaned = !lockInLocalChain && !hasProof;
      // A lock is also stale when the local chain has already replaced the locked block with a
      // different block that carries its own finality proof (quorum/commit certificate). The local
      // chain is the node's own replay-verified durable state, so a proven block at that height
      // means the locked proposal lost and the chain already finalized the height. Clearing the
      // stale lock lets startup recover (aligning with the B58 override rule for proven blocks)
      // without weakening fail-closed for genuine same-height conflicts without proof.
      const localReplacedWithProof = !!localAtLock && localAtLock.hash !== parsed.lock.hash &&
        hasFinalityOverrideProof(localAtLock);
      if (orphaned || localReplacedWithProof) {
        parsed = { ...parsed, lock: null };
        try { this.persist(parsed); } catch { /* best effort; state still cleared in memory */ }
      }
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
      const nextState = { ...this.state, height, votes: {}, proposals: {}, lock: null };
      this.persist(nextState);
      this.state = nextState;
    }
    return this.snapshot();
  }

  snapshot() {
    return {
      height: this.state.height,
      votes: { ...this.state.votes },
      proposals: Object.fromEntries(Object.entries(this.state.proposals).map(([round, intent]) => [round, { ...intent }])),
      lock: this.state.lock ? structuredClone(this.state.lock) : null,
    };
  }

  getVote(height, round, type) {
    if (height !== this.state.height) return undefined;
    if (!Number.isSafeInteger(round) || round < 0 || !["prevote", "precommit"].includes(type)) {
      throw new Error("طلب استرجاع نية التصويت غير صالح.");
    }
    const highWaterRound = highestDurableRound(this.state);
    if (round < highWaterRound) {
      const error = new Error("رفض استرجاع نية تصويت من جولة أقدم من أعلى جولة دائمة في سجل أمان الإجماع.");
      error.code = "CONSENSUS_ROUND_REGRESSION";
      throw error;
    }
    return this.state.votes[`${round}|${type}`];
  }

  getProposal(height, round) {
    if (height !== this.state.height) return undefined;
    if (!Number.isSafeInteger(round) || round < 0) {
      throw new Error("طلب استرجاع نية الاقتراح غير صالح.");
    }
    const highWaterRound = highestDurableRound(this.state);
    if (round < highWaterRound) {
      const error = new Error("رفض استرجاع نية اقتراح من جولة أقدم من أعلى جولة دائمة في سجل أمان الإجماع.");
      error.code = "CONSENSUS_ROUND_REGRESSION";
      throw error;
    }
    const intent = this.state.proposals[String(round)];
    return intent ? structuredClone(intent) : undefined;
  }

  recordProposal(height, round, polkaRound, hash, message, block, polka) {
    if (height !== this.state.height || !Number.isSafeInteger(round) || round < 0 ||
        !Number.isSafeInteger(polkaRound) || polkaRound < -1 || polkaRound >= round ||
        typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash) ||
        typeof message !== "string" || message.length < 1 || message.length > 4096 ||
        message !== proposalMessage(this.chainId, height, round, polkaRound, hash) ||
        !block || typeof block !== "object" || Array.isArray(block) || block.hash !== hash || !Array.isArray(polka)) {
      throw new Error("نية اقتراح الكتلة غير صالحة أو لا تطابق الارتفاع الحالي.");
    }
    // A proposal intent is itself a signing commitment. Enforce the same durable
    // round floor here as recordVote(), including after restart, before allowing
    // an exact old intent to be replayed to the signer.
    const highWaterRound = highestDurableRound(this.state);
    if (round < highWaterRound) {
      const error = new Error("رفض اقتراح في جولة أقدم من أعلى جولة دائمة في سجل أمان الإجماع.");
      error.code = "CONSENSUS_ROUND_REGRESSION";
      throw error;
    }

    const key = String(round);
    const prior = this.state.proposals[key];
    if (prior !== undefined) {
      if (prior.hash !== hash || prior.polkaRound !== polkaRound || prior.message !== message) {
        const error = new Error("رفض تغيير اقتراح سبق تسجيل نية توقيعه في الجولة نفسها.");
        error.code = "CONSENSUS_PROPOSAL_CONFLICT";
        throw error;
      }
      return false;
    }
    // Proposal intents are compacted to one highest-round entry below, so a
    // count-based journal-full guard is no longer needed for V2 proposal history.
    // The durable round floor makes older proposal intents unusable once a higher-round
    // proposal is recorded. Keep only the current highest-round intent; locks remain separate
    // because they carry the proof needed to safely re-propose a locked value after restart.
    const nextState = { ...this.state, proposals: { [key]: { hash, polkaRound, message, block: structuredClone(block), polka: structuredClone(polka) } } };
    this.persist(nextState);
    this.state = nextState;
    return true;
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

    // The V2 proposal-intent journal is also a durable round high-water mark:
    // a proposal may have reached the signer even when no vote was recorded yet.
    const highWaterRound = highestDurableRound(this.state);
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

    // A higher-round vote makes all lower-round proposal intents permanently unusable.
    // Retain a same-round proposal for restart recovery, but discard obsolete lower rounds.
    const retainedProposals = Object.fromEntries(
      Object.entries(this.state.proposals ?? {}).filter(([proposalRound]) => Number(proposalRound) === round),
    );

    // Persist vote and proposal compaction atomically, including an idempotent vote replay.
    if (Object.keys(retainedVotes).length !== Object.keys(this.state.votes).length ||
        Object.keys(retainedProposals).length !== Object.keys(this.state.proposals ?? {}).length ||
        prior === undefined) {
      const nextState = { ...this.state, votes: retainedVotes, proposals: retainedProposals };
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
    // A lock is part of the durable consensus safety state. It must never move
    // behind a proposal or vote round already recorded, even if no lock exists yet.
    const highWaterRound = highestDurableRound(this.state);
    if (round < highWaterRound) {
      const error = new Error("رفض قفل إجماع في جولة أقدم من أعلى جولة دائمة في سجل أمان الإجماع.");
      error.code = "CONSENSUS_ROUND_REGRESSION";
      throw error;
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

  // A durable lock may be overridden only by a peer chain that is finalized strictly above
  // the lock height and carries a valid finality proof (quorum/commit certificate) for the
  // block at the lock height. A conflicting block at the same height, or a lock with no
  // such proof, remains fail-closed.
  assertCanCommitChain(blocks, state = this.state) {
    if (!state || !Array.isArray(blocks)) throw new Error("سلسلة الالتزام غير متاحة لفحص قفل الإجماع.");
    const lock = state.lock;
    if (!lock) return;
    const committedAtLockHeight = blocks[state.height];
    if (!committedAtLockHeight || committedAtLockHeight.hash === lock.hash) return;
    const candidateFinalizedHeight = blocks.length - 1;
    const overrideAllowed = candidateFinalizedHeight > state.height &&
      hasFinalityOverrideProof(committedAtLockHeight);
    if (overrideAllowed) return;
    const error = new Error("رفض اعتماد سلسلة تتعارض مع قفل إجماع دائم؛ يلزم إثبات فك القفل أو تدخل تشغيلي آمن.");
    error.code = "CONSENSUS_LOCK_CONFLICT";
    throw error;
  }

  markCommitted(height, hash, blocks = null) {
    if (this.state?.lock) {
      const lockedBlock = Array.isArray(blocks) ? blocks[this.state.height] : null;
      const overrideAllowed = !!lockedBlock && lockedBlock.hash !== this.state.lock.hash &&
        Array.isArray(blocks) && blocks.length - 1 > this.state.height &&
        Number.isSafeInteger(height) && height > this.state.height &&
        hasFinalityOverrideProof(lockedBlock);
      if (!overrideAllowed && (!lockedBlock || lockedBlock.hash !== this.state.lock.hash)) {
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
      nextState = { ...nextState, height, votes: {}, proposals: {}, lock: null };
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

