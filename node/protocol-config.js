// B123: single source of truth for production network protocol limits.
// Every value is a positive safe integer and every invariant is validated.
// Values are derived from the B120/B121/B122 limits that were already active
// (P2P abuse defaults, route limits, mining quota, wallet API caps) and are
// frozen so runtime code cannot mutate them.

export class ProtocolConfigError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ProtocolConfigError";
    this.code = code;
  }
}

const fail = (message) => {
  throw new ProtocolConfigError("PROTOCOL_CONFIG_INVALID", message);
};

export const PROTOCOL_ENVELOPE_VERSION = 1;

export const PROTOCOL_CONFIG = Object.freeze({
  version: 1,
  // Envelope replay / freshness / session key lifetime.
  replayWindowMs: 5 * 60_000,
  timestampSkewMs: 60_000,
  sessionKeyTtlMs: 15 * 60_000,
  maxLiveSessionKeys: 2,
  maxEnvelopeBytes: 128 * 1024,
  maxEnvelopePayloadBytes: 64 * 1024,
  maxSessions: 10_000,
  maxSequencePerSession: 1_000_000,

  // B124: fee bounds the node refuses to operate outside of. The chain's own
  // fee (genesis/economics) must always fall inside these bounds; the wallet
  // API fails closed when it does not.
  fees: Object.freeze({
    minFeeUnits: 1,
    maxFeeUnits: 10_000_000,
  }),

  // B124: hybrid signature defaults for NEW wallets/peers. Legacy signatures
  // stay accepted while legacyAccepted is true (compatibility window).
  hybrid: Object.freeze({
    defaultForNewWallets: false,
    defaultForNewPeers: false,
    legacyAccepted: true,
  }),

  p2p: Object.freeze({
    peerRatePerSec: 200,
    peerBurst: 400,
    globalRatePerSec: 2_000,
    globalBurst: 4_000,
    pubkeyRatePerSec: 20,
    pubkeyBurst: 40,
    connectionRatePerSec: 200,
    connectionBurst: 400,
    maxConnectionsPerPeer: 64,
    maxConnectionsGlobal: 512,
    maxConcurrentConnections: 512,
    maxOutstandingRequestsPerPeer: 16,
    maxOutstandingRequestsTotal: 128,
    maxConcurrentRequests: 64,
    maxQueueLength: 64,
    maxQueuePerPeer: 8,
    maxQueuePerChannel: 32,
    maxMessageBytes: 1_000_000,
    maxHeaderBytes: 16 * 1024,
    maxHeadersCount: 64,
    maxRequestsPerSocket: 1_000,
    headersTimeoutMs: 10_000,
    requestTimeoutMs: 15_000,
    keepAliveTimeoutMs: 5_000,
    maxRateBuckets: 10_000,
    maxAuthenticatedPeers: 1_000,
    maxAdmissionSessions: 4_096,
    routes: Object.freeze({
      "/mining/work": Object.freeze({ ratePerSec: 10, burst: 20, maxMessageBytes: 64 * 1024 }),
      "/mining/solution": Object.freeze({ ratePerSec: 10, burst: 20, maxMessageBytes: 64 * 1024 }),
      "/submit-share": Object.freeze({ ratePerSec: 10, burst: 20, maxMessageBytes: 64 * 1024 }),
      "/consensus": Object.freeze({ ratePerSec: 50, burst: 100, maxMessageBytes: 512 * 1024 }),
    }),
  }),

  mining: Object.freeze({
    messagesPerSec: 500,
    globalMessagesPerSec: 5_000,
    jobsPerPeer: 10_000,
    sharesPerJob: 10_000,
    shareQueueCapacity: 1_000,
    maxNoncesPerPeerPerJob: 64,
    maxSeenSubmissions: 100_000,
    maxMinerIdentitiesPerPeer: 8,
    maxEvidenceEntries: 100_000,
    maxNonceRangeSize: 65_536,
    maxNonceRangesPerJob: 16,
    maxNoncesPerJob: 1_048_576,
  }),

  walletApi: Object.freeze({
    globalRatePerSec: 200,
    globalBurst: 400,
    maxSessions: 10_000,
    maxRateBuckets: 10_000,
    maxBodyBytes: 8 * 1024,
    maxConnections: 128,
    maxHeaderSize: 16 * 1024,
    maxHeadersCount: 32,
    maxRequestsPerSocket: 100,
    headersTimeoutMs: 10_000,
    requestTimeoutMs: 15_000,
    keepAliveTimeoutMs: 5_000,
    historyScanBlocks: 500,
    historyMax: 50,
    routes: Object.freeze({
      "/status": Object.freeze({ ratePerSec: 20, burst: 40 }),
      "/account": Object.freeze({ ratePerSec: 20, burst: 40 }),
      "/history": Object.freeze({ ratePerSec: 10, burst: 20 }),
      "/tx": Object.freeze({ ratePerSec: 10, burst: 20 }),
    }),
  }),
});

export const PROTOCOL_CONFIG_BOUNDS = Object.freeze({
  replayWindowMs: Object.freeze({ min: 1_000, max: 24 * 60 * 60_000 }),
  timestampSkewMs: Object.freeze({ min: 1, max: 10 * 60_000 }),
  sessionKeyTtlMs: Object.freeze({ min: 1_000, max: 24 * 60 * 60_000 }),
  maxLiveSessionKeys: Object.freeze({ min: 1, max: 8 }),
  maxEnvelopeBytes: Object.freeze({ min: 128, max: 8 * 1024 * 1024 }),
  maxEnvelopePayloadBytes: Object.freeze({ min: 1, max: 8 * 1024 * 1024 }),
  maxSessions: Object.freeze({ min: 1, max: 1_000_000 }),
});

const NUMERIC_LEAF_KEYS = new Set([
  "version", "ratePerSec", "burst", "maxMessageBytes",
  "maxRateBuckets", "maxAuthenticatedPeers", "maxAdmissionSessions",
  "messagesPerSec", "globalMessagesPerSec", "jobsPerPeer", "sharesPerJob",
  "shareQueueCapacity", "maxNoncesPerPeerPerJob", "maxSeenSubmissions",
  "maxMinerIdentitiesPerPeer", "maxEvidenceEntries", "maxNonceRangeSize",
  "maxNonceRangesPerJob", "maxNoncesPerJob",
  "globalRatePerSec", "globalBurst", "maxConnections", "maxBodyBytes",
  "maxHeaderSize", "maxHeadersCount", "maxRequestsPerSocket",
  "headersTimeoutMs", "requestTimeoutMs", "keepAliveTimeoutMs",
  "historyScanBlocks", "historyMax",
]);

function assertPositiveInt(value, path) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    fail(`${path} must be a positive safe integer.`);
  }
}

function validateObject(value, path) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail(`${path} must be a plain object.`);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) fail(`${path} must be a plain object.`);
}

function validateRoutes(routes, parentRate, parentBurst, path) {
  validateObject(routes, path);
  const keys = Object.keys(routes);
  if (keys.length === 0) fail(`${path} must declare at least one route.`);
  let burstSum = 0;
  for (const key of keys) {
    if (!/^\/[A-Za-z0-9/_-]+$/.test(key)) fail(`${path} has an invalid route name.`);
    const route = routes[key];
    validateObject(route, `${path}.${key}`);
    assertPositiveInt(route.ratePerSec, `${path}.${key}.ratePerSec`);
    assertPositiveInt(route.burst, `${path}.${key}.burst`);
    if (route.maxMessageBytes !== undefined) assertPositiveInt(route.maxMessageBytes, `${path}.${key}.maxMessageBytes`);
    if (route.ratePerSec > parentRate) fail(`${path}.${key}.ratePerSec exceeds the parent global rate.`);
    if (route.burst > parentBurst) fail(`${path}.${key}.burst exceeds the parent global burst.`);
    burstSum += route.burst;
  }
  if (burstSum > parentBurst) fail(`${path} route burst sum (${burstSum}) conflicts with parent burst (${parentBurst}).`);
}

// Validates the complete production configuration and returns a frozen copy.
// It rejects NaN, negative/zero numbers, non-integers, unknown keys, and
// cross-field conflicts (for example a replay skew larger than the replay window).
export function validateProtocolConfig(config = PROTOCOL_CONFIG) {
  validateObject(config, "config");
  const expectedTop = Object.keys(PROTOCOL_CONFIG);
  for (const key of Object.keys(config)) {
    if (!expectedTop.includes(key)) fail(`Unknown top-level protocol config key: ${key}`);
  }
  for (const key of expectedTop) {
    if (!Object.hasOwn(config, key)) fail(`Missing protocol config key: ${key}`);
  }

  for (const key of ["version", "replayWindowMs", "timestampSkewMs", "sessionKeyTtlMs", "maxLiveSessionKeys",
    "maxEnvelopeBytes", "maxEnvelopePayloadBytes", "maxSessions", "maxSequencePerSession"]) {
    assertPositiveInt(config[key], `config.${key}`);
  }
  const bounds = PROTOCOL_CONFIG_BOUNDS;
  for (const key of Object.keys(bounds)) {
    const b = bounds[key];
    if (config[key] < b.min || config[key] > b.max) fail(`config.${key} is outside [${b.min}, ${b.max}].`);
  }
  if (config.timestampSkewMs > config.replayWindowMs) fail("timestampSkewMs cannot exceed replayWindowMs.");
  if (config.sessionKeyTtlMs < config.timestampSkewMs) fail("sessionKeyTtlMs cannot be shorter than timestampSkewMs.");
  if (config.maxEnvelopePayloadBytes > config.maxEnvelopeBytes) fail("maxEnvelopePayloadBytes cannot exceed maxEnvelopeBytes.");

  validateObject(config.p2p, "config.p2p");
  for (const [key, value] of Object.entries(config.p2p)) {
    if (key === "routes") continue;
    if (!NUMERIC_LEAF_KEYS.has(key) && !(key in PROTOCOL_CONFIG.p2p)) fail(`Unknown p2p config key: ${key}`);
    assertPositiveInt(value, `config.p2p.${key}`);
  }
  for (const key of Object.keys(PROTOCOL_CONFIG.p2p)) {
    if (key === "routes") continue;
    if (!Object.hasOwn(config.p2p, key)) fail(`Missing p2p config key: ${key}`);
  }
  if (config.p2p.globalRatePerSec < config.p2p.peerRatePerSec) fail("p2p.globalRatePerSec cannot be below peerRatePerSec.");
  if (config.p2p.globalBurst < config.p2p.peerBurst) fail("p2p.globalBurst cannot be below peerBurst.");
  if (config.p2p.maxQueuePerPeer > config.p2p.maxQueueLength) fail("p2p.maxQueuePerPeer cannot exceed p2p.maxQueueLength.");
  if (config.p2p.maxQueuePerChannel > config.p2p.maxQueueLength) fail("p2p.maxQueuePerChannel cannot exceed p2p.maxQueueLength.");
  if (config.p2p.maxConcurrentConnections > config.p2p.maxConnectionsGlobal) fail("p2p.maxConcurrentConnections cannot exceed maxConnectionsGlobal.");
  if (config.p2p.maxOutstandingRequestsPerPeer > config.p2p.maxOutstandingRequestsTotal) fail("p2p.maxOutstandingRequestsPerPeer cannot exceed maxOutstandingRequestsTotal.");
  if (config.p2p.maxConcurrentRequests > config.p2p.maxOutstandingRequestsTotal) fail("p2p.maxConcurrentRequests cannot exceed maxOutstandingRequestsTotal.");
  validateRoutes(config.p2p.routes, config.p2p.globalRatePerSec, config.p2p.globalBurst, "config.p2p.routes");

  validateObject(config.mining, "config.mining");
  for (const key of Object.keys(PROTOCOL_CONFIG.mining)) {
    if (!Object.hasOwn(config.mining, key)) fail(`Missing mining config key: ${key}`);
    assertPositiveInt(config.mining[key], `config.mining.${key}`);
  }
  if (config.mining.maxNoncesPerJob < config.mining.maxNonceRangeSize) fail("mining.maxNoncesPerJob cannot be below maxNonceRangeSize.");
  if (config.mining.globalMessagesPerSec < config.mining.messagesPerSec) fail("mining.globalMessagesPerSec cannot be below messagesPerSec.");

  validateObject(config.walletApi, "config.walletApi");
  for (const [key, value] of Object.entries(config.walletApi)) {
    if (key === "routes") continue;
    if (!(key in PROTOCOL_CONFIG.walletApi)) fail(`Unknown walletApi config key: ${key}`);
    assertPositiveInt(value, `config.walletApi.${key}`);
  }
  for (const key of Object.keys(PROTOCOL_CONFIG.walletApi)) {
    if (key === "routes") continue;
    if (!Object.hasOwn(config.walletApi, key)) fail(`Missing walletApi config key: ${key}`);
  }
  if (config.walletApi.globalRatePerSec < 1) fail("walletApi.globalRatePerSec must be positive.");
  validateRoutes(config.walletApi.routes, config.walletApi.globalRatePerSec, config.walletApi.globalBurst, "config.walletApi.routes");

  // B124: fee bounds and hybrid defaults.
  validateObject(config.fees, "config.fees");
  const feeKeys = Object.keys(PROTOCOL_CONFIG.fees);
  for (const key of Object.keys(config.fees)) {
    if (!feeKeys.includes(key)) fail(`Unknown fees config key: ${key}`);
  }
  for (const key of feeKeys) {
    if (!Object.hasOwn(config.fees, key)) fail(`Missing fees config key: ${key}`);
    assertPositiveInt(config.fees[key], `config.fees.${key}`);
  }
  if (config.fees.maxFeeUnits < config.fees.minFeeUnits) fail("fees.maxFeeUnits cannot be below fees.minFeeUnits.");

  validateObject(config.hybrid, "config.hybrid");
  const hybridKeys = Object.keys(PROTOCOL_CONFIG.hybrid);
  for (const key of Object.keys(config.hybrid)) {
    if (!hybridKeys.includes(key)) fail(`Unknown hybrid config key: ${key}`);
  }
  for (const key of hybridKeys) {
    if (!Object.hasOwn(config.hybrid, key)) fail(`Missing hybrid config key: ${key}`);
    if (typeof config.hybrid[key] !== "boolean") fail(`config.hybrid.${key} must be a boolean.`);
  }

  return deepFreeze(structuredClone(config));
}

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

// Validated production singleton. Any conflict throws at module load.
export const VALIDATED_PROTOCOL_CONFIG = validateProtocolConfig(PROTOCOL_CONFIG);
