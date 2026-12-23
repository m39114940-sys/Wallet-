// Gradual activation ladder: 0 OFF, 1 LOCAL, 2 ISOLATED, 3 TESTNET.
// Fail-closed: cannot skip levels; kill-switch immediate.

export class ActivationLadderError extends Error {
  constructor(code, message) { super(message); this.name = "ActivationLadderError"; this.code = code; }
}
const fail = (code, message) => { throw new ActivationLadderError(code, message); };

export const LEVELS = Object.freeze({ OFF: 0, LOCAL: 1, ISOLATED: 2, TESTNET: 3 });
export const LEVEL_NAMES = ["OFF", "LOCAL", "ISOLATED", "TESTNET"];

// Capabilities allowed per level
export const CAPABILITIES = Object.freeze({
  0: [],
  1: ["local-finality", "local-slashing", "local-economics"],
  2: ["local-finality", "local-slashing", "local-economics", "isolated-peers", "p2p-mining"],
  3: ["local-finality", "local-slashing", "local-economics", "isolated-peers", "p2p-mining", "testnet-gossip"],
});

export class ActivationLadder {
  constructor({ level = 0, killSwitch = false } = {}) {
    if (!Number.isInteger(level) || level < 0 || level > 3) fail("ACTIVATION_LEVEL_INVALID", "Level must be 0..3.");
    this.level = level;
    this.killSwitch = !!killSwitch;
    this.history = [];
  }

  currentLevel() { return this.killSwitch ? 0 : this.level; }
  currentName() { return LEVEL_NAMES[this.currentLevel()]; }
  capabilities() { return [...(CAPABILITIES[this.currentLevel()] || [])]; }
  hasCapability(cap) { return this.capabilities().includes(cap); }

  // Kill switch: immediately force level 0.
  triggerKillSwitch(reason) {
    if (typeof reason !== "string" || reason.length === 0) fail("ACTIVATION_REASON_INVALID", "Reason required.");
    this.killSwitch = true;
    this.history.push({ action: "kill", reason, at: Date.now(), from: this.level });
    return this.currentLevel();
  }

  resetKillSwitch() {
    this.killSwitch = false;
    this.history.push({ action: "reset-kill", at: Date.now() });
    return this.currentLevel();
  }

  // Step up by exactly one level, with precondition check.
  stepUp(preconditions = {}) {
    if (this.killSwitch) fail("ACTIVATION_KILLED", "Kill switch active; reset first.");
    if (this.level >= 3) fail("ACTIVATION_MAX_LEVEL", "Already at max level.");
    // preconditions: object of boolean checks
    for (const [k, v] of Object.entries(preconditions)) {
      if (v !== true) fail("ACTIVATION_PRECONDITION_FAILED", `Precondition failed: ${k}.`);
    }
    this.level += 1;
    this.history.push({ action: "step-up", to: this.level, at: Date.now() });
    return this.currentLevel();
  }

  // Step down to a lower level (rollback).
  stepDown(target) {
    if (!Number.isInteger(target) || target < 0 || target > this.level) fail("ACTIVATION_STEPDOWN_INVALID", "Invalid target level.");
    this.level = target;
    this.history.push({ action: "step-down", to: this.level, at: Date.now() });
    return this.currentLevel();
  }

  // Check if an action is allowed at current level.
  allows(action) {
    if (this.killSwitch) return false;
    const caps = this.capabilities();
    return caps.includes(action);
  }
}
