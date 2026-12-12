// Public wallet/mobile API. Deliberately separate from the node-to-node mTLS peer listener.
// The caller must provide a server-authenticated TLS identity (normally a publicly trusted cert).
// This server never authenticates clients as peers and exposes no consensus/administrative routes.

import https from "node:https";
import { ChainError } from "../chain/core.js";
import { LedgerError, isValidAddress } from "../js/ledger.js";
import { parseJsonWithoutDuplicateKeys } from "./strict-json.js";

const MAX_BODY_BYTES = 64 * 1024;
const MAX_ADDRESS_LENGTH = 128;
const MAX_BUCKETS = 10_000;
const REQUEST_TIMEOUT_MS = 10_000;
const HEADERS_TIMEOUT_MS = 5_000;

function json(res, status, value, corsHeaders = {}) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-length": Buffer.byteLength(body),
    ...corsHeaders,
  });
  res.end(body);
}

function createRateLimiter({ readPerMinute, submitPerMinute, maxBuckets = MAX_BUCKETS, now = () => Date.now() }) {
  if (![readPerMinute, submitPerMinute, maxBuckets].every(Number.isSafeInteger) ||
      readPerMinute < 1 || submitPerMinute < 1 || maxBuckets < 1) {
    throw new TypeError("invalid client API rate-limit configuration");
  }
  const buckets = new Map();
  let lastNow = 0;
  return (key, limit) => {
    const time = Math.max(lastNow, now());
    lastNow = time;
    let bucket = buckets.get(key);
    if (!bucket) {
      while (buckets.size >= maxBuckets) {
        const oldest = buckets.entries().next().value;
        if (!oldest || time - oldest[1].at < 60_000) return false;
        buckets.delete(oldest[0]);
      }
      bucket = { tokens: limit, at: time };
    } else {
      bucket.tokens = Math.min(limit, bucket.tokens + ((time - bucket.at) * limit) / 60_000);
      bucket.at = time;
      buckets.delete(key);
    }
    if (bucket.tokens < 1) {
      buckets.set(key, bucket);
      return false;
    }
    bucket.tokens -= 1;
    buckets.set(key, bucket);
    return true;
  };
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      const error = new Error("request body exceeds the client API limit");
      error.status = 413;
      error.code = "BODY_TOO_LARGE";
      throw error;
    }
    chunks.push(chunk);
  }

  let source;
  try {
    source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
  } catch {
    const error = new Error("request body must contain valid UTF-8");
    error.status = 400;
    error.code = "INVALID_UTF8";
    throw error;
  }

  try {
    return parseJsonWithoutDuplicateKeys(source);
  } catch (cause) {
    const duplicate = cause?.code === "JSON_DUPLICATE_OBJECT_KEY";
    const error = new Error(duplicate
      ? "request body must not contain duplicate JSON object keys"
      : "request body must be valid JSON");
    error.status = 400;
    error.code = duplicate ? "DUPLICATE_JSON_KEY" : "BAD_JSON";
    throw error;
  }
}

function clientError(res, error, corsHeaders) {
  const typed = error instanceof ChainError || error instanceof LedgerError;
  const parserError = ["BODY_TOO_LARGE", "BAD_JSON", "INVALID_UTF8", "DUPLICATE_JSON_KEY"].includes(error?.code);
  const storageFault = error?.code === "STORAGE_FAULT";
  const status = storageFault ? 503 : parserError ? (error.status === 413 ? 413 : 400) : typed ? 400 : 500;
  json(res, status, {
    error: status === 500 ? "internal error" : storageFault ? "node storage is unavailable" : error.message,
    code: status === 500 ? "INTERNAL" : storageFault ? "STORAGE_FAULT" : (error.code ?? "REQUEST_REJECTED"),
  }, corsHeaders);
}

/**
 * Create an opt-in HTTPS API for wallet/mobile clients.
 *
 * tlsOptions must contain the public-facing server key/certificate. Do not pass the
 * node's mTLS peer listener options or expose this listener on the peer port.
 *
 * Allowed routes:
 *   GET  /client/v1/capabilities
 *   GET  /client/v1/status
 *   GET  /client/v1/balance?address=<SNN address>
 *   POST /client/v1/transactions  { "transaction": <already signed SNN tx> }
 *   GET  /client/v1/transactions/:txId
 *
 * No peer discovery, node identity, validator, Witness, signer, block submission,
 * arbitrary JSON-RPC, or filesystem routes are exposed.
 */
export function createClientApiServer(node, {
  tlsOptions,
  allowedOrigins = [],
  readPerMinute = 60,
  submitPerMinute = 10,
  maxBuckets = MAX_BUCKETS,
} = {}) {
  if (!node || typeof node.status !== "function" || typeof node.balance !== "function" ||
      typeof node.submitTx !== "function" || typeof node.run !== "function" ||
      typeof node.findSnnTransaction !== "function") {
    throw new TypeError("client API requires an initialized ChainNode-compatible instance");
  }
  if (!tlsOptions || typeof tlsOptions.key !== "string" || typeof tlsOptions.cert !== "string") {
    throw new TypeError("client API requires a separate HTTPS server key and certificate");
  }
  if (!Array.isArray(allowedOrigins) || allowedOrigins.some((origin) => {
    if (typeof origin !== "string") return true;
    try {
      const parsed = new URL(origin);
      return parsed.origin !== origin || parsed.protocol !== "https:";
    } catch { return true; }
  })) {
    throw new TypeError("allowedOrigins must contain exact HTTP(S) origins");
  }
  const origins = new Set(allowedOrigins);
  const allow = createRateLimiter({ readPerMinute, submitPerMinute, maxBuckets });

  const server = https.createServer(tlsOptions, async (req, res) => {
    let cors = {};
    try {
      const origin = req.headers.origin;
      if (origin !== undefined) {
        if (typeof origin !== "string" || !origins.has(origin)) {
          return json(res, 403, { error: "origin not allowed", code: "ORIGIN_DENIED" });
        }
        cors = {
          "access-control-allow-origin": origin,
          "vary": "Origin",
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": "content-type",
        };
      }
      if (req.method === "OPTIONS") {
        if (origin === undefined) return json(res, 405, { error: "method not allowed", code: "METHOD_NOT_ALLOWED" });
        res.writeHead(204, { ...cors, "content-length": "0", "cache-control": "no-store" });
        return res.end();
      }

      const url = new URL(req.url, "https://client-api.invalid");
      const path = url.pathname;
      const transactionStatusMatch = req.method === "GET" && /^\/client\/v1\/transactions\/([0-9a-f]{64})$/.exec(path);
      const readRoute = req.method === "GET" &&
        (["/client/v1/capabilities", "/client/v1/status", "/client/v1/balance"].includes(path) || Boolean(transactionStatusMatch));
      const submitRoute = req.method === "POST" && path === "/client/v1/transactions";
      if (!readRoute && !submitRoute) {
        return json(res, 404, { error: "not found", code: "NOT_FOUND" }, cors);
      }

      const remote = req.socket.remoteAddress ?? "unknown";
      const limit = submitRoute ? submitPerMinute : readPerMinute;
      if (!allow(`${submitRoute ? "submit" : "read"}:${remote}`, limit)) {
        return json(res, 429, { error: "rate limited", code: "RATE_LIMITED" }, cors);
      }

      if (readRoute && path === "/client/v1/capabilities") {
        return json(res, 200, {
          api: "snn-wallet-client",
          version: 1,
          chainId: node.genesis.chainId,
          capabilities: ["status", "snn-balance", "signed-snn-transaction-submit", "snn-transaction-status"],
          maxRequestBytes: MAX_BODY_BYTES,
          balanceAddressMaxLength: MAX_ADDRESS_LENGTH,
          finality: "gateway-reported; verify independently before treating as trustless",
        }, cors);
      }
      if (readRoute && path === "/client/v1/status") {
        const status = node.status();
        return json(res, 200, {
          chainId: status.chainId,
          height: status.height,
          tipHash: status.tipHash,
          observation: "gateway-reported",
        }, cors);
      }
      if (readRoute && path === "/client/v1/balance") {
        const address = url.searchParams.get("address");
        if (!isValidAddress(address) || address.length > MAX_ADDRESS_LENGTH) {
          return json(res, 400, { error: "a valid bounded address is required", code: "BAD_ADDRESS" }, cors);
        }
        const balance = node.balance(address);
        // The mempool shadow ledger contains confirmed state plus every accepted pending SNN transaction.
        // Expose its account view separately so clients can use the next pending nonce without mistaking it for finality.
        const pendingLedger = node.mempoolState?.ledger;
        const pending = pendingLedger && typeof pendingLedger.balanceOf === "function" &&
          typeof pendingLedger.nextNonce === "function"
          ? { units: pendingLedger.balanceOf(address).toString(), nonce: pendingLedger.nextNonce(address) }
          : { units: balance.units, nonce: balance.nonce };
        return json(res, 200, {
          ...balance,
          pendingUnits: pending.units,
          pendingNonce: pending.nonce,
          observation: "gateway-reported",
        }, cors);
      }
      if (transactionStatusMatch) {
        const requestedId = transactionStatusMatch[1];
        const pending = node.mempool instanceof Map ? node.mempool.get(requestedId) : undefined;
        if (pending) return json(res, 200, { txId: requestedId, status: "pending", observation: "gateway-reported" }, cors);
        const committed = node.findSnnTransaction(requestedId);
        if (committed) {
          const transaction = committed.transaction;
          return json(res, 200, { txId: requestedId, status: "confirmed", height: committed.height, blockHash: committed.blockHash, from: transaction.from, to: transaction.to, amount: String(transaction.amount), observation: "gateway-reported; confirmation depth is not finality" }, cors);
        }
        return json(res, 200, { txId: requestedId, status: "unknown", observation: "gateway-reported" }, cors);
      }
      if (submitRoute) {
        if (String(req.headers["content-type"] ?? "").split(";", 1)[0].trim().toLowerCase() !== "application/json") {
          return json(res, 415, { error: "application/json required", code: "CONTENT_TYPE_REQUIRED" }, cors);
        }
        const body = await readJson(req);
        if (body === null || typeof body !== "object" || Array.isArray(body) ||
            Object.keys(body).length !== 1 || !Object.hasOwn(body, "transaction") ||
            body.transaction === null || typeof body.transaction !== "object" || Array.isArray(body.transaction)) {
          return json(res, 400, { error: "body must contain only a signed transaction object", code: "BAD_TRANSACTION_REQUEST" }, cors);
        }
        const result = await node.run(() => node.submitTx(body.transaction));
        return json(res, 202, { ...result, finality: "pending; acceptance is not block confirmation" }, cors);
      }
    } catch (error) {
      if (!res.headersSent) clientError(res, error, cors);
      else res.destroy();
    }
  });

  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.maxHeadersCount = 50;
  server.maxRequestsPerSocket = 100;
  return server;
}
