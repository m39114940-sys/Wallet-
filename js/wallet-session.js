// Wallet session state for the browser wallet (issue #384).
//
// An unlocked session owns the non-extractable signing key and the ledger encryption key in
// memory only. Locking drops those references, clears the credentials object that the caller
// passed in, and emits a lock-state event for the UI. Signing, ledger decryption/encryption
// and keystore export fail closed with SESSION_LOCKED while the session is locked.
// All key operations reuse js/signing.js and js/ledger-seal.js; no key handling is duplicated.

import { signTransfer as signWithKey } from "./signing.js";
import {
  openLedgerEnvelope as openSealedLedger,
  sealLedgerSnapshot as sealLedgerWithKey,
} from "./ledger-seal.js";
import { IdleLock, DEFAULT_IDLE_LOCK_MS } from "./session-policy.js";

export const SESSION_LOCKED = "SESSION_LOCKED";

export const LOCK_REASONS = Object.freeze({
  MANUAL: "manual",
  IDLE: "idle",
  HIDDEN: "hidden",
  RESET: "reset",
  FAILED: "failed",
});

export function sessionLockedError(action = "operation") {
  const error = new Error("المحفظة مقفلة. افتح المحفظة للمتابعة.");
  error.code = SESSION_LOCKED;
  error.action = action;
  return error;
}

// Accepts a WalletSession instance and also the plain session shape used by older tests.
export function isSessionLocked(session) {
  if (!session) return true;
  if (session instanceof WalletSession) return session.locked;
  if (session.locked === true) return true;
  return !session.signingKey;
}

export class WalletSession {
  #active = null;
  #idle;
  #listeners = new Set();

  constructor({ timeoutMs = DEFAULT_IDLE_LOCK_MS, now, setTimer, clearTimer } = {}) {
    this.#idle = new IdleLock({
      timeoutMs,
      ...(now ? { now } : {}),
      ...(setTimer ? { setTimer } : {}),
      ...(clearTimer ? { clearTimer } : {}),
      onIdle: () => this.lock(LOCK_REASONS.IDLE),
    });
  }

  get locked() {
    return this.#active === null;
  }

  // Public state only: never exposes the signing key or the ledger key.
  get state() {
    const active = this.#active;
    return active
      ? { locked: false, address: active.address, publicKey: active.publicKey }
      : { locked: true, address: null, publicKey: null };
  }

  onLockStateChange(listener) {
    if (typeof listener !== "function") throw new TypeError("listener must be a function");
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emit(state) {
    for (const listener of [...this.#listeners]) listener(state);
  }

  // Drops key references from both the active record and the caller's credentials object.
  #drop(active) {
    if (!active) return;
    active.signingKey = null;
    active.ledgerKey = null;
    active.address = null;
    active.publicKey = null;
  }

  // Takes ownership of the credentials object. Its key fields are cleared on lock.
  unlock(credentials) {
    const { address, publicKey, signingKey, ledgerKey } = credentials ?? {};
    if (typeof address !== "string" || address.length === 0 || typeof publicKey !== "string" || publicKey.length === 0) {
      throw new Error("بيانات جلسة المحفظة ناقصة.");
    }
    if (!signingKey || !ledgerKey) throw new Error("مفتاح جلسة المحفظة ناقص.");

    if (this.#active !== null) {
      this.#idle.stop();
      this.#drop(this.#active);
    }
    this.#active = credentials;
    this.#idle.start();
    const state = { locked: false, reason: "unlock", address, publicKey };
    this.#emit(state);
    return state;
  }

  lock(reason = LOCK_REASONS.MANUAL) {
    if (this.#active === null) {
      this.#idle.stop();
      return false;
    }
    const active = this.#active;
    this.#active = null;
    this.#idle.stop();
    this.#drop(active);
    this.#emit({ locked: true, reason, address: null, publicKey: null });
    return true;
  }

  touch() {
    this.#idle.touch();
  }

  // Hidden tabs lock at once. Returning to the tab re-checks the idle time because
  // browsers throttle timers in hidden tabs.
  handleVisibilityChange(hidden) {
    if (hidden) {
      this.lock(LOCK_REASONS.HIDDEN);
      return;
    }
    this.#idle.check();
  }

  requireUnlocked(action = "operation") {
    if (this.#active === null) throw sessionLockedError(action);
    return this.state;
  }

  async signTransfer(fields) {
    const active = this.#active;
    if (active === null) throw sessionLockedError("sign");
    const signature = await signWithKey(active.signingKey, fields);
    // A lock during the async signing call discards the signature.
    if (this.#active !== active) throw sessionLockedError("sign");
    return signature;
  }

  async openLedgerEnvelope(envelope, binding) {
    const active = this.#active;
    if (active === null) throw sessionLockedError("decrypt");
    const json = await openSealedLedger(active.ledgerKey, envelope, binding);
    if (this.#active !== active) throw sessionLockedError("decrypt");
    return json;
  }

  async sealLedgerSnapshot(snapshotJson, binding) {
    const active = this.#active;
    if (active === null) throw sessionLockedError("encrypt");
    const sealed = await sealLedgerWithKey(active.ledgerKey, snapshotJson, binding);
    if (this.#active !== active) throw sessionLockedError("encrypt");
    return sealed;
  }
}
