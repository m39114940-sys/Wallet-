// B38: lightweight scale simulation. No real processes or network; measures
// in-process cost of creating N simulated peers/light clients and handling one
// message each through a simple admission/size gate.
export const B38_SCALE_SIZES = [100, 1000, 10000];

export async function runB38ScaleSimulation(options = {}) {
  const sizes = Array.isArray(options.sizes) && options.sizes.length > 0
    ? options.sizes
    : [...B38_SCALE_SIZES];
  const results = [];
  for (const n of sizes) {
    const cpuStart = process.cpuUsage();
    const memStart = process.memoryUsage();
    const started = process.hrtime.bigint();
    const peers = new Array(n);
    for (let i = 0; i < n; i++) {
      peers[i] = { id: i, inbox: [], lastSeen: 0, bytes: 0 };
    }
    // Simulate one round: each peer sends a small message to a central hub.
    let accepted = 0;
    let rejected = 0;
    const MAX_MSG = 4096;
    for (let i = 0; i < n; i++) {
      const size = 64 + (i % 32);
      if (size <= MAX_MSG) {
        peers[i].inbox.push({ from: i, size });
        peers[i].bytes += size;
        accepted += 1;
      } else {
        rejected += 1;
      }
    }
    // Simulate a simple rate-limit pass: drop every 1000th peer.
    let rateLimited = 0;
    for (let i = 0; i < n; i += 1000) {
      if (peers[i]) { peers[i].inbox.length = 0; rateLimited += 1; }
    }
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1_000_000;
    const cpu = process.cpuUsage(cpuStart);
    const memEnd = process.memoryUsage();
    results.push({
      nodeCount: n,
      elapsedMs,
      heapUsedBytes: memEnd.heapUsed,
      heapDeltaBytes: memEnd.heapUsed - memStart.heapUsed,
      rssBytes: memEnd.rss,
      cpuUserMs: cpu.user / 1000,
      cpuSystemMs: cpu.system / 1000,
      messagesSent: n,
      messagesAccepted: accepted,
      messagesRejected: rejected,
      rateLimited,
      throughputMsgPerSec: elapsedMs > 0 ? (n / (elapsedMs / 1000)) : n,
    });
    // cleanup
    peers.length = 0;
  }
  return { sizes, results };
}
