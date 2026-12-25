// TLS identities and pinned peer requests. Runtime uses only node:https and node:crypto.
// Trust model: a connection to a peer is accepted only if the SHA-256 of the peer certificate's
// public key is one of the validator fingerprints recorded in the genesis configuration.
// The check runs right after the handshake, before any request body is sent.
// Message signatures still bind every vote, proposal and block to a validator key.

import https from "node:https";
import { X509Certificate, createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainError } from "../chain/core.js";
import { withPeerListSource } from "./peerbook.js";
import { digestAdmissionPayloadBytes } from "./p2p-admission-payload.js";
import { admissionPurposeForPath, isSessionAdmissionPath } from "./p2p-network-paths.js";
import { solveAdmissionChallenge } from "./p2p-admission-solver.js";
import { ADMISSION_CHALLENGE_HEADER, ADMISSION_SOLUTION_HEADER } from "./p2p-request-admission.js";

const MAX_RESPONSE_BYTES = 8_000_000;
const peerAgents = new Map();

// Keep one TLS session pool per peer endpoint and client identity. The pin is
// still checked for every request, including reused sockets.
function peerAgentFor(url, identity, pins) {
  const target = new URL(url);
  const identityKey = identity?.cert ? createHash("sha256").update(identity.cert).digest("hex") : "anonymous";
  const pinsKey = pins ? createHash("sha256").update([...pins].sort().join(",")).digest("hex") : "nopins";
  const key = `${target.protocol}//${target.host}|${identityKey}|${pinsKey}`;
  let agent = peerAgents.get(key);
  if (!agent) {
    // Disable TLS session resumption: every new socket must present the peer
    // certificate so the explicit SPKI pin check runs on each connection.
    agent = new https.Agent({ keepAlive: true, maxSockets: 4, maxFreeSockets: 4, maxCachedSessions: 0 });
    peerAgents.set(key, agent);
  }
  return agent;
}

// Both sides of every validator connection use TLS 1.3 only.
export const TLS_VERSION_OPTIONS = { minVersion: "TLSv1.3", maxVersion: "TLSv1.3" };

// Fingerprint = SHA-256 of the DER-encoded SubjectPublicKeyInfo. Matches `openssl pkey -pubin -outform DER`.
export function fingerprintOfCertificate(certificate) {
  const spki = certificate.publicKey.export({ type: "spki", format: "der" });
  return createHash("sha256").update(spki).digest("hex");
}

export const fingerprintOfPem = (pem) => fingerprintOfCertificate(new X509Certificate(pem));

// Creates a self-signed Ed25519 certificate with OpenSSL. This runs at setup time, not while the node runs.
export function createTlsIdentity(commonName) {
  if (!/^[a-z0-9-]{1,40}$/.test(commonName)) throw new Error("اسم الشهادة غير صالح.");
  const dir = mkdtempSync(join(tmpdir(), "snn-tls-"));
  try {
    execFileSync(
      "openssl",
      ["req", "-x509", "-newkey", "ed25519", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"),
        "-days", "3650", "-subj", `/CN=${commonName}`],
      { stdio: "ignore" },
    );
    const key = readFileSync(join(dir, "k.pem"), "utf8");
    const cert = readFileSync(join(dir, "c.pem"), "utf8");
    return { key, cert, fingerprint: fingerprintOfPem(cert) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Fingerprint of the client certificate on a TLS socket, or null for plain sockets and anonymous clients.
export function peerFingerprintOf(socket) {
  const raw = socket.getPeerCertificate?.().raw;
  return raw ? fingerprintOfCertificate(new X509Certificate(raw)) : null;
}

// True only if the connected client presented a certificate whose fingerprint is pinned.
export function isPinnedSocket(socket, pins) {
  const raw = socket.getPeerCertificate?.().raw;
  if (!raw) return false;
  return pins.has(fingerprintOfCertificate(new X509Certificate(raw)));
}

// Sends one JSON request to a peer over HTTPS, pinned to `pins` (a Set of fingerprints).
// Resolves with { status, body }. Rejects with TLS_PIN_MISMATCH if the certificate is not pinned,
// and in that case no request bytes leave the process.
// identity: { key, cert } of this validator, presented as the client certificate (mutual TLS).
export function peerRequest(options) {
  // The shared per-peer connection pool serves the challenge request and the
  // proof-bearing request that follows it, avoiding a TLS handshake per message.
  return peerRequestInternal(options, true, peerAgentFor(options.url, options.identity, options.pins));
}

async function peerRequestInternal({
  url, method = "GET", path, body, rawBody, headers = {}, pins, identity = null, timeoutMs = 3000,
}, allowAdmissionRetry, agent = null) {
  const target = new URL(path, url);
  if (target.protocol !== "https:") {
    return Promise.reject(new ChainError("INSECURE_PEER", "النظير يجب أن يُخدم عبر https."));
  }
  if (body !== undefined && rawBody !== undefined) {
    return Promise.reject(new ChainError("AMBIGUOUS_REQUEST_BODY", "حدد body أو rawBody وليس كليهما."));
  }
  if (rawBody !== undefined && typeof rawBody !== "string" && !Buffer.isBuffer(rawBody) && !(rawBody instanceof Uint8Array)) {
    return Promise.reject(new ChainError("RAW_BODY_INVALID", "بايتات الطلب الخام يجب أن تكون نصاً أو Buffer."));
  }
  // rawBody is transmitted byte-for-byte. Callers that hash a payload must pass
  // the exact serialized bytes here and must not serialize the object again.
  const payload = rawBody !== undefined
    ? (Buffer.isBuffer(rawBody) ? Buffer.from(rawBody) : Buffer.from(rawBody))
    : (body === undefined ? null : JSON.stringify(body));

  const send = (requestHeaders) => new Promise((resolve, reject) => {
    const sendHeaders = { ...requestHeaders };
    if (payload !== null) {
      const hasContentType = Object.keys(sendHeaders).some((key) => key.toLowerCase() === "content-type");
      if (!hasContentType) sendHeaders["content-type"] = "application/json";
      sendHeaders["content-length"] = Buffer.byteLength(payload);
    }
    // The peer SPKI fingerprint is checked on secureConnect before req.end sends any request bytes.
    const req = https.request(
      { // nosemgrep: problem-based-packs.insecure-transport.js-node.bypass-tls-verification.bypass-tls-verification
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method,
        headers: sendHeaders,
        agent: agent ?? false,
        ...TLS_VERSION_OPTIONS,
        ...(identity ? { key: identity.key, cert: identity.cert } : {}),
        // Verification is done by the pin below, not by a certificate authority.
        // CA verification is replaced by the explicit SPKI pin check above.
        rejectUnauthorized: false,
        timeout: timeoutMs,
      },
      (res) => {
        const peerFingerprint = res.socket ? peerFingerprintOf(res.socket) : null;
        let data = "";
        let dataBytes = 0;
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          dataBytes += Buffer.byteLength(chunk, "utf8");
          if (dataBytes > MAX_RESPONSE_BYTES) {
            req.destroy(new ChainError("TOO_LARGE", "استجابة النظير أكبر من الحد."));
            return;
          }
          data += chunk;
        });
        res.on("end", () => {
          try {
            const parsed = data ? JSON.parse(data) : null;
            if (target.pathname === "/peers" && Array.isArray(parsed?.peers)) {
              withPeerListSource(parsed.peers, url);
            }
            resolve({ status: res.statusCode, body: parsed, peerFingerprint });
          } catch {
            reject(new ChainError("BAD_JSON", "استجابة النظير ليست JSON صالحاً."));
          }
        });
        res.on("error", reject);
      },
    );

    const sendAfterPinCheck = (socket) => {
      const raw = socket.getPeerCertificate?.()?.raw;
      if (!raw) {
        req.destroy(new ChainError("TLS_PIN_MISMATCH", "شهادة النظير غير معتمدة."));
        return;
      }
      const fingerprint = fingerprintOfCertificate(new X509Certificate(raw));
      if (!pins || !pins.has(fingerprint)) {
        req.destroy(new ChainError("TLS_PIN_MISMATCH", "شهادة النظير غير معتمدة."));
        return;
      }
      req.end(payload ?? undefined); // the body is sent only after the pin matches
    };
    req.on("socket", (socket) => {
      if (!socket.connecting && socket.getPeerCertificate?.()?.raw) {
        sendAfterPinCheck(socket);
        return;
      }
      socket.once("secureConnect", () => sendAfterPinCheck(socket));
    });
    req.on("timeout", () => req.destroy(new ChainError("TIMEOUT", "انتهت مهلة النظير.")));
    req.on("error", reject);
  });

  const purpose = admissionPurposeForPath(target.pathname, method);
  const hasAdmissionHeader = Object.keys(headers).some(
    (key) => key.toLowerCase() === ADMISSION_CHALLENGE_HEADER,
  );
  const payloadBytes = payload !== null
    ? Buffer.from(payload)
    : Buffer.from(`${target.pathname}${target.search}`, "utf8");

  const obtainProofHeaders = async () => {
    try {
      const challenge = await peerRequestInternal({
        url,
        method: "POST",
        path: "/admission/challenge",
        body: {
          purpose,
          payloadDigest: digestAdmissionPayloadBytes(payloadBytes),
        },
        pins,
        identity,
        timeoutMs,
        headers: {},
      }, false, agent);
      if (challenge.status !== 200 || !challenge.body ||
          typeof challenge.body !== "object" || Array.isArray(challenge.body) ||
          !Number.isSafeInteger(challenge.body.difficultyBits) ||
          typeof challenge.body.challengeNonce !== "string") return null;
      const proof = await solveAdmissionChallenge(challenge.body);
      return {
        ...headers,
        [ADMISSION_CHALLENGE_HEADER]: Buffer.from(JSON.stringify(challenge.body), "utf8").toString("base64url"),
        [ADMISSION_SOLUTION_HEADER]: proof.solutionNonce,
      };
    } catch {
      // Peers that do not implement admission (legacy or test-embedded servers)
      // fall back to the ordinary request. A real covered node rejects it cleanly.
      return null;
    }
  };

  let requestHeaders = headers;
  // Session-admitted gossip routes and GET routes try the plain request first so a
  // connection that already paid admission is reused, and legacy peers answer once.
  // A covered node replies ADMISSION_PROOF_REQUIRED and the retry below proves it.
  const sessionRoute = isSessionAdmissionPath(target.pathname, method);
  if (allowAdmissionRetry && purpose !== null && !hasAdmissionHeader &&
      method !== "GET" && method !== "HEAD" && !sessionRoute) {
    const provenHeaders = await obtainProofHeaders();
    if (provenHeaders !== null) requestHeaders = provenHeaders;
  }
  const first = await send(requestHeaders);
  if (allowAdmissionRetry && purpose !== null && requestHeaders === headers &&
      first.status === 400 && first.body?.code === "ADMISSION_PROOF_REQUIRED") {
    const provenHeaders = await obtainProofHeaders();
    if (provenHeaders !== null) return send(provenHeaders);
  }
  return first;
}
