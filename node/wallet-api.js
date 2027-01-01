// Public wallet API: the small, read-mostly surface a browser wallet needs from a node.
//
// The peer interface (node.js createHttpServer) requires mutual TLS with validator pins, so a
// browser can never reach it. This server is separate and deliberately narrow:
//   GET  /wallet-api/v1/status                 chain id, height, tip and the per-transaction fee of the next block
//   GET  /wallet-api/v1/account?address=snn1…  confirmed balance and nonce, plus the next pending nonce
//   GET  /wallet-api/v1/history?address=snn1…  recent confirmed and pending native transfers of one address
//   POST /wallet-api/v1/tx                     submit one signed native transfer (same checks as /tx)
//
// It speaks plain HTTP and binds to loopback by default. Expose it only through a TLS reverse proxy
// on the same origin as the wallet page (see deploy/Caddyfile.example), so the wallet's
// Content-Security-Policy can stay at connect-src 'self' and no CORS headers are needed.
// It never accepts blocks, votes, evidence, peers or treasury withdrawals.
import { assertFeeBounds, feeBounds, FeeBoundsError } from "./fee-bounds.js";
import http from "node:http";
import { TextDecoder } from "node:util";
import { ADDRESS_PATTERN, LedgerError, formatAmount, parseAmount } from "../js/ledger.js";
import { ChainError, isWithdrawal, txId } from "../chain/core.js";
import { makeLimiter } from "./node.js";
import { SecurityPipeline } from "./security-pipeline.js";
import { consumeToken } from "./p2p-abuse-limits.js";
import { parseJsonWithoutDuplicateKeys } from "./strict-json.js";
import { VALIDATED_PROTOCOL_CONFIG } from "./protocol-config.js";

const WALLET_CFG = VALIDATED_PROTOCOL_CONFIG.walletApi;
export const WALLET_API_PREFIX = "/wallet-api/v1";
export const WALLET_API_MAX_BODY_BYTES = WALLET_CFG.maxBodyBytes;
export const WALLET_API_HISTORY_SCAN_BLOCKS = WALLET_CFG.historyScanBlocks;
export const WALLET_API_HISTORY_MAX = WALLET_CFG.historyMax;
const WALLET_API_HEADERS_TIMEOUT_MS = WALLET_CFG.headersTimeoutMs;
const WALLET_API_REQUEST_TIMEOUT_MS = WALLET_CFG.requestTimeoutMs;
const WALLET_API_KEEP_ALIVE_TIMEOUT_MS = WALLET_CFG.keepAliveTimeoutMs;
const WALLET_API_MAX_CONNECTIONS = WALLET_CFG.maxConnections;
const WALLET_API_MAX_HEADER_SIZE = WALLET_CFG.maxHeaderSize;
const WALLET_API_MAX_HEADERS_COUNT = WALLET_CFG.maxHeadersCount;
const WALLET_API_MAX_REQUESTS_PER_SOCKET = WALLET_CFG.maxRequestsPerSocket;
export const WALLET_API_ROUTE_LIMITS = WALLET_CFG.routes;

// B123: per-route token bucket keyed by the authenticated wallet session
// identity (address after address validation, or the signed transaction's from
// address), not by the raw remote IP. Two wallets behind the same 127.0.0.1
// proxy no longer share one bucket. A bounded bucket table fails closed.
export function createWalletSessionLimiter({ config = WALLET_CFG, now = Date.now } = {}) {
  const buckets = new Map();
  let rejected = 0;
  let lastNow = 0;
  return {
    allow(route, identity) {
      const routeCfg = config.routes[route];
      if (!routeCfg) return true;
      if (typeof identity !== "string" || identity.length === 0) identity = "anonymous";
      const key = `${route}|${identity}`;
      const t = Math.max(typeof now === "function" ? now() : Date.now(), lastNow);
      lastNow = t;
      let bucket = buckets.get(key);
      if (!bucket) {
        while (buckets.size >= config.maxRateBuckets) {
          const oldest = buckets.entries().next().value;
          if (!oldest || t - oldest[1].at <= 60_000) {
            rejected += 1;
            return false;
          }
          buckets.delete(oldest[0]);
        }
        bucket = { tokens: routeCfg.burst, at: t };
      } else {
        bucket.tokens = Math.min(routeCfg.burst, bucket.tokens + ((t - bucket.at) * routeCfg.ratePerSec) / 1000);
        bucket.at = t;
        buckets.delete(key);
      }
      if (bucket.tokens < 1) {
        buckets.set(key, bucket);
        rejected += 1;
        return false;
      }
      bucket.tokens -= 1;
      buckets.set(key, bucket);
      return true;
    },
    stats() { return { buckets: buckets.size, rejected, maxRateBuckets: config.maxRateBuckets }; },
  };
}
const TX_FIELDS = ["chainId", "from", "to", "amount", "nonce", "publicKey", "signature"];

class WalletApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function send(res, status, body) {
  // A client may disconnect while a request is being parsed or validated. Do not try to write
  // an error response to a socket that has already gone away.
  if (res.destroyed || res.writableEnded) return;
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(text);
}

function addressParam(url) {
  const address = url.searchParams.get("address");
  if (typeof address !== "string" || !ADDRESS_PATTERN.test(address)) {
    throw new WalletApiError(400, "BAD_ADDRESS", "عنوان المحفظة غير صالح.");
  }
  return address;
}

async function readTxBody(req) {
  // Browsers can send text/plain cross-site without a preflight; requiring JSON keeps this endpoint
  // reachable only by same-origin pages and non-browser clients.
  const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") throw new WalletApiError(415, "BAD_CONTENT_TYPE", "يجب إرسال المعاملة بصيغة JSON.");
  const declared = Number(req.headers["content-length"] ?? 0);
  if (declared > WALLET_API_MAX_BODY_BYTES) throw new WalletApiError(413, "TOO_LARGE", "الطلب أكبر من الحد المسموح.");
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > WALLET_API_MAX_BODY_BYTES) throw new WalletApiError(413, "TOO_LARGE", "الطلب أكبر من الحد المسموح.");
    chunks.push(chunk);
  }
  let body;
  try {
    // Buffer.toString("utf8") silently replaces malformed byte sequences with U+FFFD.
    // Reject invalid UTF-8 before JSON parsing so distinct wire encodings cannot be
    // silently normalized into an accepted transaction payload, then refuse duplicate keys.
    const jsonText = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
    body = parseJsonWithoutDuplicateKeys(jsonText);
  } catch {
    throw new WalletApiError(400, "BAD_JSON", "الطلب ليس JSON صالحاً.");
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new WalletApiError(400, "BAD_TX", "المعاملة غير صالحة.");
  }
  // Exactly the fields of a native transfer: no withdrawal type, no extra keys.
  const keys = Object.keys(body).sort();
  if (keys.join("|") !== [...TX_FIELDS].sort().join("|")) {
    throw new WalletApiError(400, "BAD_TX", "حقول المعاملة غير صحيحة.");
  }
  return body;
}

function historyEntry(tx, height, status) {
  return {
    txId: txId(tx),
    from: tx.from,
    to: tx.to,
    amount: formatAmount(parseAmount(tx.amount)),
    nonce: tx.nonce,
    height,
    status,
  };
}

export function walletStatus(node) {
  const status = node.status();
  return {
    chainId: status.chainId,
    height: status.height,
    tipHash: status.tipHash,
    // Integer micro-SNN charged per transaction by the next block (zero without economics).
    feeUnits: node.nextFee().toString(),
    // B124: the fee bounds the node enforces on submission.
    feeBounds: feeBounds(),
  };
}

export function walletAccount(node, address) {
  const confirmed = node.balance(address);
  // A pending cache can be transiently absent or stale while a chain mutation is being
  // published. Never report a pending nonce below the confirmed nonce in that case.
  const cacheCurrent = node.mempoolState !== null && node.mempoolStateHeight === node.tip.height;
  const pendingNonce = cacheCurrent ? node.mempoolState.ledger.nextNonce(address) : confirmed.nonce;
  return { address, units: confirmed.units, nonce: confirmed.nonce, pendingNonce: Math.max(pendingNonce, confirmed.nonce) };
}

// Newest first. Scans a bounded window of recent blocks so one request has a fixed upper cost.
export function walletHistory(node, address, limit = WALLET_API_HISTORY_MAX) {
  node.assertStorageHealthy();
  const max = Math.max(1, Math.min(Number.isInteger(limit) ? limit : WALLET_API_HISTORY_MAX, WALLET_API_HISTORY_MAX));
  const out = [];
  for (const tx of node.mempool.values()) {
    if (out.length >= max) break;
    if (!isWithdrawal(tx) && (tx.from === address || tx.to === address)) out.push(historyEntry(tx, null, "pending"));
  }
  const lowest = Math.max(0, node.blocks.length - WALLET_API_HISTORY_SCAN_BLOCKS);
  for (let i = node.blocks.length - 1; i >= lowest && out.length < max; i--) {
    const block = node.blocks[i];
    const txs = Array.isArray(block?.txs) ? block.txs : [];
    for (let j = txs.length - 1; j >= 0 && out.length < max; j--) {
      const tx = txs[j];
      if (!isWithdrawal(tx) && (tx.from === address || tx.to === address)) out.push(historyEntry(tx, block.height, "confirmed"));
    }
  }
  return { address, scannedFrom: lowest, transactions: out };
}

export function createWalletApiServer(node, {
  limiter = makeLimiter({ maxBuckets: 1 }),
  sessionLimiter = createWalletSessionLimiter(),
} = {}) {
  const pipeline = new SecurityPipeline({
    name: "wallet-api",
    now: () => Date.now(),
    limits: { maxMessageBytes: WALLET_API_MAX_BODY_BYTES },
    reputation: node?.peerReputation ?? null,
  });
  const checkSession = (route, identity) => {
    if (!sessionLimiter || typeof sessionLimiter.allow !== "function") return;
    if (!sessionLimiter.allow(route, identity)) {
      throw new WalletApiError(429, "WALLET_SESSION_RATE_LIMITED", "طلبات كثيرة لهذه الجلسة، حاول بعد قليل.");
    }
  };
  // Bound connection and HTTP parser resources independently of the application-level body
  // limit/rate limiter. This listener is public behind a reverse proxy, so slow headers/bodies
  // and idle keep-alive sockets must not occupy unbounded resources.
  const server = http.createServer({
    headersTimeout: WALLET_API_HEADERS_TIMEOUT_MS,
    requestTimeout: WALLET_API_REQUEST_TIMEOUT_MS,
    keepAliveTimeout: WALLET_API_KEEP_ALIVE_TIMEOUT_MS,
    maxHeaderSize: WALLET_API_MAX_HEADER_SIZE,
  }, async (req, res) => {
    try {
      // A global cap still protects the listener independently of per-session budgets.
      // Behind a reverse proxy every request has the proxy's address, so this bucket
      // caps the total work the listener can cause. Routed through the unified pipeline.
      try {
        await pipeline.run({
          size: Number(req.headers["content-length"] ?? 0),
          sizeLimit: WALLET_API_MAX_BODY_BYTES,
          rateChecks: [{ allow: () => limiter("wallet-api"), code: "RATE_LIMITED" }],
          peerId: "wallet-api",
        }, async () => {});
      } catch (err) {
        if (err?.code === "P2P_MESSAGE_TOO_LARGE") throw new WalletApiError(413, "TOO_LARGE", "الطلب أكبر من الحد المسموح.");
        if (err?.code === "RATE_LIMITED") throw new WalletApiError(429, "RATE_LIMITED", "طلبات كثيرة، حاول بعد قليل.");
        throw err;
      }
      const url = new URL(req.url, "http://localhost");
      const path = url.pathname;
      if (!path.startsWith(`${WALLET_API_PREFIX}/`)) throw new WalletApiError(404, "NOT_FOUND", "غير موجود.");
      const route = path.slice(WALLET_API_PREFIX.length);

      if (route === "/status") {
        if (req.method !== "GET") throw new WalletApiError(405, "METHOD_NOT_ALLOWED", "الطريقة غير مسموحة.");
        const headerSession = req.headers["x-snn-wallet-session"];
        const session = typeof headerSession === "string" && ADDRESS_PATTERN.test(headerSession) ? headerSession : "anonymous";
        checkSession(route, session);
        return send(res, 200, walletStatus(node));
      }
      if (route === "/account") {
        if (req.method !== "GET") throw new WalletApiError(405, "METHOD_NOT_ALLOWED", "الطريقة غير مسموحة.");
        const address = addressParam(url);
        checkSession(route, address);
        return send(res, 200, walletAccount(node, address));
      }
      if (route === "/history") {
        if (req.method !== "GET") throw new WalletApiError(405, "METHOD_NOT_ALLOWED", "الطريقة غير مسموحة.");
        const address = addressParam(url);
        checkSession(route, address);
        const limit = Number(url.searchParams.get("limit") ?? WALLET_API_HISTORY_MAX);
        return send(res, 200, walletHistory(node, address, limit));
      }
      if (route === "/tx") {
        if (req.method !== "POST") throw new WalletApiError(405, "METHOD_NOT_ALLOWED", "الطريقة غير مسموحة.");
        const tx = await readTxBody(req);
        const session = typeof tx.from === "string" && ADDRESS_PATTERN.test(tx.from) ? tx.from : "anonymous";
        checkSession(route, session);
        // B124: refuse to submit when the chain fee is outside the protocol
        // bounds, so a misconfigured node fails closed instead of charging it.
        assertFeeBounds(node.nextFee());
        return send(res, 200, await node.run(() => node.submitTx(tx)));
      }
      throw new WalletApiError(404, "NOT_FOUND", "غير موجود.");
    } catch (err) {
      if (err instanceof WalletApiError) return send(res, err.status, { error: err.message, code: err.code });
      if (err instanceof FeeBoundsError) return send(res, 400, { error: err.message, code: err.code });
      if (err?.code === "STORAGE_FAULT") return send(res, 503, { error: "العقدة غير متاحة مؤقتاً.", code: "UNAVAILABLE" });
      if (err instanceof LedgerError || err instanceof ChainError) return send(res, 400, { error: err.message, code: err.code });
      return send(res, 500, { error: "internal error", code: "INTERNAL" });
    }
  });
  server.maxConnections = WALLET_API_MAX_CONNECTIONS;
  server.maxHeadersCount = WALLET_API_MAX_HEADERS_COUNT;
  // This is a Server property (not a createServer() constructor option).
  server.maxRequestsPerSocket = WALLET_API_MAX_REQUESTS_PER_SOCKET;
  server.on("clientError", (_err, socket) => {
    if (!socket.destroyed) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  });
  server.securityPipeline = pipeline;
  server.securityPipelineReport = () => pipeline.report();
  server.walletApiStats = () => ({
    sessionLimiter: typeof sessionLimiter?.stats === "function" ? sessionLimiter.stats() : null,
    maxSessions: WALLET_CFG.maxSessions,
    securityPipeline: pipeline.report(),
  });
  return server;
}
