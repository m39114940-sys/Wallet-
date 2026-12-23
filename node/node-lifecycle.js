// Node lifecycle: init -> recover state -> start -> graceful shutdown.
// Wires ConsensusEconomicsIntegration. Fail-closed.

import { ConsensusEconomicsIntegration } from "./stage5-integration.js";

export class NodeLifecycleError extends Error {
  constructor(code, message) { super(message); this.name = "NodeLifecycleError"; this.code = code; }
}
const fail = (code, message) => { throw new NodeLifecycleError(code, message); };

export class NodeLifecycle {
  constructor({ dataDir, enabled = false, featureFlags = {}, config = null } = {}) {
    if (typeof dataDir !== "string" || dataDir.length === 0) fail("LIFECYCLE_DATADIR_INVALID", "dataDir required.");
    this.dataDir = dataDir;
    this.config = config;
    this.integration = new ConsensusEconomicsIntegration({ enabled, featureFlags, dataDir });
    this.state = "INIT"; // INIT, RECOVERED, RUNNING, STOPPING, STOPPED
    this.startedAt = null;
    this.stoppedAt = null;
    this.errors = [];
  }

  // Initialize: validate config if provided.
  init(validateConfigFn) {
    if (this.state !== "INIT") fail("LIFECYCLE_STATE_INVALID", "Already initialized.");
    if (typeof validateConfigFn === "function" && this.config) {
      const ok = validateConfigFn(this.config);
      if (!ok) fail("LIFECYCLE_CONFIG_INVALID", "Config validation failed.");
    }
    this.state = "INITIALIZED";
    return this.state;
  }

  // Recover durable state.
  recover() {
    if (this.state !== "INITIALIZED" && this.state !== "INIT") fail("LIFECYCLE_STATE_INVALID", "Call init first.");
    const res = this.integration.recover();
    this.state = "RECOVERED";
    return res;
  }

  // Start serving.
  start() {
    if (this.state !== "RECOVERED" && this.state !== "INITIALIZED") fail("LIFECYCLE_STATE_INVALID", "Recover first.");
    this.state = "RUNNING";
    this.startedAt = Date.now();
    return this.state;
  }

  isRunning() { return this.state === "RUNNING"; }

  // Graceful shutdown: persist state.
  async shutdown() {
    if (this.state !== "RUNNING" && this.state !== "RECOVERED") {
      this.state = "STOPPED";
      this.stoppedAt = Date.now();
      return this.state;
    }
    this.state = "STOPPING";
    // persist by writing through integration (already persisted on writes); nothing extra
    this.state = "STOPPED";
    this.stoppedAt = Date.now();
    return this.state;
  }

  // Restart: shutdown + new instance + recover + start.
  async restart() {
    await this.shutdown();
    const next = new NodeLifecycle({ dataDir: this.dataDir, enabled: this.integration.enabled, featureFlags: this.integration.featureFlags, config: this.config });
    next.init();
    next.recover();
    next.start();
    return next;
  }
}
