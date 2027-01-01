// Piece 28 peer scale ceiling benchmark (manual / benchmark job, not a unit test).
// Runs a real ChainNode + HTTP admission server in a child process so memory and
// file-descriptor changes are measured on the server process only. Clients bind
// distinct 127/8 loopback source addresses to create many real peers (Linux).
// Prints real measured numbers and exits non-zero if a documented bound breaks.
import { spawn } from "node:child_process";
import { readdirSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ChainNode } from "../node/node.js";
import { createHttpServer } from "../node/chain-node.js";
import { createGenesisConfig } from "../chain/core.js";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";
import {
  P2P_ABUSE_LIMIT_DEFAULTS,
  P2P_ABUSE_LIMIT_BOUNDS,
} from "../node/p2p-abuse-limits.js";
import { VALIDATED_PROTOCOL_CONFIG } from "../node/protocol-config.js";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const CHILD_FLAG = "--child-peer-server";
const EASY_TARGET = "0000" + "f".repeat(60);
const DEFAULT_CEILING = P2P_ABUSE_LIMIT_DEFAULTS.maxConnectionsGlobal; // 512
const CONFIGURED_CEILING = 2048;
const PER_PEER_DEFAULT = P2P_ABUSE_LIMIT_DEFAULTS.maxConnectionsPerPeer; // 64
const QUEUE_STAGE_LIMITS = Object.freeze({ maxConcurrentRequests: 1, maxQueueLength: 16 });
const REUSED_REASON_CODES = Object.freeze([
  "P2P_PEER_CONNECTION_LIMIT",
  "P2P_GLOBAL_CONNECTION_LIMIT",
  "P2P_PEER_QUEUE_FULL",
  "P2P_QUEUE_FULL",
]);
const UNMEASURED = Object.freeze([
  "No real-internet latency, packet loss, NAT, or multi-region network paths",
  "No TLS/mTLS handshake cost (the benchmark server uses plain HTTP admission)",
  "No long-duration soak beyond the measured stage; no per-connection memory growth over hours",
  "No peer-to-peer gossip or block/tx payload processing while at the connection cap (idle connections plus one status request)",
  "No Windows or macOS multi-source measurement; distinct 127/8 loopback peers require Linux",
  "No benchmark of the production default configuration changed; overrides exist only in benchmark child processes",
]);

function round(value, digits = 2) {
  const m = 10 ** digits;
  return Math.round(value * m) / m;
}

function mb(bytes) {
  return round(bytes / 1024 / 1024, 2);
}

function ms(perfStart) {
  return round(performance.now() - perfStart, 3);
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function localAddressForPeer(index) {
  // 127.1.1.1 .. 127.1.250.1, then next third octet for more peers.
  const group = Math.floor(index / 250);
  const host = (index % 250) + 1;
  return `127.${group + 1}.${host}.1`;
}

async function runChildServer(configArg) {
  const config = JSON.parse(Buffer.from(configArg, "base64").toString("utf8"));
  const dir = mkdtempSync(join(tmpdir(), "snn-p28-peer-bench-"));
  const validator = await generateValidatorKey();
  const genesis = createGenesisConfig({
    chainId: `snn-p28-peer-bench-${config.label ?? "stage"}`,
    timestamp: 1_700_000_000_000,
    allocations: [],
    validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }],
    maxShareBps: 10_000,
    rules: "hybrid-v1",
    powTarget: EASY_TARGET,
    stateRootV1: true,
  });
  const node = new ChainNode({ dataDir: dir, genesis });
  await node.init();

  const rejectLogs = Object.create(null);
  node.log = (message) => {
    const match = /p2p-reject code=(\S+)/.exec(String(message));
    if (match) rejectLogs[match[1]] = (rejectLogs[match[1]] ?? 0) + 1;
  };

  // Benchmark-only hook: hold node.run() to fill the real server request queue
  // through normal HTTP routes. It is never part of production code.
  const originalRun = node.run.bind(node);
  let holding = false;
  const heldWaiters = [];
  let heldSent = false;
  node.run = (fn) => {
    if (!holding) return originalRun(fn);
    return new Promise((resolve, reject) => {
      heldWaiters.push(async () => {
        try { resolve(await originalRun(fn)); } catch (error) { reject(error); }
      });
      if (!heldSent) {
        heldSent = true;
        process.send?.({ type: "held" });
      }
    });
  };

  const server = createHttpServer(node, null, config.abuseLimits ?? {});
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); });
  });
  const port = server.address().port;

  const snapshot = async () => {
    if (typeof global.gc === "function") global.gc();
    await new Promise((resolve) => setImmediate(resolve));
    const memory = process.memoryUsage();
    let fds = null;
    try { fds = readdirSync("/proc/self/fd").length; } catch { /* non-Linux */ }
    return {
      memory,
      fds,
      rejectionLogs: { ...rejectLogs },
      abuse: server.p2pAbuseStats(),
      limits: server.p2pAbuseLimits,
    };
  };

  process.on("message", async (msg) => {
    if (msg === null || typeof msg !== "object") return;
    try {
      if (msg.cmd === "gcStats") {
        process.send({ id: msg.id, ok: true, result: await snapshot() });
      } else if (msg.cmd === "hold") {
        holding = true;
        heldSent = false;
        heldWaiters.length = 0;
        process.send({ id: msg.id, ok: true, result: { holding: true } });
      } else if (msg.cmd === "release") {
        holding = false;
        const waiters = heldWaiters.splice(0);
        for (const run of waiters) run();
        process.send({ id: msg.id, ok: true, result: { released: waiters.length } });
      } else if (msg.cmd === "shutdown") {
        process.send({ id: msg.id, ok: true, result: { closed: true } });
        await new Promise((resolve) => server.close(resolve));
        try { await node.close(); } catch { /* benchmark cleanup */ }
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* benchmark cleanup */ }
        process.exit(0);
      }
    } catch (error) {
      process.send({ id: msg.id, ok: false, error: error?.stack ?? String(error) });
    }
  });

  process.send?.({
    type: "ready",
    port,
    pid: process.pid,
    limits: server.p2pAbuseLimits,
  });
}

function startChild(config) {
  const arg = Buffer.from(JSON.stringify(config), "utf8").toString("base64");
  const child = spawn(process.execPath, ["--expose-gc", SCRIPT_PATH, CHILD_FLAG, arg], {
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  let nextId = 1;
  const pending = new Map();
  let heldResolve = null;
  let readyResolve = null;
  let readyReject = null;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  child.on("message", (msg) => {
    if (msg && msg.type === "ready") {
      readyResolve(msg);
      return;
    }
    if (msg && msg.type === "held") {
      heldResolve?.();
      heldResolve = null;
      return;
    }
    if (msg && typeof msg.id === "number" && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(new Error(msg.error));
    }
  });
  child.once("error", (error) => {
    readyReject(error);
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  });
  child.once("exit", (code, signal) => {
    const error = new Error(`benchmark child exited early (code=${code}, signal=${signal}): ${stderr.trim()}`);
    readyReject(error);
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  });
  const command = (cmd) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    child.send({ id, cmd });
  });
  const waitHeld = () => new Promise((resolve) => { heldResolve = resolve; });
  const stop = async () => {
    try { await command("shutdown"); } catch { /* force close below */ }
    await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* already gone */ } resolve(); }, 3000);
      child.once("exit", () => { clearTimeout(timer); resolve(); });
    });
  };
  return { child, ready, command, waitHeld, stop, stderr: () => stderr };
}

function connectAccepted(port, localAddress) {
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port, localAddress });
    socket.setNoDelay(true);
    const timer = setTimeout(() => { socket.destroy(); reject(new Error(`connect timeout for ${localAddress}`)); }, 15_000);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.removeListener("error", onError);
      resolve({ socket, latencyMs: performance.now() - started });
    });
    function onError(error) {
      clearTimeout(timer);
      reject(error);
    }
    socket.once("error", onError);
  });
}

function connectClosed(port, localAddress) {
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port, localAddress });
    let connected = false;
    let errorCode = null;
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`overflow connection was not closed for ${localAddress}`));
    }, 5000);
    socket.once("connect", () => { connected = true; });
    socket.on("error", (error) => { errorCode = error.code ?? String(error); });
    socket.once("close", () => {
      clearTimeout(timer);
      resolve({ latencyMs: performance.now() - started, connected, errorCode });
    });
  });
}

function httpRequest(port, localAddress, path = "/status", method = "GET", timeoutMs = 10_000) {
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port, localAddress });
    let raw = "";
    let connected = false;
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`HTTP ${method} ${path} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    socket.once("connect", () => {
      connected = true;
      socket.write(`${method} ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    });
    socket.on("data", (chunk) => { raw += chunk.toString("utf8"); });
    socket.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.once("close", () => {
      clearTimeout(timer);
      if (!connected) {
        reject(new Error(`HTTP ${method} ${path} closed before connect`));
        return;
      }
      const newline = raw.indexOf("\r\n");
      const statusLine = newline === -1 ? raw : raw.slice(0, newline);
      const status = Number(/^HTTP\/\d\.\d\s+(\d+)/.exec(statusLine)?.[1] ?? 0);
      const bodyStart = raw.indexOf("\r\n\r\n");
      const bodyText = bodyStart === -1 ? "" : raw.slice(bodyStart + 4);
      let body = null;
      try { body = JSON.parse(bodyText); } catch { body = bodyText; }
      resolve({ status, body, latencyMs: performance.now() - started });
    });
  });
}

async function waitFor(check, { timeoutMs = 15_000, intervalMs = 2, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`);
}

async function measureConnectionStage({ label, abuseLimits, expectedConnections, expectedSources }) {
  const child = startChild({ label, abuseLimits });
  try {
    const ready = await child.ready;
    const port = ready.port;
    const baseline = await child.command("gcStats");

    const sources = Array.from({ length: expectedSources }, (_, index) => localAddressForPeer(index));
    // Isolated admission probe: one connection at a time, measured before the
    // bulk wave so client event-loop queuing does not inflate admission latency.
    const isolatedLatencies = [];
    for (let i = 0; i < 32; i += 1) {
      const entry = await connectAccepted(port, sources[i % sources.length]);
      isolatedLatencies.push(entry.latencyMs);
      entry.socket.destroy();
    }
    await waitFor(async () => {
      const stats = await child.command("gcStats");
      return stats.abuse.connections.total === 0 ? stats : null;
    }, { label: `${label} isolated probe cleanup` });
    isolatedLatencies.sort((a, b) => a - b);

    const openPromises = [];
    const stageStarted = performance.now();
    for (let i = 0; i < expectedConnections; i += 1) {
      const source = sources[i % expectedSources];
      openPromises.push(connectAccepted(port, source));
    }
    const opened = await Promise.all(openPromises);
    const acceptSeconds = (performance.now() - stageStarted) / 1000;
    const latencies = opened.map((entry) => entry.latencyMs).sort((a, b) => a - b);
    const peak = await waitFor(async () => {
      const stats = await child.command("gcStats");
      return stats.abuse.connections.total === expectedConnections
        && stats.abuse.connections.peers === expectedSources ? stats : null;
    }, { label: `${label} accepted connection count` });

    const overflowSource = sources[0];
    const globalOverflowSource = localAddressForPeer(expectedSources);
    const peerOverflowStart = await connectClosed(port, overflowSource);
    const peerLog = await waitFor(async () => {
      const stats = await child.command("gcStats");
      return stats.rejectionLogs.P2P_PEER_CONNECTION_LIMIT ? stats : null;
    }, { label: `${label} peer limit reason code` });
    const globalOverflowStart = await connectClosed(port, globalOverflowSource);
    const globalLog = await waitFor(async () => {
      const stats = await child.command("gcStats");
      return stats.rejectionLogs.P2P_GLOBAL_CONNECTION_LIMIT ? stats : null;
    }, { label: `${label} global limit reason code` });
    const afterOverflow = await child.command("gcStats");

    if (afterOverflow.abuse.connections.total !== expectedConnections) {
      throw new Error(`${label}: overflow attempts changed connection total: ${afterOverflow.abuse.connections.total}`);
    }
    for (const [name, result] of [["peer", peerOverflowStart], ["global", globalOverflowStart]]) {
      if (!result.connected || (result.errorCode !== null && !["ECONNRESET", "EPIPE", "ECONNABORTED"].includes(result.errorCode))) {
        throw new Error(`${label}: ${name} overflow did not connect and close cleanly: ${JSON.stringify(result)}`);
      }
    }

    const rssPerConnection = (peak.memory.rss - baseline.memory.rss) / expectedConnections;
    const heapPerConnection = (peak.memory.heapUsed - baseline.memory.heapUsed) / expectedConnections;
    const externalPerConnection = (peak.memory.external - baseline.memory.external) / expectedConnections;
    const fdsPerConnection = peak.fds !== null && baseline.fds !== null
      ? (peak.fds - baseline.fds) / expectedConnections : null;

    const disconnectStarted = performance.now();
    for (const entry of opened) entry.socket.destroy();
    const afterDisconnect = await waitFor(async () => {
      const stats = await child.command("gcStats");
      return stats.abuse.connections.total === 0 && stats.abuse.connections.peers === 0 ? stats : null;
    }, { label: `${label} mass disconnect cleanup` });
    const disconnectMs = ms(disconnectStarted);
    const recovery = await httpRequest(port, sources[0], "/status");
    if (recovery.status !== 200) throw new Error(`${label}: recovery /status returned ${recovery.status}`);
    const afterRecovery = await child.command("gcStats");
    await waitFor(async () => {
      const stats = await child.command("gcStats");
      return stats.abuse.connections.total === 0 ? stats : null;
    }, { label: `${label} recovery socket close` });

    return {
      label,
      configuredLimits: ready.limits,
      acceptedConnectionsPeak: peak.abuse.connections.total,
      peerCountPeak: peak.abuse.connections.peers,
      acceptSeconds: round(acceptSeconds, 3),
      acceptConnectionsPerSecond: round(expectedConnections / acceptSeconds, 1),
      isolatedConnectAdmissionMs: {
        samples: isolatedLatencies.length,
        p50: round(percentile(isolatedLatencies, 50), 3),
        p95: round(percentile(isolatedLatencies, 95), 3),
        p99: round(percentile(isolatedLatencies, 99), 3),
        max: round(isolatedLatencies[isolatedLatencies.length - 1] ?? 0, 3),
      },
      bulkWaveClientConnectMs: {
        note: "includes parent-process connection setup and event-loop queuing for the whole wave",
        p50: round(percentile(latencies, 50), 3),
        p95: round(percentile(latencies, 95), 3),
        p99: round(percentile(latencies, 99), 3),
        max: round(latencies[latencies.length - 1] ?? 0, 3),
      },
      memory: {
        baselineRssMb: mb(baseline.memory.rss),
        peakRssMb: mb(peak.memory.rss),
        rssDeltaMb: mb(peak.memory.rss - baseline.memory.rss),
        rssBytesPerConnection: round(rssPerConnection, 1),
        heapUsedDeltaMb: mb(peak.memory.heapUsed - baseline.memory.heapUsed),
        heapBytesPerConnection: round(heapPerConnection, 1),
        externalDeltaMb: mb(peak.memory.external - baseline.memory.external),
        externalBytesPerConnection: round(externalPerConnection, 1),
        baselineFds: baseline.fds,
        peakFds: peak.fds,
        fdDelta: baseline.fds !== null && peak.fds !== null ? peak.fds - baseline.fds : null,
        fdsPerConnection: fdsPerConnection === null ? null : round(fdsPerConnection, 3),
        afterDisconnectRssMb: mb(afterDisconnect.memory.rss),
        afterDisconnectHeapUsedMb: mb(afterDisconnect.memory.heapUsed),
        afterRecoveryRssMb: mb(afterRecovery.memory.rss),
      },
      caps: {
        peerOverflow: {
          source: overflowSource,
          latencyMs: round(peerOverflowStart.latencyMs, 3),
          errorCode: peerOverflowStart.errorCode,
          reasonCode: "P2P_PEER_CONNECTION_LIMIT",
          logCount: peerLog.rejectionLogs.P2P_PEER_CONNECTION_LIMIT,
        },
        globalOverflow: {
          source: globalOverflowSource,
          latencyMs: round(globalOverflowStart.latencyMs, 3),
          errorCode: globalOverflowStart.errorCode,
          reasonCode: "P2P_GLOBAL_CONNECTION_LIMIT",
          logCount: globalLog.rejectionLogs.P2P_GLOBAL_CONNECTION_LIMIT,
        },
        connectionTotalAfterOverflow: afterOverflow.abuse.connections.total,
      },
      massDisconnect: {
        disconnectMs,
        connectionsAfter: afterDisconnect.abuse.connections.total,
        peersAfter: afterDisconnect.abuse.connections.peers,
        recoveryStatus: recovery.status,
        recoveryLatencyMs: round(recovery.latencyMs, 3),
      },
    };
  } finally {
    await child.stop();
  }
}

async function measureQueueStage() {
  const child = startChild({ label: "queue", abuseLimits: QUEUE_STAGE_LIMITS });
  try {
    const ready = await child.ready;
    const port = ready.port;
    const peerA = localAddressForPeer(500);
    const peerB = localAddressForPeer(501);
    const peerC = localAddressForPeer(502);
    await child.command("hold");
    const held = child.waitHeld();
    // Active request through the real HTTP admission path; it blocks inside node.run().
    const activePromise = httpRequest(port, peerA, "/tx-status?txId=" + "0".repeat(64));
    await held;
    const activeStats = await waitFor(async () => {
      const stats = await child.command("gcStats");
      return stats.abuse.queue.active === 1 && stats.abuse.queue.queued === 0 ? stats : null;
    }, { label: "queue active request" });

    const startedA = performance.now();
    const queuedA = [];
    for (let i = 0; i < 8; i += 1) {
      queuedA.push(httpRequest(port, peerA, "/tx-status?txId=" + "0".repeat(64)));
    }
    const fullPeerQueue = await waitFor(async () => {
      const stats = await child.command("gcStats");
      return stats.abuse.queue.queued === 8 ? stats : null;
    }, { label: "per-peer queue cap filled" });
    const peerOverflowStarted = performance.now();
    const peerOverflow = await httpRequest(port, peerA, "/tx-status?txId=" + "0".repeat(64));
    const peerRejectMs = round(performance.now() - peerOverflowStarted, 3);
    if (peerOverflow.status !== 503 || peerOverflow.body?.code !== "P2P_PEER_QUEUE_FULL") {
      throw new Error(`queue stage: peer overflow response unexpected: ${JSON.stringify(peerOverflow)}`);
    }

    const queuedB = [];
    for (let i = 0; i < 8; i += 1) {
      queuedB.push(httpRequest(port, peerB, "/tx-status?txId=" + "0".repeat(64)));
    }
    const fullGlobalQueue = await waitFor(async () => {
      const stats = await child.command("gcStats");
      return stats.abuse.queue.queued === 16 ? stats : null;
    }, { label: "global queue cap filled" });
    const globalOverflowStarted = performance.now();
    const globalOverflow = await httpRequest(port, peerC, "/tx-status?txId=" + "0".repeat(64));
    const globalRejectMs = round(performance.now() - globalOverflowStarted, 3);
    if (globalOverflow.status !== 503 || globalOverflow.body?.code !== "P2P_QUEUE_FULL") {
      throw new Error(`queue stage: global overflow response unexpected: ${JSON.stringify(globalOverflow)}`);
    }

    const capped = await child.command("gcStats");
    if (capped.abuse.queue.active !== 1 || capped.abuse.queue.queued !== 16 || capped.abuse.queue.rejected !== 2) {
      throw new Error(`queue stage: queue counters not bounded: ${JSON.stringify(capped.abuse.queue)}`);
    }
    const releaseStarted = performance.now();
    await child.command("release");
    const acceptedResponses = await Promise.all([activePromise, ...queuedA, ...queuedB]);
    const drainMs = round(performance.now() - releaseStarted, 3);
    for (const response of acceptedResponses) {
      if (response.status !== 200) throw new Error(`queue stage: accepted request failed: ${JSON.stringify(response)}`);
    }
    const drained = await waitFor(async () => {
      const stats = await child.command("gcStats");
      return stats.abuse.queue.active === 0 && stats.abuse.queue.queued === 0 ? stats : null;
    }, { label: "queue drain" });
    const recovery = await httpRequest(port, peerC, "/status");
    if (recovery.status !== 200) throw new Error(`queue stage: recovery /status returned ${recovery.status}`);

    return {
      configuredLimits: ready.limits,
      activeAtCap: fullGlobalQueue.abuse.queue.active,
      perPeerQueueCapObserved: fullPeerQueue.abuse.queue.queued,
      globalQueueCapObserved: fullGlobalQueue.abuse.queue.queued,
      queuePeakObserved: Math.max(fullPeerQueue.abuse.queue.queued, fullGlobalQueue.abuse.queue.queued, capped.abuse.queue.queued),
      rejectedTotal: capped.abuse.queue.rejected,
      acceptedRequests: acceptedResponses.length,
      perPeerOverflow: {
        status: peerOverflow.status,
        code: peerOverflow.body?.code,
        latencyMs: peerRejectMs,
        logCount: capped.rejectionLogs.P2P_PEER_QUEUE_FULL ?? 0,
      },
      globalOverflow: {
        status: globalOverflow.status,
        code: globalOverflow.body?.code,
        latencyMs: globalRejectMs,
        logCount: capped.rejectionLogs.P2P_QUEUE_FULL ?? 0,
      },
      queueAfterOverflow: {
        active: capped.abuse.queue.active,
        queued: capped.abuse.queue.queued,
        maxLength: capped.abuse.queue.maxLength,
        maxPerPeer: capped.abuse.queue.maxPerPeer,
      },
      fillMs: round(performance.now() - startedA, 3),
      drainMs,
      acceptedStatuses: [...new Set(acceptedResponses.map((response) => response.status))],
      recoveryStatus: recovery.status,
      recoveryLatencyMs: round(recovery.latencyMs, 3),
      queueAfterDrain: drained.abuse.queue,
      rejectionLogCounts: {
        P2P_PEER_QUEUE_FULL: drained.rejectionLogs.P2P_PEER_QUEUE_FULL ?? 0,
        P2P_QUEUE_FULL: drained.rejectionLogs.P2P_QUEUE_FULL ?? 0,
      },
    };
  } finally {
    await child.stop();
  }
}

async function runBenchmark() {
  if (process.platform !== "linux") {
    throw new Error("bench-peer-scale requires Linux distinct 127/8 loopback sources for multi-peer connection ceilings");
  }
  if (PER_PEER_DEFAULT <= 0 || CONFIGURED_CEILING > P2P_ABUSE_LIMIT_BOUNDS.maxConnectionsGlobal) {
    throw new Error("configured benchmark ceiling is outside the hard P2P abuse bounds");
  }
  const defaultStage = await measureConnectionStage({
    label: "default-512",
    abuseLimits: {},
    expectedConnections: DEFAULT_CEILING,
    expectedSources: DEFAULT_CEILING / PER_PEER_DEFAULT,
  });
  const configuredStage = await measureConnectionStage({
    label: "configured-2048",
    abuseLimits: { maxConnectionsGlobal: CONFIGURED_CEILING },
    expectedConnections: CONFIGURED_CEILING,
    expectedSources: CONFIGURED_CEILING / PER_PEER_DEFAULT,
  });
  const queueStage = await measureQueueStage();

  if (defaultStage.acceptedConnectionsPeak !== DEFAULT_CEILING) throw new Error("default ceiling mismatch");
  if (configuredStage.acceptedConnectionsPeak !== CONFIGURED_CEILING) throw new Error("configured ceiling mismatch");
  if (queueStage.queuePeakObserved > QUEUE_STAGE_LIMITS.maxQueueLength) throw new Error("queue grew beyond bound");

  const cpus = os.cpus();
  const summary = {
    benchmark: "piece28-peer-scale",
    measuredAt: new Date().toISOString(),
    environment: {
      node: process.version,
      platform: process.platform,
      kernel: os.release(),
      os: `\${os.type()} \${os.version()}`,
      arch: process.arch,
      cpuModel: cpus[0]?.model ?? "unknown",
      cpuCount: cpus.length,
      totalMemoryMb: mb(os.totalmem()),
      serverProcessMemory: "server child process only; client sockets are in the parent process",
      clientSourceAddressing: "distinct 127/8 loopback source IP per peer",
    },
    measured: {
      connectionsDefault: defaultStage,
      connectionsConfigured2048: configuredStage,
      queueCaps: queueStage,
    },
    limits: {
      productionDefaults: {
        maxConnectionsPerPeer: P2P_ABUSE_LIMIT_DEFAULTS.maxConnectionsPerPeer,
        maxConnectionsGlobal: P2P_ABUSE_LIMIT_DEFAULTS.maxConnectionsGlobal,
        maxQueueLength: P2P_ABUSE_LIMIT_DEFAULTS.maxQueueLength,
        maxConcurrentRequests: P2P_ABUSE_LIMIT_DEFAULTS.maxConcurrentRequests,
        maxOutstandingRequestsPerPeer: P2P_ABUSE_LIMIT_DEFAULTS.maxOutstandingRequestsPerPeer,
        maxOutstandingRequestsTotal: P2P_ABUSE_LIMIT_DEFAULTS.maxOutstandingRequestsTotal,
        maxQueuePerPeer: VALIDATED_PROTOCOL_CONFIG.p2p.maxQueuePerPeer,
      },
      hardBounds: {
        maxConnectionsPerPeer: P2P_ABUSE_LIMIT_BOUNDS.maxConnectionsPerPeer,
        maxConnectionsGlobal: P2P_ABUSE_LIMIT_BOUNDS.maxConnectionsGlobal,
        maxQueueLength: P2P_ABUSE_LIMIT_BOUNDS.maxQueueLength,
        maxConcurrentRequests: P2P_ABUSE_LIMIT_BOUNDS.maxConcurrentRequests,
        maxOutstandingRequestsPerPeer: P2P_ABUSE_LIMIT_BOUNDS.maxOutstandingRequestsPerPeer,
        maxOutstandingRequestsTotal: P2P_ABUSE_LIMIT_BOUNDS.maxOutstandingRequestsTotal,
      },
      benchmarkOnlyOverrides: {
        configured2048: { maxConnectionsGlobal: CONFIGURED_CEILING },
        queueStage: QUEUE_STAGE_LIMITS,
        note: "Overrides exist only in benchmark child processes; production defaults are unchanged.",
      },
    },
    reasonCodes: {
      new: [],
      reused: REUSED_REASON_CODES,
    },
    unmeasured: UNMEASURED,
  };
  process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
}

if (process.argv.includes(CHILD_FLAG)) {
  const index = process.argv.indexOf(CHILD_FLAG);
  const arg = process.argv[index + 1];
  try {
    await runChildServer(arg);
  } catch (error) {
    process.stderr.write((error?.stack ?? String(error)) + "\n");
    process.exit(1);
  }
} else {
  try {
    await runBenchmark();
  } catch (error) {
    process.stderr.write((error?.stack ?? String(error)) + "\n");
    process.exit(1);
  }
}
