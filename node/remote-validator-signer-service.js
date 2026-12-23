// Authenticated request dispatcher for a remote validator signer.
// The TLS server is a separate Stage C boundary. Callers must supply the verified
// client-certificate SPKI fingerprint from an established TLS 1.3 mTLS socket.
import {
  createSignerResponse,
  validateSignerRequest,
} from "./validator-signer-protocol.js";
import { verifyText } from "../chain/crypto.js";

const HASH = /^[0-9a-f]{64}$/;

export class RemoteSignerServiceError extends Error {
  constructor(code) {
    super(code);
    this.name = "RemoteSignerServiceError";
    this.code = code;
  }
}

function positiveLimit(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive safe integer`);
  }
}

export class RemoteValidatorSignerService {
  constructor({ authorizations, maxPendingPerClient = 16, maxPendingTotal = 64 }) {
    if (!Array.isArray(authorizations) || authorizations.length === 0) {
      throw new TypeError("signer authorizations are required");
    }
    // Defense in depth: the CLI already refuses the legacy journal in production,
    // but this service is also a public programmatic entry point. In production,
    // every authorization must carry an injected Witness v2 signer runtime; the
    // legacy journal path alone stays forbidden even if a caller bypasses the CLI.
    if (process.env.NODE_ENV === "production") {
      for (const entry of authorizations) {
        if (!entry || !entry.signer || typeof entry.signer.sign !== "function" ||
            typeof entry.signer.restore !== "function") {
          throw new Error("SIGNER_WITNESS_V2_RUNTIME_REQUIRED: remote signer service cannot use the legacy journal in production without an injected Witness v2 signer runtime");
        }
      }
    }
    positiveLimit(maxPendingPerClient, "maxPendingPerClient");
    positiveLimit(maxPendingTotal, "maxPendingTotal");
    this.maxPendingPerClient = maxPendingPerClient;
    this.maxPendingTotal = maxPendingTotal;
    this.pendingTotal = 0;
    this.authorizations = new Map();
    this.pendingByClient = new Map();
    this.inFlight = new Set();
    this.closed = false;

    for (const entry of authorizations) {
      const hasJournal = entry?.journal && typeof entry.journal.sign === "function";
      const hasSigner = entry?.signer && typeof entry.signer.sign === "function" &&
        typeof entry.signer.restore === "function";
      if (!entry || typeof entry !== "object" ||
          typeof entry.clientFingerprint !== "string" || !HASH.test(entry.clientFingerprint) ||
          typeof entry.chainId !== "string" || entry.chainId.length < 1 ||
          typeof entry.validator !== "string" || !HASH.test(entry.validator) ||
          (!hasJournal && !hasSigner) ||
          (entry.signer !== undefined && !hasSigner)) {
        throw new TypeError("invalid signer authorization");
      }
      if (this.authorizations.has(entry.clientFingerprint)) {
        throw new TypeError("duplicate signer client certificate authorization");
      }
      this.authorizations.set(entry.clientFingerprint, Object.freeze({
        chainId: entry.chainId,
        validator: entry.validator,
        journal: entry.journal ?? null,
        signer: entry.signer ?? null,
      }));
    }
  }

  isAuthorizedClient(clientFingerprint) {
    return typeof clientFingerprint === "string" && HASH.test(clientFingerprint) &&
      this.authorizations.has(clientFingerprint);
  }

  history({ clientFingerprint, request }) {
    if (this.closed) throw new RemoteSignerServiceError("SIGNER_SERVICE_CLOSED");
    if (typeof clientFingerprint !== "string" || !this.authorizations.has(clientFingerprint)) {
      throw new RemoteSignerServiceError("SIGNER_CLIENT_UNAUTHORIZED");
    }
    if (!request || typeof request !== "object" || Array.isArray(request) ||
        !["challenge|maxRecords", "challenge|cursor|maxRecords"].includes(Object.keys(request).sort().join("|")) ||
        typeof request.challenge !== "string" || !HASH.test(request.challenge) ||
        !Number.isSafeInteger(request.maxRecords) || request.maxRecords < 1 || request.maxRecords > 256 ||
        (request.cursor !== undefined && (typeof request.cursor !== "string" || request.cursor.length > 512))) {
      throw new RemoteSignerServiceError("SIGNER_HISTORY_REQUEST_INVALID");
    }
    const authorization = this.authorizations.get(clientFingerprint);
    if (typeof authorization.journal?.historySnapshot !== "function") {
      throw new RemoteSignerServiceError("SIGNER_HISTORY_UNAVAILABLE");
    }
    try {
      return authorization.journal.historySnapshot(request);
    } catch (error) {
      if (["SIGNER_HISTORY_CURSOR_INVALID", "SIGNER_HISTORY_SNAPSHOT_CHANGED"].includes(error?.code)) {
        throw new RemoteSignerServiceError(error.code);
      }
      throw new RemoteSignerServiceError("SIGNER_HISTORY_UNAVAILABLE");
    }
  }

  sign({ clientFingerprint, request }) {
    if (this.closed) return Promise.reject(new RemoteSignerServiceError("SIGNER_SERVICE_CLOSED"));
    if (typeof clientFingerprint !== "string" || !HASH.test(clientFingerprint)) {
      return Promise.reject(new RemoteSignerServiceError("SIGNER_CLIENT_UNAUTHORIZED"));
    }
    const authorization = this.authorizations.get(clientFingerprint);
    if (!authorization) {
      return Promise.reject(new RemoteSignerServiceError("SIGNER_CLIENT_UNAUTHORIZED"));
    }

    const pending = this.pendingByClient.get(clientFingerprint) ?? 0;
    if (this.pendingTotal >= this.maxPendingTotal || pending >= this.maxPendingPerClient) {
      return Promise.reject(new RemoteSignerServiceError("SIGNER_OVERLOADED"));
    }
    let validated;
    try {
      // Validate caller-controlled protocol data before entering the backend
      // failure boundary, so malformed requests retain their precise error.
      validated = validateSignerRequest(request, {
        chainId: authorization.chainId,
        validator: authorization.validator,
      });
    } catch (error) {
      return Promise.reject(error);
    }

    this.pendingByClient.set(clientFingerprint, pending + 1);
    this.pendingTotal += 1;

    const operation = (async () => {
      try {
        let signature;
        if (authorization.signer) {
          // Witness v2 path: the runtime admits the request only after durable
          // state restore, replay reservation, and the composed INTENT -> key ->
          // RESULT pipeline. Any refusal fails closed with no signature.
          try {
            const result = await authorization.signer.sign({ request: validated });
            signature = typeof result === "string" ? result : result?.signature;
          } catch (error) {
            if (error instanceof RemoteSignerServiceError) throw error;
            if (error?.code === "WITNESS_V2_REPLAY_DETECTED") {
              throw new RemoteSignerServiceError("SIGNER_WITNESS_V2_REPLAY_REJECTED");
            }
            if (error?.code === "WITNESS_V2_RUNTIME_NOT_RESTORED" ||
                error?.code === "WITNESS_V2_RUNTIME_CLOSED") {
              throw new RemoteSignerServiceError("SIGNER_WITNESS_V2_NOT_OPEN");
            }
            // Do not expose authority, key-provider, or checkpoint internals.
            throw new RemoteSignerServiceError("SIGNER_WITNESS_V2_REFUSED");
          }
        } else {
          // Fail closed when an attached key provider reports unhealthy.
          const provider = authorization.journal?.keyProvider;
          if (provider && typeof provider.health === "function") {
            const health = provider.health();
            if (!health || health.ok !== true) {
              throw new RemoteSignerServiceError("SIGNER_PROVIDER_UNHEALTHY");
            }
          }
          // The journal independently parses and validates the consensus preimage,
          // persists the write-ahead intent, and enforces anti-equivocation.
          signature = await authorization.journal.sign(validated.message);
        }
        if (!(await verifyText(authorization.validator, validated.message, signature))) {
          throw new RemoteSignerServiceError("SIGNER_BACKEND_SIGNATURE_INVALID");
        }
        return createSignerResponse(validated, signature);
      } catch (error) {
        if (error instanceof RemoteSignerServiceError) throw error;
        // Do not expose filesystem, key-provider, or journal internals to the caller.
        throw new RemoteSignerServiceError("SIGNER_BACKEND_FAILURE");
      } finally {
        this.pendingTotal -= 1;
        const remaining = (this.pendingByClient.get(clientFingerprint) ?? 1) - 1;
        if (remaining === 0) this.pendingByClient.delete(clientFingerprint);
        else this.pendingByClient.set(clientFingerprint, remaining);
      }
    })();

    this.inFlight.add(operation);
    operation.finally(() => this.inFlight.delete(operation)).catch(() => {});
    return operation;
  }

  async close() {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = (async () => {
      await Promise.allSettled([...this.inFlight]);
      const journals = new Set([...this.authorizations.values()]
        .map((authorization) => authorization.journal)
        .filter(Boolean));
      const failures = [];
      for (const journal of journals) {
        try {
          if (typeof journal.closeAsync === "function") await journal.closeAsync();
          else if (typeof journal.close === "function") await journal.close();
        } catch (error) {
          failures.push(error);
        }
      }
      const signers = new Set([...this.authorizations.values()]
        .map((authorization) => authorization.signer)
        .filter(Boolean));
      for (const signer of signers) {
        try {
          if (typeof signer.close === "function") signer.close();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > 0) {
        throw new AggregateError(failures, "one or more remote signer journals failed to close safely");
      }
    })();
    try {
      await this.closePromise;
    } catch (error) {
      // Preserve fail-closed service state while allowing an operator to retry
      // journal cleanup after a transient filesystem/descriptor failure.
      this.closePromise = null;
      throw error;
    }
  }
}
