// Adapter boundary between the proposer and an independently operated mining transport.
// The provider receives only an immutable work commitment and returns { nonce }; it never receives
// validator keys, candidate transactions, or authority to submit/sign a proposal.
import { expectedTarget } from "../chain/core.js";
import { createMiningJob, MAX_MINING_JOB_TTL_MS } from "./mining-job-contract.js";
import { attachAcceptedMiningWork } from "./mining-work-attachment.js";

export class ExternalMiningProviderError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ExternalMiningProviderError";
    this.code = code;
  }
}

function validateNonceResult(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ExternalMiningProviderError("MINING_PROVIDER_RESPONSE_INVALID", "Mining provider must return a nonce record.");
  }
  let prototype;
  let descriptors;
  try {
    prototype = Object.getPrototypeOf(value);
    descriptors = Object.getOwnPropertyDescriptors(value);
  } catch {
    throw new ExternalMiningProviderError("MINING_PROVIDER_RESPONSE_INVALID", "Mining provider response cannot be inspected.");
  }
  // Accept only inert data records. Exotic prototypes can carry surprising behavior
  // across provider boundaries even when their visible own fields look harmless.
  if (prototype !== Object.prototype && prototype !== null) {
    throw new ExternalMiningProviderError("MINING_PROVIDER_RESPONSE_INVALID", "Mining provider response must be a plain data record.");
  }
  const keys = Reflect.ownKeys(descriptors);
  if (keys.length !== 1 || keys[0] !== "nonce" ||
      !descriptors.nonce?.enumerable || !Object.hasOwn(descriptors.nonce, "value") ||
      !Number.isSafeInteger(descriptors.nonce.value) || descriptors.nonce.value < 0) {
    throw new ExternalMiningProviderError("MINING_PROVIDER_RESPONSE_INVALID", "Mining provider response must contain one safe non-negative nonce.");
  }
  return descriptors.nonce.value;
}

function requestWithDeadline(provider, job, signal, timeoutMs, acceptSolution) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const controller = new AbortController();
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      callback(value);
    };
    const onAbort = () => {
      controller.abort();
      finish(
        reject,
        new ExternalMiningProviderError("MINING_PROVIDER_ABORTED", "External mining was cancelled because the proposer or node stopped."),
      );
    };
    const timer = setTimeout(() => {
      controller.abort();
      finish(
        reject,
        new ExternalMiningProviderError("MINING_PROVIDER_TIMEOUT", "External mining provider did not return a solution before the job deadline."),
      );
    }, timeoutMs);
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    const guardedAcceptSolution = (nonce) => {
      if (settled || controller.signal.aborted) {
        throw new ExternalMiningProviderError("MINING_PROVIDER_ABORTED", "Mining solution arrived after the provider deadline.");
      }
      return acceptSolution(nonce);
    };
    Promise.resolve()
      .then(() => provider(job, { signal: controller.signal, acceptSolution: guardedAcceptSolution }))
      .then((result) => finish(resolve, result), (error) => finish(reject, error));
  });
}
export async function mineCandidateWithProvider({
  provider,
  registry,
  config,
  parent,
  chain,
  block,
  signal,
  getCurrentTip,
  now = Date.now(),
  timeoutMs = 15_000,
}) {
  if (typeof provider !== "function" || !registry || typeof registry.register !== "function" ||
      typeof registry.accept !== "function") {
    throw new ExternalMiningProviderError("MINING_PROVIDER_CONFIG_INVALID", "External mining provider or registry is not configured.");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_MINING_JOB_TTL_MS) {
    throw new ExternalMiningProviderError("MINING_PROVIDER_TIMEOUT_INVALID", "External mining timeout is outside the bounded job lifetime.");
  }
  if (signal !== undefined && (signal === null || typeof signal.aborted !== "boolean" ||
      typeof signal.addEventListener !== "function" || typeof signal.removeEventListener !== "function")) {
    throw new ExternalMiningProviderError("MINING_PROVIDER_SIGNAL_INVALID", "External mining cancellation signal is invalid.");
  }
  if (getCurrentTip !== undefined && typeof getCurrentTip !== "function") {
    throw new ExternalMiningProviderError("MINING_PROVIDER_TIP_READER_INVALID", "Live chain-tip reader must be a function when provided.");
  }
  const readCurrentTip = () => {
    try {
      const tip = getCurrentTip ? getCurrentTip() : parent;
      if (tip === null || typeof tip !== "object" ||
          tip.height !== parent.height || tip.hash !== parent.hash || tip.timestamp !== parent.timestamp) {
        throw new ExternalMiningProviderError("MINING_JOB_STALE", "The chain tip advanced or changed while external mining was in progress.");
      }
      return tip;
    } catch (error) {
      if (error instanceof ExternalMiningProviderError) throw error;
      throw new ExternalMiningProviderError("MINING_JOB_STALE", "Could not confirm the live chain tip while accepting external mining work.");
    }
  };

  const target = expectedTarget(config, parent, chain, block.height);
  const job = createMiningJob({
    config,
    parent,
    block,
    expectedTarget: target,
    expiresAt: now + timeoutMs,
    now,
  });
  registry.register(job, { now });

  let durablyAccepted = null;
  const response = await requestWithDeadline(provider, job, signal, timeoutMs, (nonce) => {
    if (durablyAccepted !== null) {
      throw new ExternalMiningProviderError("MINING_PROVIDER_DUPLICATE_ACCEPTANCE", "Mining provider attempted to accept more than one solution." );
    }
    durablyAccepted = registry.accept({
      jobId: job.jobId,
      nonce,
      config,
      currentTip: readCurrentTip(),
      expectedTarget: target,
      now: Date.now(),
    });
    return durablyAccepted;
  });
  const nonce = validateNonceResult(response);
  const liveTip = readCurrentTip();
  const accepted = durablyAccepted ?? registry.accept({
    jobId: job.jobId,
    nonce,
    config,
    currentTip: liveTip,
    expectedTarget: target,
    now: Date.now(),
  });
  if (accepted.work.nonce !== nonce) {
    throw new ExternalMiningProviderError("MINING_PROVIDER_RESPONSE_MISMATCH", "Accepted mining nonce differs from the provider response.");
  }
  return attachAcceptedMiningWork(block, accepted, target, config.chainId);
}

