// HTTPS client adapter for the strict remote validator signer protocol.
// Returns the { publicKey, sign(message, { signal }) } interface consumed by Consensus.
import https from "node:https";
import { checkServerIdentity as verifyHostname } from "node:tls";
import { createHash, X509Certificate } from "node:crypto";
import { parseJsonWithoutDuplicateKeys } from "./strict-json.js";
import { createSignerRequest, validateSignerResponse } from "./validator-signer-protocol.js";
import { canonicalJson, verifyText } from "../chain/crypto.js";

const MAX_RESPONSE_BYTES = 4 * 1024;
const MAX_HISTORY_RESPONSE_BYTES = 1024 * 1024;
const HASH = /^[0-9a-f]{64}$/;

function signerFields(message, { chainId, validator }) {
  if (typeof message !== "string") throw new TypeError("signer message must be a string");
  const parts = message.split("|");
  if (parts[0] === "SNN-PROPOSAL-v1" && parts.length === 6) {
    const [, messageChain, height, round, polkaRound, targetHash] = parts;
    if (messageChain !== chainId) throw new Error("remote signer chain id mismatch");
    return {
      chainId, validator,
      height: Number(height), round: Number(round),
      operation: "proposal", polkaRound: Number(polkaRound), targetHash,
    };
  }
  if (parts[0] === "SNN-VOTE-v1" && parts.length === 6) {
    const [, messageChain, operation, height, round, targetHash] = parts;
    if (messageChain !== chainId) throw new Error("remote signer chain id mismatch");
    return { chainId, validator, height: Number(height), round: Number(round), operation, targetHash };
  }
  throw new Error("unsupported validator signing preimage");
}

function serverIdentityCheck(serverFingerprint) {
  if (serverFingerprint === undefined || serverFingerprint === null) return verifyHostname;
  if (typeof serverFingerprint !== "string" || !HASH.test(serverFingerprint)) {
    throw new TypeError("serverFingerprint must be a lowercase SHA-256 SPKI fingerprint");
  }
  return (hostname, certificate) => {
    const hostnameError = verifyHostname(hostname, certificate);
    if (hostnameError) return hostnameError;
    try {
      const x509 = new X509Certificate(certificate.raw);
      const spki = x509.publicKey.export({ type: "spki", format: "der" });
      const actual = createHash("sha256").update(spki).digest("hex");
      return actual === serverFingerprint ? undefined : new Error("remote signer server certificate pin mismatch");
    } catch {
      return new Error("remote signer server certificate is invalid");
    }
  };
}

export function createRemoteValidatorSignerClient({
  endpoint,
  chainId,
  validator,
  identity,
  ca,
  serverFingerprint = null,
  timeoutMs = 3000,
}) {
  let url;
  try { url = new URL(endpoint); } catch { throw new TypeError("remote signer endpoint must be a valid HTTPS origin"); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
      url.pathname !== "/" || !url.hostname) {
    throw new TypeError("remote signer endpoint must be an HTTPS origin without path, credentials, query, or fragment");
  }
  if (typeof chainId !== "string" || !chainId || typeof validator !== "string" || !HASH.test(validator)) {
    throw new TypeError("remote signer chainId and validator identity are required");
  }
  if (!identity || typeof identity.key !== "string" || !identity.key ||
      typeof identity.cert !== "string" || !identity.cert || !ca) {
    throw new TypeError("remote signer client identity and explicit server CA trust anchor are required");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
    throw new TypeError("timeoutMs must be between 1 and 60000");
  }
  const checkServerIdentity = serverIdentityCheck(serverFingerprint);

  return Object.freeze({
    publicKey: validator,
    async sign(message, { signal } = {}) {
      if (signal?.aborted) throw new Error("remote signer request aborted");
      const fields = signerFields(message, { chainId, validator });
      const request = createSignerRequest(fields);
      const payload = Buffer.from(JSON.stringify(request));
      const response = await new Promise((resolve, reject) => {
        let settled = false;
        const finish = (error, value) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          if (error) reject(error);
          else resolve(value);
        };
        const req = https.request({
          protocol: "https:",
          hostname: url.hostname,
          port: url.port || 443,
          path: "/v1/sign",
          method: "POST",
          key: identity.key,
          cert: identity.cert,
          ca,
          rejectUnauthorized: true,
          minVersion: "TLSv1.3",
          maxVersion: "TLSv1.3",
          checkServerIdentity,
          agent: false,
          timeout: timeoutMs,
          headers: {
            "content-type": "application/json",
            "content-length": String(payload.length),
            connection: "close",
          },
        }, (res) => {
          const chunks = [];
          let size = 0;
          res.on("data", (chunk) => {
            size += chunk.length;
            if (size > MAX_RESPONSE_BYTES) {
              req.destroy(new Error("remote signer response exceeds limit"));
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => {
            if (res.statusCode !== 200) {
              finish(new Error("remote signer request failed"));
              return;
            }
            try {
              finish(null, parseJsonWithoutDuplicateKeys(Buffer.concat(chunks, size).toString("utf8")));
            } catch {
              finish(new Error("remote signer returned invalid JSON"));
            }
          });
          res.on("error", (error) => finish(error));
        });
        const onAbort = () => req.destroy(new Error("remote signer request aborted"));
        signal?.addEventListener("abort", onAbort, { once: true });
        req.on("timeout", () => req.destroy(new Error("remote signer request timed out")));
        req.on("error", (error) => finish(error));
        req.end(payload);
      });
      const signature = validateSignerResponse(response, request);
      if (!(await verifyText(validator, message, signature))) {
        throw new Error("remote signer returned an invalid signature");
      }
      return signature;
    },
    async readHistory({ challenge, maxRecords = 128, signal } = {}) {
      if (signal?.aborted) throw new Error("remote signer history request aborted");
      if (typeof challenge !== "string" || !HASH.test(challenge) ||
          !Number.isSafeInteger(maxRecords) || maxRecords < 1 || maxRecords > 256) {
        throw new TypeError("remote signer history challenge and maxRecords are invalid");
      }

      const fetchPage = async (cursor) => {
        if (signal?.aborted) throw new Error("remote signer history request aborted");
        const request = { challenge, maxRecords, ...(cursor === null ? {} : { cursor }) };
        const payload = Buffer.from(JSON.stringify(request));
        return new Promise((resolve, reject) => {
          let settled = false;
          const finish = (error, value) => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener("abort", onAbort);
            if (error) reject(error);
            else resolve(value);
          };
          const req = https.request({
            protocol: "https:",
            hostname: url.hostname,
            port: url.port || 443,
            path: "/v1/history",
            method: "POST",
            key: identity.key,
            cert: identity.cert,
            ca,
            rejectUnauthorized: true,
            minVersion: "TLSv1.3",
            maxVersion: "TLSv1.3",
            checkServerIdentity,
            agent: false,
            timeout: timeoutMs,
            headers: {
              "content-type": "application/json",
              "content-length": String(payload.length),
              connection: "close",
            },
          }, (res) => {
            const chunks = [];
            let size = 0;
            res.on("data", (chunk) => {
              size += chunk.length;
              if (size > MAX_HISTORY_RESPONSE_BYTES) {
                req.destroy(new Error("remote signer history response exceeds limit"));
                return;
              }
              chunks.push(chunk);
            });
            res.on("end", () => {
              if (res.statusCode !== 200) {
                finish(new Error("remote signer history request failed"));
                return;
              }
              try {
                finish(null, parseJsonWithoutDuplicateKeys(Buffer.concat(chunks, size).toString("utf8")));
              } catch {
                finish(new Error("remote signer returned invalid history JSON"));
              }
            });
            res.on("error", (error) => finish(error));
          });
          const onAbort = () => req.destroy(new Error("remote signer history request aborted"));
          signal?.addEventListener("abort", onAbort, { once: true });
          req.on("timeout", () => req.destroy(new Error("remote signer history request timed out")));
          req.on("error", (error) => finish(error));
          req.end(payload);
        });
      };

      const records = [];
      let cursor = null;
      let expectedOffset = 0;
      let recordCount = null;
      let stateDigest = null;
      let pageCount = 0;
      for (;;) {
        if (++pageCount > 10_000) throw new Error("remote signer history page limit exceeded");
        const page = await fetchPage(cursor);
        const expectedKeys = [
          "version", "chainId", "validator", "challenge", "recordCount",
          "offset", "returnedCount", "complete", "nextCursor", "records",
          "stateDigest", "freshness",
        ].sort().join("|");
        if (!page || typeof page !== "object" || Array.isArray(page) ||
            Object.keys(page).sort().join("|") !== expectedKeys ||
            page.version !== 1 || page.chainId !== chainId ||
            page.validator !== validator || page.challenge !== challenge ||
            !Number.isSafeInteger(page.recordCount) || page.recordCount < 0 || page.recordCount > 10_000 ||
            page.offset !== expectedOffset ||
            !Number.isSafeInteger(page.returnedCount) || page.returnedCount < 0 ||
            !Array.isArray(page.records) || page.records.length !== page.returnedCount ||
            page.returnedCount > maxRecords || page.offset + page.returnedCount > page.recordCount ||
            page.complete !== (page.offset + page.returnedCount === page.recordCount) ||
            (page.complete ? page.nextCursor !== null :
              (typeof page.nextCursor !== "string" || page.nextCursor.length < 1 || page.nextCursor.length > 512 ||
               page.returnedCount === 0)) ||
            typeof page.stateDigest !== "string" || !HASH.test(page.stateDigest) ||
            page.freshness !== "unproven-local") {
          throw new Error("remote signer history page is invalid");
        }
        if (recordCount === null) {
          recordCount = page.recordCount;
          stateDigest = page.stateDigest;
        } else if (page.recordCount !== recordCount || page.stateDigest !== stateDigest) {
          throw new Error("remote signer history snapshot changed between pages");
        }
        records.push(...page.records);
        expectedOffset += page.returnedCount;
        if (page.complete) break;
        if (page.nextCursor === cursor) throw new Error("remote signer history cursor did not advance");
        cursor = page.nextCursor;
      }

      if (records.length !== recordCount) {
        throw new Error("remote signer history is incomplete");
      }
      const seenTuples = new Set();
      let previousTuple = null;
      for (const record of records) {
        const expectedRecordKeys = record?.status === "signed"
          ? "envelope|message|operationId|requestId|signature|status"
          : "envelope|message|operationId|requestId|status";
        const envelope = record?.envelope;
        const expectedEnvelopeKeys = envelope?.operation === "proposal"
          ? "chainId|height|operation|polkaRound|round|targetHash|validator|version"
          : "chainId|height|operation|round|targetHash|validator|version";
        if (!record || typeof record !== "object" || Array.isArray(record) ||
            Object.keys(record).sort().join("|") !== expectedRecordKeys ||
            !envelope || Object.keys(envelope).sort().join("|") !== expectedEnvelopeKeys ||
            envelope.chainId !== chainId || envelope.validator !== validator ||
            typeof record.message !== "string" || typeof record.operationId !== "string" ||
            !HASH.test(record.operationId) || typeof record.requestId !== "string" ||
            !HASH.test(record.requestId) || !["intent", "signed"].includes(record.status) ||
            (record.status === "signed" &&
              (typeof record.signature !== "string" || !/^[0-9a-f]{128}$/.test(record.signature)))) {
          throw new Error("remote signer history record is invalid");
        }
        const tuple = [chainId, validator, envelope.height, envelope.round, envelope.operation].join("|");
        if (seenTuples.has(tuple) || (previousTuple !== null && previousTuple > tuple)) {
          throw new Error("remote signer history ordering or tuple uniqueness is invalid");
        }
        seenTuples.add(tuple);
        previousTuple = tuple;
        if (createHash("sha256").update(canonicalJson(envelope)).digest("hex") !== record.requestId) {
          throw new Error("remote signer history request ID mismatch");
        }
        const expectedMessage = createSignerRequest({
          chainId,
          validator,
          height: envelope.height,
          round: envelope.round,
          operation: envelope.operation,
          ...(envelope.operation === "proposal" ? { polkaRound: envelope.polkaRound } : {}),
          targetHash: envelope.targetHash,
        }).message;
        if (record.message !== expectedMessage) {
          throw new Error("remote signer history message does not match its envelope");
        }
        if (record.status === "signed" && !(await verifyText(validator, record.message, record.signature))) {
          throw new Error("remote signer history contains an invalid signature");
        }
      }
      const expectedDigest = createHash("sha256").update(canonicalJson({
        version: 1, chainId, publicKey: validator, records,
      })).digest("hex");
      if (expectedDigest !== stateDigest) {
        throw new Error("remote signer history digest mismatch");
      }
      return Object.freeze({
        version: 1, chainId, validator, challenge,
        recordCount, returnedCount: records.length, complete: true,
        records: Object.freeze(records), stateDigest, freshness: "unproven-local",
      });

    },
  });
}
