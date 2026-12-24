import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createKeystore } from "../js/keystore.js";
import { deriveLedgerKey } from "../js/ledger-seal.js";
import {
  IdleLock,
  ACTIVITY_EVENTS,
  DEFAULT_IDLE_LOCK_MS,
  MIN_IDLE_LOCK_MS,
  MAX_IDLE_LOCK_MS,
  normalizeIdleTimeout,
  shouldAutoLock,
  lockedView,
} from "../js/session-policy.js";
import { WalletSession, isSessionLocked } from "../js/wallet-session.js";
import { encryptText, decryptText, isSessionLocked as secureMessagesLocked } from "../js/secure-messages.js";

const PASS = "right-passphrase-1";
const ITERATIONS = 100_000;
const { keystore, signingKey } = await createKeystore(PASS, ITERATIONS);
const ledgerKey = await deriveLedgerKey(PASS, keystore.kdf.salt, ITERATIONS);
const TRANSFER = {
  chainId: "snn-testnet",
  from: keystore.address,
  to: "snn1" + "a".repeat(40),
  units: "1",
  nonce: 0,
};
const BINDING = { chainId: "snn-testnet", address: keystore.address };

// Every call gets a fresh credentials object, like the app does after unlock.
function credentials() {
  return { address: keystore.address, publicKey: keystore.publicKey, signingKey, ledgerKey };
}

function fakeClock() {
  let t = 10_000;
  const timers = [];
  let nextId = 1;
  return {
    now: () => t,
    advance(ms) {
      t += ms;
    },
    setTimer(fn, ms) {
      const id = nextId++;
      timers.push({ id, at: t + ms, fn, cleared: false });
      return id;
    },
    clearTimer(id) {
      const timer = timers.find((entry) => entry.id === id);
      if (timer) timer.cleared = true;
    },
    fireDue() {
      for (const timer of [...timers]) {
        if (!timer.cleared && timer.at <= t) {
          timer.cleared = true;
          timer.fn();
        }
      }
    },
  };
}

// Uses fake timers by default so an unlocked test session never leaves a real 5-minute timer open.
function makeSession(overrides = {}) {
  const clock = fakeClock();
  return new WalletSession({
    timeoutMs: 60_000,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    ...overrides,
  });
}

test("the default idle timeout is five minutes and out-of-range values are clamped", () => {
  assert.equal(DEFAULT_IDLE_LOCK_MS, 300_000);
  assert.equal(normalizeIdleTimeout(undefined), DEFAULT_IDLE_LOCK_MS);
  assert.equal(normalizeIdleTimeout(NaN), DEFAULT_IDLE_LOCK_MS);
  assert.equal(normalizeIdleTimeout(-1), MIN_IDLE_LOCK_MS);
  assert.equal(normalizeIdleTimeout(1), MIN_IDLE_LOCK_MS);
  assert.equal(normalizeIdleTimeout(0), MIN_IDLE_LOCK_MS);
  assert.equal(normalizeIdleTimeout(Infinity), DEFAULT_IDLE_LOCK_MS);
  assert.equal(normalizeIdleTimeout(10 * MAX_IDLE_LOCK_MS), MAX_IDLE_LOCK_MS);
  assert.equal(normalizeIdleTimeout(60_000.9), 60_000);
});

test("shouldAutoLock locks only when the idle time reaches the timeout", () => {
  const base = { lastActivity: 1_000, timeoutMs: 60_000 };
  assert.equal(shouldAutoLock({ ...base, now: 1_000 }), false);
  assert.equal(shouldAutoLock({ ...base, now: 60_999 }), false);
  assert.equal(shouldAutoLock({ ...base, now: 61_000 }), true);
  assert.equal(shouldAutoLock({ ...base, now: 61_001 }), true);
});

test("shouldAutoLock fails closed on a missing clock value or a backwards clock", () => {
  assert.equal(shouldAutoLock({ lastActivity: 1_000, now: 999, timeoutMs: 60_000 }), true);
  assert.equal(shouldAutoLock({ lastActivity: NaN, now: 2_000, timeoutMs: 60_000 }), true);
  assert.equal(shouldAutoLock({ lastActivity: 1_000, now: undefined, timeoutMs: 60_000 }), true);
  assert.equal(shouldAutoLock({ now: 2_000, timeoutMs: 60_000 }), true);
});

test("activity events cover pointer, keyboard, wheel and touch, and reload starts locked", () => {
  for (const name of ["pointerdown", "keydown", "wheel", "touchstart"]) {
    assert.ok(ACTIVITY_EVENTS.includes(name), name);
  }
  assert.equal(lockedView(true), "unlock");
  assert.equal(lockedView(false), "onboarding");
});

test("IdleLock fires onIdle after the timeout with no activity", () => {
  const clock = fakeClock();
  let locked = 0;
  const lock = new IdleLock({ timeoutMs: 60_000, now: clock.now, onIdle: () => locked++, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  lock.start();
  assert.equal(lock.active, true);
  clock.advance(59_999);
  clock.fireDue();
  assert.equal(locked, 0);
  clock.advance(1);
  clock.fireDue();
  assert.equal(locked, 1);
  assert.equal(lock.active, false);
});

test("activity resets the idle timer", () => {
  const clock = fakeClock();
  let locked = 0;
  const lock = new IdleLock({ timeoutMs: 60_000, now: clock.now, onIdle: () => locked++, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  lock.start();
  clock.advance(50_000);
  lock.touch();
  clock.advance(50_000);
  clock.fireDue();
  assert.equal(locked, 0, "activity at 50s must extend the session");
  clock.advance(10_000);
  clock.fireDue();
  assert.equal(locked, 1);
});

test("touch and start do nothing after an explicit stop", () => {
  const clock = fakeClock();
  let locked = 0;
  const lock = new IdleLock({ timeoutMs: 60_000, now: clock.now, onIdle: () => locked++, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  lock.start();
  lock.stop();
  assert.equal(lock.active, false);
  lock.touch();
  clock.advance(120_000);
  clock.fireDue();
  assert.equal(locked, 0);
});

test("check locks a hidden tab session whose idle time passed while timers were throttled", () => {
  const clock = fakeClock();
  let locked = 0;
  const lock = new IdleLock({ timeoutMs: 60_000, now: clock.now, onIdle: () => locked++, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  lock.start();
  clock.advance(300_000);
  lock.check();
  assert.equal(locked, 1);
});

test("a backwards clock does not extend the session", () => {
  let t = 100_000;
  const timers = [];
  const lock = new IdleLock({
    timeoutMs: 60_000,
    now: () => t,
    onIdle: () => {},
    setTimer: (fn) => timers.push(fn),
    clearTimer: () => {},
  });
  lock.start();
  t = 50_000;
  lock.touch();
  t = 100_000;
  lock.check();
  assert.equal(lock.active, true);
  t = 160_000;
  lock.check();
  assert.equal(lock.active, false);
});

test("WalletSession signs while unlocked and reports unlocked state without keys", async () => {
  const session = makeSession();
  const events = [];
  session.onLockStateChange((state) => events.push(state));
  const creds = credentials();
  session.unlock(creds);
  assert.equal(session.locked, false);
  assert.deepEqual(session.state, { locked: false, address: keystore.address, publicKey: keystore.publicKey });
  assert.deepEqual(Object.keys(session.state).sort(), ["address", "locked", "publicKey"]);
  assert.deepEqual(events, [{ locked: false, reason: "unlock", address: keystore.address, publicKey: keystore.publicKey }]);
  const signature = await session.signTransfer(TRANSFER);
  assert.match(signature, /^[0-9a-f]{128}$/);
});

test("manual lock clears key material, emits a locked event and blocks signing, decryption and export", async () => {
  const session = makeSession();
  const events = [];
  session.onLockStateChange((state) => events.push(state));
  const creds = credentials();
  session.unlock(creds);
  const envelope = await session.sealLedgerSnapshot('{"ok":true}', BINDING);
  assert.equal(await session.openLedgerEnvelope(envelope, BINDING), '{"ok":true}');

  assert.equal(session.lock("manual"), true);
  assert.equal(session.locked, true);
  assert.equal(creds.signingKey, null, "signing key reference must be cleared on lock");
  assert.equal(creds.ledgerKey, null, "ledger key reference must be cleared on lock");
  assert.equal(creds.address, null);
  assert.equal(creds.publicKey, null);
  assert.deepEqual(session.state, { locked: true, address: null, publicKey: null });
  assert.deepEqual(events.at(-1), { locked: true, reason: "manual", address: null, publicKey: null });
  assert.equal(session.lock("manual"), false, "a second lock is a no-op");
  assert.equal(events.length, 2);

  await assert.rejects(session.signTransfer(TRANSFER), { code: "SESSION_LOCKED" });
  await assert.rejects(session.openLedgerEnvelope(envelope, BINDING), { code: "SESSION_LOCKED" });
  await assert.rejects(session.sealLedgerSnapshot("{}", BINDING), { code: "SESSION_LOCKED" });
  assert.throws(() => session.requireUnlocked("export"), { code: "SESSION_LOCKED" });
});

test("idle timeout auto-locks the session and clears its key material", async () => {
  const clock = fakeClock();
  const session = new WalletSession({ timeoutMs: 60_000, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  const events = [];
  session.onLockStateChange((state) => events.push(state));
  const creds = credentials();
  session.unlock(creds);
  clock.advance(59_999);
  clock.fireDue();
  assert.equal(session.locked, false);
  clock.advance(1);
  clock.fireDue();
  assert.equal(session.locked, true);
  assert.equal(events.at(-1).reason, "idle");
  assert.equal(creds.signingKey, null);
  assert.equal(creds.ledgerKey, null);
  await assert.rejects(session.signTransfer(TRANSFER), { code: "SESSION_LOCKED" });
});

test("activity extends the session and hiding the tab locks it at once", () => {
  const clock = fakeClock();
  const session = new WalletSession({ timeoutMs: 60_000, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  const events = [];
  session.onLockStateChange((state) => events.push(state));
  const creds = credentials();
  session.unlock(creds);
  clock.advance(50_000);
  session.touch();
  clock.advance(50_000);
  clock.fireDue();
  assert.equal(session.locked, false);
  session.handleVisibilityChange(true);
  assert.equal(session.locked, true);
  assert.equal(events.at(-1).reason, "hidden");
  assert.equal(creds.signingKey, null);
});

test("returning to a visible tab locks the session when the idle time passed while hidden", () => {
  const clock = fakeClock();
  const session = new WalletSession({ timeoutMs: 60_000, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  const events = [];
  session.onLockStateChange((state) => events.push(state));
  session.unlock(credentials());
  clock.advance(300_000);
  session.handleVisibilityChange(false);
  assert.equal(session.locked, true);
  assert.equal(events.at(-1).reason, "idle");
});

test("a lock during signing discards the signature", async () => {
  const session = makeSession();
  session.unlock(credentials());
  const pending = session.signTransfer(TRANSFER);
  assert.equal(session.lock("manual"), true);
  await assert.rejects(pending, { code: "SESSION_LOCKED" });
});

test("reload or reopen starts locked and needs fresh credentials", async () => {
  const first = makeSession();
  const creds = credentials();
  first.unlock(creds);
  first.handleVisibilityChange(true);

  // A new instance models a page reload: only the encrypted keystore survives in storage.
  const reopened = makeSession();
  assert.equal(reopened.locked, true);
  assert.deepEqual(reopened.state, { locked: true, address: null, publicKey: null });
  await assert.rejects(reopened.signTransfer(TRANSFER), { code: "SESSION_LOCKED" });
  assert.throws(() => reopened.requireUnlocked("export"), { code: "SESSION_LOCKED" });
  assert.throws(() => reopened.unlock(creds), /ناقصة/, "cleared credentials cannot unlock again");
  reopened.unlock(credentials());
  assert.equal(reopened.locked, false);
  assert.match(await reopened.signTransfer(TRANSFER), /^[0-9a-f]{128}$/);
});

test("shared session-lock check covers WalletSession and blocks secure messages while locked", () => {
  const session = makeSession();
  assert.equal(isSessionLocked(session), true);
  assert.equal(secureMessagesLocked(session), true);
  assert.throws(() => encryptText({ session, recipientKeys: {}, text: "hi" }), { code: "SESSION_LOCKED" });
  assert.throws(() => decryptText({ session, recipientSecret: {}, envelope: {} }), { code: "SESSION_LOCKED" });
  session.unlock(credentials());
  assert.equal(isSessionLocked(session), false);
  assert.equal(secureMessagesLocked(session), false);
  session.lock("manual");
  assert.equal(isSessionLocked(session), true);
  assert.equal(isSessionLocked(null), true);
  assert.equal(isSessionLocked({ locked: true, signingKey: {} }), true);
  assert.equal(isSessionLocked({ signingKey: {} }), false);
});

test("the wallet UI and app wiring use the session guard, lock events and idle policy", () => {
  const app = readFileSync("js/app.js", "utf8");
  assert.match(app, /from "\.\/wallet-session\.js"/);
  assert.match(app, /walletSession\.onLockStateChange\(/);
  assert.match(app, /walletSession\.lock\("manual"\)/);
  assert.match(app, /walletSession\.lock\("reset"\)/);
  assert.match(app, /walletSession\.handleVisibilityChange\(document\.hidden\)/);
  assert.match(app, /walletSession\.touch\(\)/);
  assert.match(app, /walletSession\.unlock\(/);
  assert.match(app, /walletSession\.signTransfer\(/);
  assert.match(app, /walletSession\.openLedgerEnvelope\(/);
  assert.match(app, /walletSession\.sealLedgerSnapshot\(/);
  assert.match(app, /walletSession\.requireUnlocked\("export"\)/);
  assert.match(app, /lockedView\(hasWallet\)/);
  assert.doesNotMatch(app, /\bsession\.signingKey\b/, "app must not read key material directly");
  assert.doesNotMatch(app, /\bsignTransfer\(session/);
  assert.doesNotMatch(app, /\bidleLock\b/);

  const html = readFileSync("index.html", "utf8");
  assert.match(html, /id="idle-lock-note"/);
  assert.match(html, /id="lock"/);
});

test("the session lock document and gap matrix section 49 are present", () => {
  assert.ok(existsSync("docs/wallet-session-lock.md"));
  const matrix = readFileSync("docs/AUDIT-2026-12-17-gap-matrix.md", "utf8");
  assert.match(matrix, /^## 49\. /m);
  assert.match(matrix, /wallet-session-lock\.md/);
  const index = readFileSync("docs/README.md", "utf8");
  assert.match(index, /\]\(wallet-session-lock\.md\)/);
});
