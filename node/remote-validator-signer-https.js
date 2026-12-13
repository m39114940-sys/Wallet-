// TLS 1.3 mutual-authentication transport for the remote validator signer.
// Client identity is taken only from the completed TLS socket, never from HTTP headers.
import https from "node:https";
import { peerFingerprintOf, TLS_VERSION_OPTIONS } from "./tls.js";
import { parseJsonWithoutDuplicateKeys } from "./strict-json.js";

const MAX_REQUEST_BYTES = 16 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 3000;

function sendJson(res, statusCode, value) {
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
    case "SIGNER_CLIENT_UNAUTHORIZED": return 403;
    case "SIGNER_OVERLOADED": return 429;
    case "SIGNER_SERVICE_CLOSED": return 503;
    case "SIGNER_HISTORY_REQUEST_INVALID":
    case "SIGNER_ENVELOPE_INVALID":
    case "SIGNER_MESSAGE_MISMATCH":
    case "SIGNER_REQUEST_ID_MISMATCH": return 400;
    default: return 503;
  }
}

export function createRemoteValidatorSignerHttpsServer({
  service,
  key,
  cert,
  clientCa,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxRequestBytes = MAX_REQUEST_BYTES,
}) {
  if (!service || typeof service.sign !== "function") throw new TypeError("signer service is required");
  if (typeof key !== "string" || !key || typeof cert !== "string" || !cert ||
      !(typeof clientCa === "string" && clientCa.length > 0) &&
      !(Array.isArray(clientCa) && clientCa.length > 0 && clientCa.every((pem) => typeof pem === "string" && pem.length > 0))) {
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
    // Trust only the explicitly supplied validator certificate/CA set. The
    // service still applies the independent SPKI-to-validator authorization map.
    rejectUnauthorized: true,
    minVersion: "TLSv1.3",
    maxVersion: "TLSv1.3",
  }, async (req, res) => {
    // Reject non-TLS and untrusted peers before consuming/parsing request bodies.
    if (!req.socket?.encrypted || req.socket.getProtocol?.() !== "TLSv1.3") {
      req.resume();
      sendJson(res, 400, { error: "TLS_REQUIRED" });
      return;
    }
    const clientFingerprint = peerFingerprintOf(req.socket);
    if (!clientFingerprint || !service.isAuthorizedClient?.(clientFingerprint)) {
      req.resume();
      sendJson(res, 403, { error: "SIGNER_CLIENT_UNAUTHORIZED" });
      return;
    }
    if (req.method !== "POST" || !["/v1/sign", "/v1/history"].includes(req.url)) {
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
        const response = req.url === "/v1/history"
          ? service.history({ clientFingerprint, request })
          : await service.sign({ clientFingerprint, request });
        sendJson(res, 200, response);
      } catch (error) {
        sendJson(res, errorStatus(error), { error: error?.code ?? "SIGNER_BACKEND_FAILURE" });
      }
    });
  });

  server.headersTimeout = timeoutMs;
  server.requestTimeout = timeoutMs;
  server.keepAliveTimeout = 1000;
  server.maxHeadersCount = 32;
  return server;
}
