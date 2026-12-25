// Health/status metrics. Bounded. No secrets.

export class HealthStatusError extends Error {
  constructor(code, message) { super(message); this.name = "HealthStatusError"; this.code = code; }
}
const fail = (code, message) => { throw new HealthStatusError(code, message); };

export class HealthStatus {
  constructor({ maxErrors = 100 } = {}) {
    if (!Number.isInteger(maxErrors) || maxErrors < 1) fail("HEALTH_CONFIG_INVALID", "maxErrors must be positive integer.");
    this.maxErrors = maxErrors;
    this.errors = [];
    this.metrics = { finalityHeight: 0, peerCount: 0, slashedCount: 0, transferCount: 0, startedAt: null };
    this.startedAt = Date.now();
    this.metrics.startedAt = this.startedAt;
  }

  setMetric(key, value) {
    if (typeof key !== "string" || key.length === 0) fail("HEALTH_KEY_INVALID", "Invalid metric key.");
    if (typeof value === "number" && (!Number.isFinite(value))) fail("HEALTH_VALUE_INVALID", "Metric must be finite.");
    this.metrics[key] = value;
  }

  recordError(err) {
    const msg = (err && err.message) ? err.message : String(err);
    const safe = msg.replace(/token=[^\s]+/gi, "token=[redacted]").slice(0, 200);
    this.errors.push({ message: safe, code: err?.code ?? null, at: Date.now() });
    if (this.errors.length > this.maxErrors) this.errors.splice(0, this.errors.length - this.maxErrors);
  }

  snapshot() {
    return Object.freeze({
      ok: this.errors.length === 0,
      metrics: { ...this.metrics },
      errorCount: this.errors.length,
      recentErrors: [...this.errors],
      uptimeMs: Date.now() - this.startedAt,
    });
  }
}
