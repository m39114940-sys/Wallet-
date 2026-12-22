// Composed Witness v2 signer runtime for the production remote signer path.
//
// Every signing request must:
//   1. run after restore() proved a durable startup-evidence verdict and
//      verified the durable operation/replay store;
//   2. reserve its consensus tuple durably (rejecting any replay);
//   3. pass the composed INTENT -> key invocation -> RESULT pipeline.
//
// The durable-file store and the injected authority gates are not an
// independent monotonic anchor. No network activation is implied by this module.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { verifyText } from "../chain/crypto.js";
import { signerMessageOf } from "./validator-signer-protocol.js";
import { createWitnessV2SigningPipeline } from "./witness-v2-signing-pipeline.js";
import { openSigningOnDurableEvidence } from "./signer-startup-evidence-gate.js";
import { FileEvidenceStore } from "./signer-evidence-file-store.js";
import { WitnessV2FileCheckpointStore } from "./witness-v2-file-checkpoint-store.js";

const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const SIGNATURE = /^[0-9a-f]{128}$/;
const OPERATIONS = ["proposal", "prevote", "precommit"];

function fail(code, cause) {
  const error = new Error(code);
  error.code = code;
  if (cause) error.cause = cause;
  throw error;
}

const sha256 = (value) => createHash("sha256").update(value, "utf8").digest("hex");

function buildOperation({ chainId, validatorPublicKey, signerInstanceId, operationType, consensusHeight, consensusRound, messageDigest, fenceEpoch }) {
  const operationId = randomBytes(32).toString("hex");
  const requestDigest = sha256(JSON.stringify([
    "SNN-WITNESS-OPERATION-v1",
    chainId,
    validatorPublicKey,
    signerInstanceId,
    operationId,
    operationType,
    consensusHeight,
    consensusRound,
    messageDigest,
    fenceEpoch,
  ]));
  return {
    chainId,
    validatorPublicKey,
    signerInstanceId,
    operationId,
    requestDigest,
    operationType,
    consensusHeight,
    consensusRound,
    messageDigest,
    fenceEpoch,
  };
}

export function createWitnessV2SignerRuntime({
  chainId,
  validatorPublicKey,
  signerInstanceId,
  durableDir,
  evidenceDir = null,
  evidenceStore = null,
  reconciliation,
  createGates,
  fenceEpoch = 1,
  now = undefined,
} = {}) {
  if (!ID.test(chainId ?? "") || !HASH.test(validatorPublicKey ?? "") ||
      !ID.test(signerInstanceId ?? "")) {
    throw new TypeError("Witness v2 runtime requires chainId, validatorPublicKey and signerInstanceId");
  }
  if (typeof durableDir !== "string" || !isAbsolute(durableDir) ||
      (evidenceDir !== null && (typeof evidenceDir !== "string" || !isAbsolute(evidenceDir)))) {
    throw new TypeError("Witness v2 runtime requires absolute durableDir and evidenceDir paths");
  }
  if (typeof createGates !== "function") {
    throw new TypeError("Witness v2 runtime requires a createGates factory");
  }
  if (!Number.isSafeInteger(fenceEpoch) || fenceEpoch < 1) {
    throw new TypeError("Witness v2 runtime fenceEpoch must be a positive safe integer");
  }
  if (now !== undefined && (!Number.isSafeInteger(now) || now < 0)) {
    throw new TypeError("Witness v2 runtime now must be a non-negative safe integer when supplied");
  }
  if (evidenceStore !== null &&
      (typeof evidenceStore !== "object" ||
       typeof evidenceStore.latest !== "function" ||
       typeof evidenceStore.appendIfPrior !== "function")) {
    throw new TypeError("Witness v2 runtime evidenceStore must expose latest() and appendIfPrior()");
  }
  if (evidenceStore === null && evidenceDir === null) {
    throw new TypeError("Witness v2 runtime requires evidenceStore or evidenceDir");
  }

  let restored = false;
  let closed = false;
  let checkpointStore = null;
  let pipeline = null;
  let evidenceDigest = null;
  let resumed = false;
  let signingQueue = Promise.resolve();

  function requireOpen() {
    if (closed) fail("WITNESS_V2_RUNTIME_CLOSED");
    if (!restored) fail("WITNESS_V2_RUNTIME_NOT_RESTORED");
  }

  function validateRequest(request) {
    if (!request || typeof request !== "object" || Array.isArray(request) ||
        request.chainId !== chainId || request.validator !== validatorPublicKey ||
        !OPERATIONS.includes(request.operation) ||
        !Number.isSafeInteger(request.height) || request.height < 1 ||
        !Number.isSafeInteger(request.round) || request.round < 0 ||
        typeof request.message !== "string" || request.message.length === 0 ||
        request.message.length > 4096) {
      fail("WITNESS_V2_SIGNING_REQUEST_INVALID");
    }
    let expected;
    try {
      expected = signerMessageOf(request);
    } catch {
      fail("WITNESS_V2_SIGNING_REQUEST_INVALID");
    }
    if (typeof expected !== "string" || expected !== request.message) {
      fail("WITNESS_V2_MESSAGE_INVALID");
    }
    return expected;
  }

  async function signSerialized(request, message) {
    requireOpen();
    const messageDigest = sha256(message);
    const operation = buildOperation({
      chainId,
      validatorPublicKey,
      signerInstanceId,
      operationType: request.operation,
      consensusHeight: request.height,
      consensusRound: request.round,
      messageDigest,
      fenceEpoch,
    });

    // Reserve the consensus tuple before any INTENT or key activity. A repeated
    // height/round/operation tuple is refused; prevote and precommit at the same
    // height and round keep distinct keys.
    checkpointStore.reserveReplay({
      chainId,
      validatorPublicKey,
      consensusHeight: request.height,
      consensusRound: request.round,
      operationType: request.operation,
      operationId: operation.operationId,
      requestDigest: operation.requestDigest,
      messageDigest,
      reservedAt: now ?? Date.now(),
    });

    const result = await pipeline.sign({ operation, message });
    if (!result || result.operationId !== operation.operationId ||
        typeof result.signature !== "string" || !SIGNATURE.test(result.signature)) {
      fail("WITNESS_V2_SIGNATURE_INVALID");
    }
    if (!(await verifyText(validatorPublicKey, message, result.signature))) {
      fail("WITNESS_V2_SIGNATURE_INVALID");
    }
    const signatureDigest = sha256(Buffer.from(result.signature, "hex"));
    if (result.signatureDigest !== undefined && result.signatureDigest !== signatureDigest) {
      fail("WITNESS_V2_SIGNATURE_INVALID");
    }
    return Object.freeze({
      operationId: operation.operationId,
      signature: result.signature,
      signatureDigest,
    });
  }

  return Object.freeze({
    async restore() {
      if (closed) fail("WITNESS_V2_RUNTIME_CLOSED");
      if (restored) {
        return Object.freeze({ signingOpen: true, resumed, evidenceDigest });
      }
      let store = evidenceStore;
      if (store === null) {
        try {
          fs.mkdirSync(evidenceDir, { mode: 0o700 });
        } catch (error) {
          if (error?.code !== "EEXIST") fail("STARTUP_EVIDENCE_WRITE_FAILED", error);
        }
        store = new FileEvidenceStore(evidenceDir);
      }
      const opened = await openSigningOnDurableEvidence({
        reconciliation,
        store,
        now: now ?? Date.now(),
      });
      if (opened?.signingOpen !== true) fail("STARTUP_EVIDENCE_RECONCILIATION_REFUSED");
      checkpointStore = new WitnessV2FileCheckpointStore(join(resolve(durableDir), "witness-v2"));
      checkpointStore.verifyIntegrity();
      const gates = await createGates({
        loadOperationCheckpoint: (id) => checkpointStore.loadOperationCheckpoint(id),
        persistOperationCheckpoint: (update) => checkpointStore.persistOperationCheckpoint(update),
      });
      pipeline = createWitnessV2SigningPipeline({
        intentAuthorization: gates?.intentAuthorization,
        keyInvocation: gates?.keyInvocation,
        loadOperationCheckpoint: (id) => checkpointStore.loadOperationCheckpoint(id),
      });
      evidenceDigest = opened.evidenceDigest;
      resumed = opened.resumed === true;
      restored = true;
      return Object.freeze({ signingOpen: true, resumed, evidenceDigest });
    },

    async sign({ request } = {}) {
      requireOpen();
      const message = validateRequest(request);
      const run = signingQueue.then(() => signSerialized(request, message));
      signingQueue = run.catch(() => {});
      return run;
    },

    close() {
      closed = true;
      restored = false;
      checkpointStore = null;
      pipeline = null;
    },
  });
}
