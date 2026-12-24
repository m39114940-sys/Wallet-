// Session lock policy for the browser wallet (issue #384).
//
// The session key lives only in memory. This policy locks the session after a period with no
// user activity, so an unattended open page does not keep the key usable. Pure: no DOM access.
// The app supplies the clock and the timer functions, so tests control time without waiting.

export const DEFAULT_IDLE_LOCK_MS = 5 * 60 * 1000;
export const MIN_IDLE_LOCK_MS = 30 * 1000;
export const MAX_IDLE_LOCK_MS = 60 * 60 * 1000;

// User actions that count as activity. A passive listener on each one resets the idle timer.
export const ACTIVITY_EVENTS = ["pointerdown", "keydown", "wheel", "touchstart"];

// Out-of-range or non-numeric inputs fall back to the safe default instead of disabling the lock.
export function normalizeIdleTimeout(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return DEFAULT_IDLE_LOCK_MS;
  return Math.min(MAX_IDLE_LOCK_MS, Math.max(MIN_IDLE_LOCK_MS, Math.trunc(ms)));
}

// True when the session must lock. Fails closed: a missing clock value or a clock that
// moved backwards never extends the session.
export function shouldAutoLock({ lastActivity, now, timeoutMs = DEFAULT_IDLE_LOCK_MS }) {
  if (typeof lastActivity !== "number" || typeof now !== "number" || !Number.isFinite(lastActivity) || !Number.isFinite(now)) {
    return true;
  }
  if (now < lastActivity) return true;
  return now - lastActivity >= normalizeIdleTimeout(timeoutMs);
}

// Reload and reopen always start locked: the memory-only session never survives a page load.
// A stored keystore shows the unlock view; without one the onboarding view is shown.
export function lockedView(hasWallet) {
  return hasWallet ? "unlock" : "onboarding";
}

// Tracks one unlocked session. start() begins a session, touch() records activity,
// stop() ends a session without firing onIdle (explicit lock or wallet reset).
export class IdleLock {
  constructor({
    timeoutMs = DEFAULT_IDLE_LOCK_MS,
    now = () => Date.now(),
    onIdle = () => {},
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id),
  } = {}) {
    this.timeoutMs = normalizeIdleTimeout(timeoutMs);
    this.now = now;
    this.onIdle = onIdle;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.lastActivity = null;
    this.timer = null;
  }

  get active() {
    return this.lastActivity !== null;
  }

  start() {
    this._clear();
    this.lastActivity = this.now();
    this._schedule();
  }

  touch() {
    if (!this.active) return;
    const current = this.now();
    // A backwards clock does not extend the session: keep the earlier baseline.
    if (typeof current === "number" && Number.isFinite(current) && current > this.lastActivity) {
      this.lastActivity = current;
    }
    this._schedule();
  }

  stop() {
    this._clear();
    this.lastActivity = null;
  }

  // Re-checks the elapsed time now. Call it when the page becomes visible again,
  // because browsers throttle timers in hidden tabs.
  check() {
    if (!this.active) return;
    if (shouldAutoLock({ lastActivity: this.lastActivity, now: this.now(), timeoutMs: this.timeoutMs })) {
      this.stop();
      this.onIdle();
      return;
    }
    this._schedule();
  }

  _schedule() {
    this._clear();
    if (!this.active) return;
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.check();
    }, this.timeoutMs);
  }

  _clear() {
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
  }
}
