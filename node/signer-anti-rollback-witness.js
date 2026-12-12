// Provider-neutral HTTPS client for an independently operated signer anti-rollback witness.
// The witness service must live outside the signer journal's backup/rollback domain.
import { createHash } from "node:crypto";
import { peerRequest } from "./tls.js";

const HASH = /^[0-9a-f]{64}$/;
const CHAIN_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const INSTANCE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

function assertIdentity(identity) {
  if (!identity || typeof identity !== "object" ||
      !CHAIN_ID.test(identity.chainId ?? "") ||
      !HASH.test(identity.validatorPublicKey ?? "") ||
      !INSTANCE_ID.test(identity.signerInstanceId ?? "")) {
    throw new TypeError("witness identity requires chainId, validatorPublicKey, and signerInstanceId");
  }
  return Object.freeze({
    chainId: identity.chainId,
    validatorPublicKey: identity.validatorPublicKey,
    signerInstanceId: identity.signerInstanceId,
  });
}

function assertDigest(value, name) {
  if (typeof value !== "string" || !HASH.test(value)) {
    throw new TypeError(`${name} must be a lowercase SHA-256 digest`);
  }
}

function assertGeneration(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative safe integer`);
  }
}

function validateWitnessState(state, identity) {
  if (!state || typeof state !== "object" || Array.isArray(state) ||
      state.chainId !== identity.chainId ||
      state.validatorPublicKey !== identity.validatorPublicKey ||
      state.signerInstanceId !== identity.signerInstanceId ||
      !["unenrolled", "enrolled", "revoked"].includes(state.status)) {
    throw new Error("WITNESS_IDENTITY_OR_STATE_INVALID");
  }
  if (state.status === "unenrolled") {
    if (Object.keys(state).sort().join("|") !== "chainId|signerInstanceId|status|validatorPublicKey") {
      throw new Error("WITNESS_STATE_INVALID");
    }
    return Object.freeze({ ...state });
  }
  if (Object.keys(state).sort().join("|") !== "chainId|generation|journalDigest|lastCommittedSequence|signerInstanceId|status|validatorPublicKey" ||
      !Number.isSafeInteger(state.generation) || state.generation < 0 ||
      !Number.isSafeInteger(state.lastCommittedSequence) ||
      state.lastCommittedSequence !== state.generation + 1) {
    throw new Error("WITNESS_STATE_INVALID");
  }
  assertDigest(state.journalDigest, "journalDigest");
  return Object.freeze({ ...state });
}

function validateReceipt(receipt, expected) {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt) ||
      Object.keys(receipt).sort().join("|") !== "auditSequence|identity|newGeneration|newJournalDigest|oldGeneration|oldJournalDigest|operation|receiptId" ||
      !receipt.identity || typeof receipt.identity !== "object" || Array.isArray(receipt.identity) ||
      Object.keys(receipt.identity).sort().join("|") !== "chainId|signerInstanceId|validatorPublicKey" ||
      !HASH.test(receipt.receiptId ?? "") ||
      !Number.isSafeInteger(receipt.auditSequence) ||
      receipt.auditSequence !== expected.newGeneration + 1 ||
      receipt.operation !== expected.operation ||
      receipt.identity?.chainId !== expected.identity.chainId ||
      receipt.identity?.validatorPublicKey !== expected.identity.validatorPublicKey ||
      receipt.identity?.signerInstanceId !== expected.identity.signerInstanceId ||
      receipt.oldGeneration !== expected.oldGeneration ||
      receipt.newGeneration !== expected.newGeneration ||
      receipt.oldJournalDigest !== expected.oldJournalDigest ||
      receipt.newJournalDigest !== expected.newJournalDigest) {
    throw new Error("WITNESS_RECEIPT_INVALID");
  }
  const expectedReceiptId = createHash("sha256").update(JSON.stringify([
    receipt.operation,
    expected.identity.chainId,
    expected.identity.validatorPublicKey,
    expected.identity.signerInstanceId,
    receipt.oldGeneration,
    receipt.newGeneration,
    receipt.oldJournalDigest,
    receipt.newJournalDigest,
    receipt.auditSequence,
  ])).digest("hex");
  if (receipt.receiptId !== expectedReceiptId) {
    throw new Error("WITNESS_RECEIPT_INVALID");
  }
  return Object.freeze({ ...receipt, identity: Object.freeze({ ...receipt.identity }) });
}

export class SignerWitnessError extends Error {
  constructor(code) {
    super(code);
    this.name = "SignerWitnessError";
    this.code = code;
  }
}

// request is injectable for deterministic tests. Production callers should use the
// default pinned HTTPS transport with a dedicated mTLS client identity.
export function createRemoteSignerWitnessClient({
  endpoint,
  identity,
  clientIdentity,
  serverFingerprint,
  timeoutMs = 3000,
  request = peerRequest,
}) {
  let url;
  try { url = new URL(endpoint); } catch { throw new TypeError("witness endpoint must be a valid HTTPS origin"); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
      url.pathname !== "/" || !url.hostname) {
    throw new TypeError("witness endpoint must be an HTTPS origin without path, credentials, query, or fragment");
  }
  const signerIdentity = assertIdentity(identity);
  if (!clientIdentity || typeof clientIdentity.key !== "string" || !clientIdentity.key ||
      typeof clientIdentity.cert !== "string" || !clientIdentity.cert) {
    throw new TypeError("a dedicated witness mTLS client identity is required");
  }
  if (!HASH.test(serverFingerprint ?? "")) {
    throw new TypeError("witness server SPKI fingerprint is required");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
    throw new TypeError("witness timeoutMs must be between 1 and 60000");
  }
  if (typeof request !== "function") throw new TypeError("witness request transport is invalid");
  const pins = new Set([serverFingerprint]);

  async function call(path, body) {
    let response;
    try {
      response = await request({
        url: url.origin,
        method: "POST",
        path,
        body: { identity: signerIdentity, ...body },
        pins,
        identity: clientIdentity,
        timeoutMs,
      });
    } catch {
      throw new SignerWitnessError("WITNESS_UNAVAILABLE");
    }
    if (!response || !Number.isSafeInteger(response.status) || !response.body ||
        typeof response.body !== "object" || Array.isArray(response.body)) {
      throw new SignerWitnessError("WITNESS_REQUEST_REJECTED");
    }
    if (response.body.error) {
      if (Object.keys(response.body).sort().join("|") !== "error") {
        throw new SignerWitnessError("WITNESS_REQUEST_REJECTED");
      }
      const statusByCode = {
        WITNESS_UNENROLLED: 404,
        WITNESS_UNAUTHORIZED: 403,
        WITNESS_ALREADY_ENROLLED: 409,
        WITNESS_OWNER_MISMATCH: 409,
        WITNESS_CAS_CONFLICT: 409,
        WITNESS_REVOKED: 409,
        WITNESS_IDENTITY_INVALID: 400,
        WITNESS_ENROLLMENT_INVALID: 400,
        WITNESS_ADVANCE_INVALID: 400,
      };
      const code = response.body.error;
      if (statusByCode[code] !== response.status) {
        throw new SignerWitnessError("WITNESS_REQUEST_REJECTED");
      }
      throw new SignerWitnessError(code);
    }
    if (response.status !== 200) {
      throw new SignerWitnessError("WITNESS_REQUEST_REJECTED");
    }
    return response.body;
  }

  function requireResponseKeys(body, expected) {
    if (Object.keys(body).sort().join("|") !== expected) {
      throw new SignerWitnessError("WITNESS_RESPONSE_SCHEMA_INVALID");
    }
  }

  return Object.freeze({
    identity: signerIdentity,
    async read() {
      const body = await call("/v1/witness/read", {});
      requireResponseKeys(body, "state");
      return validateWitnessState(body.state, signerIdentity);
    },
    async enroll({ initialJournalDigest, approval }) {
      assertDigest(initialJournalDigest, "initialJournalDigest");
      if (typeof approval !== "string" || approval.length < 16 || approval.length > 4096) {
        throw new TypeError("auditable first-enrollment approval token is required");
      }
      const body = await call("/v1/witness/enroll", {
        expectedAbsent: true,
        initialJournalDigest,
        approval,
      });
      requireResponseKeys(body, "receipt");
      return validateReceipt(body.receipt, {
        operation: "enroll", identity: signerIdentity,
        oldGeneration: null, newGeneration: 0,
        oldJournalDigest: null, newJournalDigest: initialJournalDigest,
      });
    },
    async advance({ expectedGeneration, expectedDigest, nextGeneration, nextDigest }) {
      assertGeneration(expectedGeneration, "expectedGeneration");
      assertGeneration(nextGeneration, "nextGeneration");
      assertDigest(expectedDigest, "expectedDigest");
      assertDigest(nextDigest, "nextDigest");
      if (nextGeneration !== expectedGeneration + 1 || nextDigest === expectedDigest) {
        throw new TypeError("witness generation must advance by exactly one and journal digest must change");
      }
      const body = await call("/v1/witness/advance", {
        expectedGeneration,
        expectedDigest,
        nextGeneration,
        nextDigest,
      });
      requireResponseKeys(body, "receipt");
      return validateReceipt(body.receipt, {
        operation: "advance", identity: signerIdentity,
        oldGeneration: expectedGeneration, newGeneration: nextGeneration,
        oldJournalDigest: expectedDigest, newJournalDigest: nextDigest,
      });
    },
  });
}
