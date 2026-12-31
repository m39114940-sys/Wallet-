// Env-gated diagnostic trace helper. Enabled by SNN_TRACE=1 (or "true").
// Used by long-running integration tests (e.g. long-outage-load) and node code
// to record pre-failure state (height, round, lock, connections, mempool, timers, errors).
export function traceEnabled() {
  const v = process.env.SNN_TRACE;
  return v === "1" || v === "true";
}

export function trace(label, payload) {
  if (!traceEnabled()) return;
  try {
    const line = "[SNN_TRACE] " + String(label) + " " + (payload === undefined ? "" : JSON.stringify(payload)) + "\n";
    process.stderr.write(line);
  } catch {
    /* never throw from trace */
  }
}
