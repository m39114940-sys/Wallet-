export class MetricsRegistry {
  constructor() { this.gauges = new Map(); this.counters = new Map(); }
  setGauge(name, value, labels = {}) { this.gauges.set(name + JSON.stringify(labels), { name, value, labels }); }
  incCounter(name, delta = 1, labels = {}) {
    const key = name + JSON.stringify(labels);
    const cur = this.counters.get(key) || { name, value: 0, labels };
    cur.value += delta;
    this.counters.set(key, cur);
  }
  render() {
    const lines = [];
    for (const g of this.gauges.values()) {
      const lbl = Object.entries(g.labels).map(([k,v]) => `${k}="${v}"`).join(",");
      lines.push(`# TYPE ${g.name} gauge`);
      lines.push(`${g.name}${lbl ? "{"+lbl+"}" : ""} ${g.value}`);
    }
    for (const c of this.counters.values()) {
      const lbl = Object.entries(c.labels).map(([k,v]) => `${k}="${v}"`).join(",");
      lines.push(`# TYPE ${c.name} counter`);
      lines.push(`${c.name}_total${lbl ? "{"+lbl+"}" : ""} ${c.value}`);
    }
    return lines.join("\n") + "\n";
  }
}

export function nodeMetrics(node) {
  const r = new MetricsRegistry();
  r.setGauge("snn_block_height", node.tip?.height ?? 0);
  r.setGauge("snn_mempool_size", node.evmMempool?.size ?? node.mempool?.size ?? 0);
  r.setGauge("snn_peer_count", (node.peers?.size ?? node.peerCount ?? 0));
  r.setGauge("snn_last_block_age_seconds", node.tip?.timestamp ? Math.max(0, (Date.now() - node.tip.timestamp)/1000) : 0);
  r.setGauge("snn_consensus_round", node.round ?? 0);
  r.incCounter("snn_admission_errors", node.admissionErrors ?? 0);
  return r;
}
