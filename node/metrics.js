// Prometheus text exposition for one ChainNode. Read-only: every value comes from the
// node's own status(); nothing here changes node state.
//
// Scope today: the renderer and the snapshot, covered by tests. It is not yet exposed on
// an HTTP endpoint, and no scrape authentication exists. See docs/AUDIT-2026-12-17-gap-matrix.md §26.

const NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const HELP_ESCAPE = (text) => String(text).replace(/\\/g, "\\\\").replace(/\n/g, "\\n");
const LABEL_ESCAPE = (text) => String(text).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");

function labelText(labels) {
  const entries = Object.entries(labels).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (entries.length === 0) return "";
  return "{" + entries.map(([key, value]) => `${key}="${LABEL_ESCAPE(value)}"`).join(",") + "}";
}

export class MetricsRegistry {
  constructor() {
    this.series = new Map();
  }

  #add(name, type, help, labels, value) {
    if (!NAME.test(name)) throw new Error(`invalid metric name: ${name}`);
    const number = Number(value);
    if (!Number.isFinite(number)) throw new Error(`metric ${name} must be a finite number`);
    this.series.set(`${type}|${name}|${JSON.stringify(labels)}`, { name, type, help, labels: { ...labels }, value: number });
  }

  setGauge(name, value, labels = {}, help = "") {
    this.#add(name, "gauge", help, labels, value);
  }

  setCounter(name, value, labels = {}, help = "") {
    this.#add(name, "counter", help, labels, value);
  }

  render() {
    const groups = new Map();
    for (const series of this.series.values()) {
      if (!groups.has(series.name)) groups.set(series.name, []);
      groups.get(series.name).push(series);
    }
    const lines = [];
    for (const name of [...groups.keys()].sort()) {
      const group = groups.get(name).sort((a, b) => labelText(a.labels).localeCompare(labelText(b.labels)));
      const { type, help } = group[0];
      if (help) lines.push(`# HELP ${name} ${HELP_ESCAPE(help)}`);
      lines.push(`# TYPE ${name} ${type}`);
      for (const series of group) lines.push(`${name}${labelText(series.labels)} ${series.value}`);
    }
    return lines.join("\n") + (lines.length > 0 ? "\n" : "");
  }
}

export function nodeMetrics(node) {
  const status = node.status();
  const snapshot = typeof node.healthSnapshot === "function" ? node.healthSnapshot() : null;
  const tip = node.tip ?? null;
  const registry = new MetricsRegistry();
  registry.setGauge("snn_block_height", status.height ?? 0, {}, "Height of the node tip.");
  registry.setGauge("snn_mempool_transactions", status.mempool ?? 0, {}, "Transactions waiting in the mempool.");
  registry.setGauge("snn_mempool_bytes", status.mempoolBytes ?? 0, {}, "Bytes used by the mempool.");
  registry.setGauge("snn_mempool_bytes_limit", status.mempoolBytesLimit ?? 0, {}, "Mempool byte budget.");
  registry.setGauge("snn_evm_mempool_transactions", status.evmMempool ?? 0, {}, "EVM transactions waiting in the mempool.");
  registry.setGauge("snn_peer_count", Array.isArray(status.peers) ? status.peers.length : 0, {}, "Known peers.");
  registry.setGauge("snn_consensus_round", status.round ?? 0, {}, "Current consensus round.");
  registry.setGauge("snn_evidence_records", status.evidence ?? 0, {}, "Stored evidence records.");
  registry.setGauge("snn_activation_level", status.activationLevel ?? 0, {}, "Activation ladder level.");
  registry.setGauge("snn_lifecycle_running", status.lifecycleState === "RUNNING" ? 1 : 0, {}, "1 when the node lifecycle is RUNNING.");
  if (status.peerReputation && typeof status.peerReputation === "object") {
    const pr = status.peerReputation;
    registry.setGauge("snn_peer_reputation_tracked", pr.tracked ?? 0, {}, "Peers tracked by the reputation ledger.");
    registry.setGauge("snn_peer_reputation_warned", pr.warned ?? 0, {}, "Peers above the reputation warning threshold.");
    registry.setGauge("snn_peer_reputation_banned", pr.banned ?? 0, {}, "Peers with an active reputation ban.");
    registry.setGauge("snn_peer_reputation_offenses_total", pr.totalOffenses ?? 0, {}, "Total recorded reputation offences.");
  }
  if (status.storage && status.storage.recovery && Array.isArray(status.storage.recovery.stores)) {
    const recovery = status.storage.recovery;
    const counts = new Map();
    for (const entry of recovery.stores) {
      const statusLabel = String(entry?.status ?? "unknown");
      const actionLabel = String(entry?.action ?? "unknown");
      const key = `${statusLabel}|${actionLabel}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    for (const [key, count] of counts) {
      const [statusLabel, actionLabel] = key.split("|");
      registry.setCounter("snn_store_recovery_total", count, { status: statusLabel, action: actionLabel }, "Store recovery outcomes by status and action.");
    }
    registry.setGauge("snn_store_recovery_ok", recovery.ok ? 1 : 0, {}, "1 when the last store recovery report is ok.");
  }
  if (tip !== null && Number.isFinite(Number(tip.timestamp))) {
    const ageSeconds = Math.max(0, (Date.now() - Number(tip.timestamp)) / 1000);
    registry.setGauge("snn_last_block_age_seconds", Math.round(ageSeconds * 1000) / 1000, {}, "Seconds since the tip timestamp.");
  }
  if (snapshot !== null) {
    registry.setGauge("snn_health_ok", snapshot.ok ? 1 : 0, {}, "1 when the health snapshot is ok.");
    registry.setGauge("snn_health_errors", snapshot.errorCount ?? 0, {}, "Errors counted by the health monitor.");
  }
  const ht = node.hybridTransport ?? node.hybridPeerTransport ?? null;
  if (ht && typeof ht.stats === "function") {
    const s = ht.stats();
    registry.setGauge("snn_hybrid_peers", s.peers ?? 0, {}, "Hybrid transport peers.");
    registry.setGauge("snn_hybrid_jobs", s.jobs ?? 0, {}, "Hybrid transport jobs.");
    const c = s.counters ?? {};
    for (const [k, v] of Object.entries(c)) {
      registry.setCounter(`snn_hybrid_${k}`, Number(v) || 0, {}, `Hybrid transport ${k}.`);
    }
  }
  return registry;
}

export function renderMetrics(node) {
  return nodeMetrics(node).render();
}
