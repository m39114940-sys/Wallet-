// TLS 1.3 mutual-authentication transport for the external signer witness.
// Client identity is derived only from the verified TLS peer certificate.
import https from "node:https";
import { peerFingerprintOf, TLS_VERSION_OPTIONS } from "./tls.js";
import { parseJsonWithoutDuplicateKeys } from "./strict-json.js";

const MAX_REQUEST_BYTES = 16 * 1024;
const MAX_RESPONSE_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 3000;
const MAX_CONNECTIONS = 64;
const MAX_HEADER_SIZE = 8 * 1024;
const MAX_HEADERS_COUNT = 24;
const MAX_REQUESTS_PER_SOCKET = 20;
const ROUTES = new Map([
  ["/v1/witness/read", "read"],
  ["/v1/witness/enroll", "enroll"],
  ["/v1/witness/advance", "advance"],
  ["/v1/witness/update-digest", "updateDigest"],
  ["/v1/authority/state", "authorityState"],
]);

function sendJson(res, statusCode, value) {
  if (res.destroyed || res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(value));
  if (body.length > MAX_RESPONSE_BYTES) {
    res.writeHead(500, { "content-type": "application/json", "content-length": "2", connection: "close" });
    res.end("{}");
    return;
  }
  res.writeHead(statusCode, {
    "content-type": "application/json",
    "content-length": String(body.length),
    "cache-control": "no-store",
    connection: "close",
  });
  res.end(body);
}

function errorStatus(error) {
  switch (error?.code) {
    case "WITNESS_UNAUTHORIZED":
    case "WITNESS_AUTHORITY_UNAUTHORIZED": return 403;
    case "WITNESS_IDENTITY_INVALID":
    case "WITNESS_ENROLLMENT_INVALID":
    case "WITNESS_ADVANCE_INVALID":
    case "WITNESS_DIGEST_UPDATE_INVALID":
    case "WITNESS_AUTHORITY_STATE_REQUEST_INVALID": return 400;
    case "WITNESS_OWNER_MISMATCH":
    case "WITNESS_ALREADY_ENROLLED":
    case "WITNESS_CAS_CONFLICT":
    case "WITNESS_REVOKED":
    case "WITNESS_DIGEST_UPDATE_PENDING":
    case "WITNESS_DIGEST_UPDATE_NOT_ALLOWED": return 409;
    case "WITNESS_UNENROLLED": return 404;
    default: return 503;
  }
}

export function createSignerWitnessHttpsServer({
  service,
  key,
  cert,
  clientCa,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxRequestBytes = MAX_REQUEST_BYTES,
}) {
  if (!service || !["read", "enroll", "advance", "updateDigest", "authorityState"].some((name) => typeof service[name] === "function")) {
    throw new TypeError("at least one supported signer or authority witness service method is required");
  }
  if (typeof key !== "string" || !key || typeof cert !== "string" || !cert ||
      !(typeof clientCa === "string" && clientCa.length > 0) &&
      !(Array.isArray(clientCa) && clientCa.length > 0 &&
        clientCa.every((pem) => typeof pem === "string" && pem.length > 0))) {
    throw new TypeError("server TLS key, certificate, and explicit client CA trust anchors are required");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
    throw new TypeError("timeoutMs must be between 1 and 60000");
  }
  if (!Number.isSafeInteger(maxRequestBytes) || maxRequestBytes < 1 || maxRequestBytes > MAX_REQUEST_BYTES) {
    throw new TypeError("maxRequestBytes must be between 1 and 16384");
  }

  const server = https.createServer({
    key,
    cert,
    ...TLS_VERSION_OPTIONS,
    requestCert: true,
    ca: clientCa,
    rejectUnauthorized: true,
    minVersion: "TLSv1.3",
    maxVersion: "TLSv1.3",
    maxHeaderSize: MAX_HEADER_SIZE,
  }, (req, res) => {
    if (!req.socket?.encrypted || req.socket.getProtocol?.() !== "TLSv1.3" || req.socket.authorized !== true) {
      req.resume();
      sendJson(res, 400, { error: "TLS_CLIENT_AUTH_REQUIRED" });
      return;
    }
    const method = ROUTES.get(req.url);
    if (req.method !== "POST" || !method || typeof service[method] !== "function") {
      req.resume();
      sendJson(res, 404, { error: "NOT_FOUND" });
      return;
    }
    const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
    if (contentType !== "application/json") {
      req.resume();
      sendJson(res, 415, { error: "CONTENT_TYPE_REQUIRED" });
      return;
    }
    const declaredLength = req.headers["content-length"];
    if (declaredLength !== undefined &&
        (!/^(0|[1-9][0-9]*)$/.test(declaredLength) ||
         !Number.isSafeInteger(Number(declaredLength)) ||
         Number(declaredLength) > maxRequestBytes)) {
      req.resume();
      sendJson(res, 413, { error: "REQUEST_TOO_LARGE" });
      return;
    }

    let size = 0;
    const chunks = [];
    let settled = false;
    const rejectRequest = (status, code) => {
      if (settled) return;
      settled = true;
      req.resume();
      sendJson(res, status, { error: code });
    };
    req.setTimeout(timeoutMs, () => rejectRequest(408, "REQUEST_TIMEOUT"));
    res.setTimeout(timeoutMs, () => {
      if (!res.writableEnded) res.destroy();
    });
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxRequestBytes) {
        rejectRequest(413, "REQUEST_TOO_LARGE");
        return;
      }
      chunks.push(chunk);
    });
    req.on("aborted", () => { settled = true; });
    req.on("error", () => { settled = true; });
    req.on("end", async () => {
      if (settled) return;
      settled = true;
      let request;
      try {
        request = parseJsonWithoutDuplicateKeys(Buffer.concat(chunks, size).toString("utf8"));
      } catch {
        sendJson(res, 400, { error: "BAD_JSON" });
        return;
      }
      try {
        const result = await service[method]({
          clientFingerprint: peerFingerprintOf(req.socket),
          request,
        });
        sendJson(res, 200, result);
      } catch (error) {
        sendJson(res, errorStatus(error), { error: error?.code ?? "WITNESS_UNAVAILABLE" });
      }
    });
  });

  server.headersTimeout = timeoutMs;
  server.requestTimeout = timeoutMs;
  server.keepAliveTimeout = 1000;
  server.maxConnections = MAX_CONNECTIONS;
  server.maxHeadersCount = MAX_HEADERS_COUNT;
  server.maxRequestsPerSocket = MAX_REQUESTS_PER_SOCKET;
  server.on("clientError", (_error, socket) => {
    if (!socket.destroyed) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  });
  return server;
}
