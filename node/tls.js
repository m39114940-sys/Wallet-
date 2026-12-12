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
import { parseJsonWithoutDuplicateKeys } from "./strict-json.js";

const MAX_RESPONSE_BYTES = 8_000_000;

// Both sides of every validator connection use TLS 1.3 only.
export const TLS_VERSION_OPTIONS = { minVersion: "TLSv1.3", maxVersion: "TLSv1.3" };

// Fingerprint = SHA-256 of the DER-encoded SubjectPublicKeyInfo. Matches `openssl pkey -pubin -outform DER`.
export function fingerprintOfCertificate(certificate) {
  const spki = certificate.publicKey.export({ type: "spki", format: "der" });
  return createHash("sha256").update(spki).digest("hex");
}

export const fingerprintOfPem = (pem) => fingerprintOfCertificate(new X509Certificate(pem));

// SPKI pinning identifies the expected key, but it does not enforce X.509 validity dates.
// Check the certificate's validity interval explicitly because peerRequest intentionally
// replaces CA-chain validation with a pinned self-managed validator identity.
export function isCertificateCurrentlyValid(certificate, now = Date.now()) {
  const validFrom = Date.parse(certificate?.validFrom);
  const validTo = Date.parse(certificate?.validTo);
  return Number.isFinite(validFrom) && Number.isFinite(validTo) &&
    Number.isFinite(now) && validFrom <= now && now <= validTo;
}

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
  if (!raw || !(pins instanceof Set)) return false;
  try {
    const certificate = new X509Certificate(raw);
    return isCertificateCurrentlyValid(certificate) &&
      pins.has(fingerprintOfCertificate(certificate));
  } catch {
    return false;
  }
}

// Sends one JSON request to a peer over HTTPS, pinned to `pins` (a Set of fingerprints).
// Resolves with { status, body }. Rejects with TLS_PIN_MISMATCH if the certificate is not pinned,
// and in that case no request bytes leave the process.
// identity: { key, cert } of this validator, presented as the client certificate (mutual TLS).
export function peerRequest({ url, method = "GET", path, body, headers = {}, pins, identity = null, timeoutMs = 3000 }) {
  if (!(pins instanceof Set)) {
    return Promise.reject(new ChainError("TLS_PINS_INVALID", "قائمة بصمات شهادات النظير غير صالحة."));
  }
  // Snapshot caller-owned trust input before the asynchronous TLS handshake.
  // Later mutation of the original Set must not change the decision for this request.
  const trustedPins = new Set(pins);
  if ([...trustedPins].some((pin) => typeof pin !== "string" || !/^[0-9a-f]{64}$/.test(pin))) {
    return Promise.reject(new ChainError("TLS_PINS_INVALID", "قائمة بصمات شهادات النظير غير صالحة."));
  }
  const target = new URL(path, url);
  if (target.protocol !== "https:") {
    return Promise.reject(new ChainError("INSECURE_PEER", "النظير يجب أن يُخدم عبر https."));
  }
  const payload = body === undefined ? null : JSON.stringify(body);
  const sendHeaders = { ...headers };
  if (payload !== null) {
    sendHeaders["content-type"] = "application/json";
    sendHeaders["content-length"] = Buffer.byteLength(payload);
  }

  return new Promise((resolve, reject) => {
    // The peer SPKI fingerprint is checked on secureConnect before req.end sends any request bytes.
    const req = https.request(
      { // nosemgrep: problem-based-packs.insecure-transport.js-node.bypass-tls-verification.bypass-tls-verification
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method,
        headers: sendHeaders,
        agent: false,
        ...TLS_VERSION_OPTIONS,
        ...(identity ? { key: identity.key, cert: identity.cert } : {}),
        // Verification is done by the pin below, not by a certificate authority.
        // CA verification is replaced by the explicit SPKI pin check above.
        rejectUnauthorized: false,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        let dataBytes = 0;
        res.on("data", (chunk) => {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          dataBytes += bytes.length;
          if (dataBytes > MAX_RESPONSE_BYTES) {
            req.destroy(new ChainError("TOO_LARGE", "استجابة النظير أكبر من الحد."));
            return;
          }
          chunks.push(bytes);
        });
        res.on("end", () => {
          let source;
          try {
            source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks, dataBytes));
          } catch {
            reject(new ChainError("INVALID_UTF8", "استجابة النظير ليست UTF-8 صالحاً."));
            return;
          }
          try {
            const parsed = source ? parseJsonWithoutDuplicateKeys(source) : null;
            resolve({ status: res.statusCode, body: parsed, peerFingerprint: peerFingerprintOf(res.socket) });
          } catch (error) {
            const duplicate = error?.code === "JSON_DUPLICATE_OBJECT_KEY";
            reject(new ChainError(
              duplicate ? "DUPLICATE_JSON_KEY" : "BAD_JSON",
              duplicate ? "استجابة النظير تحتوي مفاتيح JSON مكررة." : "استجابة النظير ليست JSON صالحاً.",
            ));
          }
        });
        // A peer that closes a response mid-frame must fail immediately; otherwise callers
        // can wait until the socket timeout while holding sync/handshake work open.
        res.on("aborted", () => reject(new ChainError("RESPONSE_ABORTED", "انقطع رد النظير قبل اكتماله.")));
        res.on("close", () => {
          if (!res.complete) reject(new ChainError("RESPONSE_ABORTED", "أغلق النظير الاتصال قبل اكتمال الرد."));
        });
        res.on("error", reject);
      },
    );

    req.on("socket", (socket) => {
      socket.on("secureConnect", () => {
        let certificate;
        try {
          const raw = socket.getPeerCertificate()?.raw;
          if (!raw) throw new Error("peer certificate missing");
          certificate = new X509Certificate(raw);
        } catch {
          req.destroy(new ChainError("TLS_CERT_INVALID", "شهادة النظير غير صالحة."));
          return;
        }
        if (!isCertificateCurrentlyValid(certificate)) {
          req.destroy(new ChainError("TLS_CERT_EXPIRED", "شهادة النظير خارج فترة الصلاحية."));
          return;
        }
        const fingerprint = fingerprintOfCertificate(certificate);
        if (!trustedPins.has(fingerprint)) {
          req.destroy(new ChainError("TLS_PIN_MISMATCH", "شهادة النظير غير معتمدة."));
          return;
        }
        req.end(payload ?? undefined); // body is sent only after validity and pin checks
      });
    });
    req.on("timeout", () => req.destroy(new ChainError("TIMEOUT", "انتهت مهلة النظير.")));
    req.on("error", reject);
  });
}
