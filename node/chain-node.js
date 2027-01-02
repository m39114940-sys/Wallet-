// SNN network node: persistent chain, mempool, gossip, bounded incremental sync with legacy fallback, and multi-validator consensus.
// Production CLI startup supplies mutual TLS 1.3 with pinned validator certificates; plain HTTP is for tests only.
// The CLI requires encrypted validator keyfiles, but there is no OS/HSM-backed key store yet.
// Proposer order remains predictable (VRF is deliberately not active).
// Proposals and votes are retransmitted within a bounded recent-round window.
// Current peers validate only the missing suffix against the trusted local prefix; legacy peers still require full replay. No snapshot or pruning exists.

import { constants, fstatSync, lstatSync, mkdirSync, readFileSync, renameSync, existsSync, rmSync, openSync, fsyncSync, closeSync, writeSync } from "node:fs";
import os from "node:os";
import { RecordLog } from "../js/record-log.js";
import { StorageLock } from "./storage-lock.js";
import { loadOrCreateAdmissionSecret } from "./p2p-admission-secret-store.js";
import { DurableAdmissionReplayLedger } from "./durable-admission-replay-ledger.js";
import { formatStorageVerificationReport, recordStorageStartup } from "./storage-integrity-report.js";
import { createStoreRecovery, formatStoreRecoveryReport, nodeStoreDefinitions, StoreRecoveryError, STORE_RECOVERY_DEFAULTS } from "./store-recovery.js";
import { createGenerationStoreWriters, recordGeneration } from "./store-generations.js";
import { createAdmissionChallenge } from "./p2p-admission-hashcash.js";
import { P2P_ADMISSION_PURPOSES, admissionDifficultyBitsForPurpose, admissionPurposeForPath, isSessionAdmissionPath } from "./p2p-network-paths.js";
import { requireInboundAdmission } from "./p2p-request-admission.js";
import { normalizePeerSourceLimits, peerSourceKeyForAddress, selectDiverseTargets, PEER_SOURCE_LIMIT_DEFAULTS } from "./p2p-source-diversity.js";
import { samplePeers, verifyQuantumWalkSample } from "./hsp/quantum-walk-sampling.js";
import { createRoundBeacon } from "./round-beacon.js";
import { boundedJitter, staggeredDelay, jitteredRetryDelay } from "./p2p-timing-jitter.js";
import { MiningDistributor } from "./p2p-mining-distribution.js";
import { P2PDDoSGuard } from "./p2p-ddos-guard.js";
import { SecurityPipeline } from "./security-pipeline.js";
import { createPeerReputationLedger, offenseCodeForViolation } from "./peer-reputation.js";
import { FeeMarket } from "./fee-market.js";
import { RewardClaimStore } from "./reward-claim-store.js";
import { PhoneMiningSupervisor } from "./phone-mining-supervisor.js";
import { DurableMiningSubmissionStore } from "./mining-submission-store.js";
import { MiningJobRegistry } from "./mining-job-contract.js";
import { mineCandidateWithProvider } from "./external-mining-provider.js";
import { MiningP2PService } from "./mining-p2p-service.js";
import { signWorkMessage, verifyWorkMessageSignature } from "./p2p-mining-messages.js";
import { ExternalMinerHttpsTransport } from "./external-miner-https-transport.js";
import { ConsensusSafetyStore, hasFinalityOverrideProof } from "./consensus-safety.js";
import { NodeLifecycle } from "./node-lifecycle.js";
import { HealthStatus } from "./health-status.js";
import { ActivationLadder } from "./activation-ladder.js";
import { validateTestnetConfig } from "./testnet-config.js";
import { validateRoster, rosterEntries, authorityKey, AUTHORITIES } from "./authority-roster.js";
const BLOCK_LOG_DIR = "blocks-log";
const P2P_HELLO_ADMISSION_PURPOSE = "p2p-hello-v1";
import { join, dirname, resolve, basename } from "node:path";
import { createHash as nodeCreateHash, randomUUID } from "node:crypto";
import { createHash } from "../chain/pqc/hash-engine.js";
import { verifyHybridSignature, decodeHybridSignatureEnvelope } from "../chain/pqc/hybrid-signature.js";
import { channelPacketFromBase64 } from "./hybrid-message-channel.js";
import { workHash } from "../chain/pow.js";
import http from "node:http";
import https from "node:https";
import { peerRequest, isPinnedSocket, TLS_VERSION_OPTIONS } from "./tls.js";
import { Handshake } from "./handshake.js";
import { HybridPeerTransport, HYBRID_TRANSPORT_SUITE, HYBRID_TRANSPORT_VERSION, HybridTransportError } from "./hybrid-peer-transport.js";
import { RULES_HYBRID, withWorkAsync, expectedTarget, stateRootOf } from "../chain/core.js";
import { WitnessHighWaterStore } from "./witness-highwater-store.js";
import { UpdateService } from "./update-service.js";
import { decideAdoption, keepsCommittedPrefix } from "../chain/forkchoice.js";
import { PeerGuard } from "./guard.js";
import { PeerBook, PeerBookError } from "./peerbook.js";
import {
  P2PAbuseError,
  P2PConnectionLimiter,
  P2POutstandingLimiter,
  BoundedQueue,
  createConnectionRateLimiter,
  normalizeP2PAbuseLimits,
} from "./p2p-abuse-limits.js";
import { VALIDATED_PROTOCOL_CONFIG } from "./protocol-config.js";
import {
  EnvelopeReplayGuard,
  VerifiedIdentityQuota,
  BoundedPeerQueue,
} from "./protocol-envelope.js";
import { introduce } from "./handshake.js";
import { peerFingerprintOf } from "./tls.js";
import { handleRpc } from "./jsonrpc.js";
import { OwnerKeyRegistry, OwnerReplayGuard, OwnerKeyConsensusError } from "./owner-key-consensus.js";
import { ConsensusFinalityError } from "./consensus-finality.js";
import { ConsensusEconomicsIntegration, Stage5IntegrationError } from "./stage5-integration.js";
import { attachFeeModel } from "./fee-model-unified.js";

const MAX_AUTHENTICATED_PEERS = 1000;
const MAX_ADMISSION_SESSIONS = 4096;
import { LedgerError } from "../js/ledger.js";
import {
  ChainError,
  applyCommitted,
  attachStateRoot,
  buildBlock,
  checkEvmEntryShape,
  cloneState,
  applyUserTx,
  feeOf,
  evmChainIdOf,
  evmEntryId,
  evidenceKey,
  genesisBlock,
  genesisState,
  hasStateRoot,
  normalizeEvidence,
  isWithdrawal,
  normalizeTx,
  replayChain,
  replayChainAllowMissingCertificates,
  txId,
  verifyEvidence,
  MAX_CLOCK_DRIFT_MS,
} from "../chain/core.js";
import { Consensus } from "../chain/consensus.js";
import { importStateSnapshot } from "./state-snapshot.js";
import { validateChainId as validateTxChainId, TxReplayGuard } from "./tx-security.js";
import { normalizeElectionOptions } from "../chain/hybrid-elections.js";
import { applyTransferEntry } from "../evm/transfer.js";
import { applyEvmEntry } from "../evm/execute.js";
import { receiptsOfBlock, transactionsOfBlock, pendingTransaction, transactionHashOf } from "../chain/receipts.js";
import { EvmError } from "../evm/errors.js";
import { TESTNET_GAS_POLICY } from "../evm/params.js";
import { checkBlockGas } from "../evm/gas.js";
import { TxLifecycle } from "./tx-lifecycle.js";
import { TxTransitionLog } from "./tx-transition-log.js";
import { TxSettlementLog } from "./tx-settlement-log.js";
import { MempoolStore } from "./mempool-store.js";
import { atomicWriteFile } from "./atomic-store-file.js";
import { normalizeDurableStoreOptions } from "./durable-store-lifecycle.js";
import { readCrashSafeJson, ExternalAnchor } from "./storage-recovery.js";
import { executionFeeFor, DEFAULT_FEES_V11, orderMempoolTxs } from "../econ/fee-model.js";
import { recoverChainStorage } from "./chain-recovery.js";

const MAX_BODY_BYTES = 1_000_000;
const P2P_REQUEST_BODY_LIMIT = Symbol("p2pRequestBodyLimit");
const P2P_PRE_READ_RAW_BODY = Symbol("p2pPreReadRawBody");
const P2P_ADMISSION_SESSION = Symbol("p2pAdmissionSession");
const PEER_TIMEOUT_MS = 3000;
const MAX_MEMPOOL = 5000;
const MAX_EVM_PENDING_SUBMISSIONS = 256; // Bounds queued async EVM admission work per node.
const EVM_MEMPOOL_RECORD_KIND = "evm-entry";
const EVM_MEMPOOL_RECORD_KEYS = "entry|kind";
const MAX_MEMPOOL_BYTES = 8 * 1024 * 1024; // Per transaction pool; bounds retained serialized payload memory.
const MAX_MEMPOOL_BYTES_HARD_LIMIT = 64 * 1024 * 1024;
const TICK_MS = 50;
const DIAL_INTERVAL_MS = 10_000;
const DIALS_PER_ROUND = 4;
const MAX_PEER_LIST = 50;
const SYNC_COOLDOWN_MS = 2000; // at most one automatic sync per peer in this window
const RATE_PER_SEC = 200; // requests per second refilled per remote address
const RATE_BURST = 400;
const MAX_PAGE = 200; // maximum blocks per response page
const MAX_PAGE_BYTES = 4_000_000; // cap serialized block-page responses to bound memory and bandwidth
const MAX_SYNC_BLOCKS = 100_000;
const MAX_SYNC_BYTES = 64_000_000; // aggregate cap: a bounded number of blocks alone does not bound memory

// Persist file contents and directory-entry changes on POSIX filesystems. Windows does not
// expose directory fsync through Node consistently; file fsync is still used there.
function syncFile(path) {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function syncDirectory(path) {
  if (process.platform === "win32") return;
  syncFile(path);
}

function readRegularFile(path) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error("ملف السلسلة يجب أن يكون ملفاً عادياً وليس رابطاً رمزياً.");
  }
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile() || process.platform !== "win32" && (opened.dev !== stat.dev || opened.ino !== stat.ino)) throw new Error("ملف السلسلة ليس الملف العادي الذي تم فحصه.");
    return readFileSync(fd, "utf8");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const byEvidenceKey = (a, b) => (evidenceKey(a) < evidenceKey(b) ? -1 : 1);

export class ChainNode {
  #feeOpRecorded = new Set();
  // validator: { publicKey, privateKeyDer } or null. A node without a validator key relays and verifies only.
  // storage: "json" (default, chain.json rewritten on every change) or "log" (blocks appended to blocks-log/).
  constructor({ dataDir, genesis, validator = null, tlsIdentity = null, nodeIdentity = null, trustedNodes = new Map(), selfUrl = null, roundMs = 1000, lossRate = 0, lossSeed = null, log = () => {}, storage = "json", syncIntervalMs = 30_000, syncTimeoutMs = 30_000, externalMiningProvider = null, peerMining = false, maxMempoolBytes = MAX_MEMPOOL_BYTES, testnetConfig = null, config = null, activationLevel, featureFlags = {}, economicsEnabled = false, enabled = false, healthOptions = {}, p2pAbuseLimits = null, authorityRoster = null, authorityRosterPath = null, keystoreProvider = null, keystore = null, keyProvider = null, peerSourceLimits = null, hybridTransport = null, requireEncryption = undefined, anchorPath = null, externalAnchor = null, maxTxTransitionEntries, maxTxTransitionBytes, maxTxSettlementEntries, maxTxSettlementBytes, maxMempoolEntries, maxWitnessEntries, maxWitnessBytes, maxAdmissionLedgerEntries, maxAdmissionLedgerBytes, maxMiningLeaseEntries, maxMiningLeaseBytes, maxEvidenceEntries, maxEvidenceBytes, auditRetentionDepth, sealedSegmentMaxEntries, delayMs = 0, delayJitter = false, duplicateRate = 0, reorderWindowMs = 0, electionRule, electionMinimumStake, electionValidatorCount, ownerKeys = null, ownerThreshold = null, ownerEnabled = true, snapshotPath = null, snapshot = null, snapshotDir = null }) {
    if (storage !== "json" && storage !== "log") throw new Error("نوع التخزين غير معروف.");
    this.p2pAbuseLimits = normalizeP2PAbuseLimits(p2pAbuseLimits ?? {});
    this.peerSourceLimits = normalizePeerSourceLimits(peerSourceLimits ?? {});
    // Hybrid transport wiring (B14).
    this.hybridTransportConfig = hybridTransport;
    this.hybridTransport = null;
    this.hybridPeerTransport = null;
    this.peerHybridKeys = new Map(); // url -> peerId
    if (hybridTransport instanceof HybridPeerTransport) {
      this.hybridTransport = hybridTransport;
      this.hybridPeerTransport = hybridTransport;
    }
    if (hybridTransport && hybridTransport.enabled) {
      const cfg = hybridTransport;
      let localKeys = cfg.localKeys;
      let localSecret = cfg.localSecret;
      if (!localKeys || !localSecret) {
        throw new HybridTransportError("HYBRID_TRANSPORT_REQUIRED", "hybrid channel required but absent");
      }
      this.hybridTransport = new HybridPeerTransport({
        localKeys,
        localSecret,
        suite: cfg.suite,
        maxEnvelopeBytes: cfg.maxEnvelopeBytes,
        ratePerSec: cfg.ratePerSec,
        rateBurst: cfg.rateBurst,
        maxConcurrentJobsPerMiner: cfg.maxConcurrentJobsPerMiner,
        now: cfg.now,
        requireSignedShares: true,
        minerKeys: cfg.minerKeys,
        dataDir: cfg.dataDir ?? dataDir,
        rotationWindowMs: cfg.rotationWindowMs,
        fs: cfg.fs,
      });
      this.hybridPeerTransport = this.hybridTransport;
      this.hybridTransportConfig = { ...cfg, enabled: true, localKeys, localSecret };
    } else if (hybridTransport && (hybridTransport.localKeys || hybridTransport.localSecret)) {
      // Allow constructing a transport from a config even when enabled is omitted.
      const cfg = hybridTransport;
      this.hybridTransport = new HybridPeerTransport({
        localKeys: cfg.localKeys,
        localSecret: cfg.localSecret,
        suite: cfg.suite,
        maxEnvelopeBytes: cfg.maxEnvelopeBytes,
        ratePerSec: cfg.ratePerSec,
        rateBurst: cfg.rateBurst,
        maxConcurrentJobsPerMiner: cfg.maxConcurrentJobsPerMiner,
        now: cfg.now,
        requireSignedShares: true,
        minerKeys: cfg.minerKeys,
        dataDir: cfg.dataDir ?? dataDir,
        rotationWindowMs: cfg.rotationWindowMs,
        fs: cfg.fs,
      });
      this.hybridPeerTransport = this.hybridTransport;
    }
    if (!Number.isSafeInteger(syncIntervalMs) || syncIntervalMs < 1) throw new TypeError("syncIntervalMs must be a positive safe integer");
    const resolvedSyncTimeoutMs = (syncTimeoutMs === undefined || syncTimeoutMs === null) ? 30_000 : Number(syncTimeoutMs);
    if (!Number.isSafeInteger(resolvedSyncTimeoutMs) || resolvedSyncTimeoutMs < 100) throw new TypeError("syncTimeoutMs must be a positive safe integer of at least 100");
    this.syncTimeoutMs = resolvedSyncTimeoutMs;
    if (!Number.isSafeInteger(maxMempoolBytes) || maxMempoolBytes < 1 || maxMempoolBytes > MAX_MEMPOOL_BYTES_HARD_LIMIT) throw new TypeError("maxMempoolBytes must be a positive safe integer no greater than 64 MiB");
    this.syncIntervalMs = syncIntervalMs;
    this.maxMempoolBytes = maxMempoolBytes;
    // Validate the opt-in election rule before any Genesis, key, or storage work.
    // The default is the existing legacy proposer rule.
    this.electionOptions = normalizeElectionOptions({
      electionRule, electionMinimumStake, electionValidatorCount,
    });
    // Validate all durable-store budgets before any genesis, key, or storage work.
    this.durableStoreOptions = normalizeDurableStoreOptions({
      maxTxTransitionEntries, maxTxTransitionBytes, maxTxSettlementEntries,
      maxTxSettlementBytes, maxMempoolEntries, maxWitnessEntries, maxWitnessBytes,
      maxAdmissionLedgerEntries, maxAdmissionLedgerBytes, maxMiningLeaseEntries,
      maxMiningLeaseBytes, maxEvidenceEntries, maxEvidenceBytes,
      auditRetentionDepth, sealedSegmentMaxEntries,
    });
    if (externalMiningProvider !== null && typeof externalMiningProvider !== "function") {
      throw new TypeError("externalMiningProvider must be a function or null");
    }
    this.externalMiningProvider = externalMiningProvider;
    // Peer mining is opt-in: when it is off the node never waits on a peer for work.
    if (typeof peerMining !== "boolean") throw new TypeError("peerMining must be a boolean");
    this.peerMiningEnabled = peerMining;
    this.miningP2PService = null;
    this.phoneMiningSupervisor = null;
    this.externalMinerTransport = null;
    this.syncRunning = false;
    this.lastSyncError = null;
    this.storage = storage;
    this.blockLog = null; // RecordLog of blocks, opened in log mode
    this.loggedCount = 0; // how many blocks of this.blocks are already in the log
    this.loggedHash = null; // hash of the last logged block
    this.tlsIdentity = tlsIdentity; // { key, cert } PEM, presented to peers
    this.nodeIdentity = nodeIdentity; // { publicKey, privateKeyDer, nodeId }: Ed25519 identity of this node
    this.handshake = new Handshake({ chainId: genesis.chainId, verifierId: nodeIdentity?.nodeId ?? "none" });
    this.authenticatedPeers = new Map(); // nodeId -> { publicKey, at }: peers that proved their key
    this.authenticatedPeerCertificates = new Map(); // pinned TLS fingerprint -> one authenticated nodeId
    this.authenticatedPeerSources = new Map(); // source bucket -> authenticated peer count
    this.lossRate = lossRate; // TESTING ONLY: fraction of outbound peer requests dropped at random
    this.delayMs = Number(delayMs) || 0; // TESTING ONLY: max delay applied to outbound peer requests
    this.delayJitter = Boolean(delayJitter); // TESTING ONLY: random delay within [0, delayMs]
    this.duplicateRate = Number(duplicateRate) || 0; // TESTING ONLY: probability of sending a duplicate
    this.reorderWindowMs = Number(reorderWindowMs) || 0; // TESTING ONLY: reorder window (uses jitter)
    if (this.delayMs < 0) this.delayMs = 0;
    if (this.duplicateRate < 0) this.duplicateRate = 0;
    if (this.duplicateRate > 1) this.duplicateRate = 1;
    if (this.reorderWindowMs < 0) this.reorderWindowMs = 0;
    const seed = (lossSeed === null || lossSeed === undefined)
      ? (Number(process.env.SNN_LOSS_SEED) || 0)
      : Number(lossSeed);
    this.lossSeed = Number.isFinite(seed) ? seed : 0;
    // Seeded PRNG so the loss schedule is reproducible across runs (determinism for tests/CI).
    let s = this.lossSeed >>> 0;
    this.lossRng = () => {
      s = (s + 0x6D2B79F5) >>> 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    this.dataDir = resolve(dataDir);
    this.storageLock = new StorageLock(this.dataDir);
    this.externalAnchor = externalAnchor instanceof ExternalAnchor ? externalAnchor : new ExternalAnchor(anchorPath || join(dirname(this.dataDir), `.snn-external-anchor-${basename(this.dataDir)}-${genesis.chainId}.json`));
    this.admissionSecret = null; // verifier-only local secret; mandatory admission currently protects POST /hello.
    this.admissionSessions = new Set(); // pinned TLS fingerprints admitted for gossip by one consumed proof
    this.admissionReplayLedger = null; // opened only while the node owns its exclusive data-directory lock.
    this.miningSubmissionStore = null;
    this.miningJobRegistry = null;
    this.closing = false;
    this.closed = false;
    this.miningAbortController = new AbortController();
    // A node may start serving or signing only after init() has fully succeeded.
    this.initialized = false;
    this.activeSyncs = new Set();
    this.syncTasks = new Map(); // one in-flight chain sync per configured peer
    this.genesis = genesis;
    this.snapshotPath = snapshotPath || snapshot || snapshotDir || null;
    this.validator = validator;
    this.selfUrl = selfUrl;
    this.log = log;
    this.peers = new Set();
    this.allowed = new Set(); // peers named by the operator; nothing learned from the network adds to this
    this.blocks = [];
    this.state = null;
    this.mempool = new Map();
    this.mempoolBytes = 0;
    this.catchUpAttempts = 0;
    this.catchUpFailures = 0;
    this.stalledHeads = 0;
    // Incremental SNN mempool state: clone confirmed state once, then apply accepted pending txs in order.
    // Rebuilt after every commit or chain adoption; avoids O(ledger-size) cloning for each submission.
    this.mempoolState = null;
    this.mempoolStateHeight = null; // tip height the pending cache was rebuilt from; null when there is no cache
    this.evmMempool = new Map(); // signed EVM transfers waiting for a block; only on state-root-enabled chains
    this.evmMempoolBytes = 0;
    this.evmMempoolState = null; // confirmed EVM state plus accepted pending transfers, rebuilt after commits/adoption
    this.evmSubmissionQueue = Promise.resolve(); // serializes async contract admission into the shadow state
    this.evmPendingSubmissions = 0;
    this.evmReceipts = new Map(); // transaction hash -> receipt, derived from the blocks (see syncReceiptIndex)
    this.evmTransactions = new Map(); // transaction hash -> transaction object, derived from the blocks
    this.evmResultsByHash = new Map(); // block hash -> EVM execution results used to build receipts
    this.snnTransactions = new Map(); // canonical SNN tx id -> committed block location
    // One explicit transaction lifecycle with a durable transition log created in init().
    this.txLifecycle = new TxLifecycle();
    this.txTransitionLog = null;
    this.feeHolds = new Map();
    this.feeHoldsPath = null;
    this.txSettlementLog = null;
    this.mempoolStore = null;
    // Durable witness high-water journal; created in init() once the data directory is locked.
    this.witnessHighWater = null;
    // Durable signed-update trust state; created in init() once the data directory is locked.
    this.updateService = null;
    this.receiptIndex = { height: -1, hash: null }; // last block indexed
    this.evidence = new Map(); // evidenceKey -> verified evidence, waiting for a block
    this.evidenceValidators = new Set(); // one pending proof per validator is sufficient to jail it
    this.queue = Promise.resolve();
    this.chainMutation = Promise.resolve(); // serialize durable chain-tip changes with sync adoption
    this.consensus = new Consensus({ node: this, keys: validator, roundMs });
    this.timer = null;
    this.mempoolGossipTimer = null;
    this.lastError = null;
    // A persistence error is fail-stop: never continue consensus with uncertain disk state.
    this.storageFault = null;
    this.syncedAt = new Map(); // peer url -> time of the last automatic sync
    // Trust anchors: the TLS fingerprints of the genesis validators. A peer must present one of these.
    this.pins = new Set(genesis.validators.map((v) => v.tlsFingerprint).filter((f) => f !== null));
    this.trustedNodes = trustedNodes;
    for (const entry of trustedNodes.values()) this.pins.add(entry.tlsFingerprint);
    this.peerBook = new PeerBook({
      trusted: new Map(trustedNodes),
      selfUrl,
      maxActivePerSource: this.peerSourceLimits.maxActivePeersPerSource,
      maxCandidatesPerSource: this.peerSourceLimits.maxCandidatesPerSource,
      maxCandidatesPerSubnet: this.peerSourceLimits.maxCandidatesPerSubnet,
    });
    // Stage 6 wiring: lifecycle, health, activation ladder. Fail-closed defaults.
    this.testnetConfig = testnetConfig ?? config ?? null;
    this.authorityRoster = authorityRoster;
    this.authorityRosterPath = authorityRosterPath;
    this.authorityRosterValidated = null;
    this.authorityKeys = null;
    this.keystoreProvider = keystoreProvider ?? keystore ?? keyProvider ?? null;
    this.ownerKeys = Array.isArray(ownerKeys) ? ownerKeys : [];
    this.ownerThreshold = Number.isSafeInteger(ownerThreshold) && ownerThreshold >= 2 ? ownerThreshold : 2;
    this.ownerRegistry = new OwnerKeyRegistry({ threshold: this.ownerThreshold, keys: this.ownerKeys });
    this.ownerReplayGuard = new OwnerReplayGuard({ filePath: dataDir ? join(dataDir, "owner-replay-guard.json") : null });
    this.txReplayGuard = new TxReplayGuard({
      maxEntries: 100000,
      ttlMs: 0,
      isDurable: (chainId, id) => this.#isDurableReplay(chainId, id),
    });
    this.stage5 = new ConsensusEconomicsIntegration({ enabled: ownerEnabled !== false, featureFlags: { consensusFinality: ownerEnabled !== false }, dataDir });
    this.activationLevel = Number.isInteger(activationLevel) ? activationLevel : (this.testnetConfig?.activationLevel ?? 0);
    this.featureFlags = featureFlags ?? {};
    this.config = config ?? {};
    this.p2pConfig = (this.config && typeof this.config === "object" && this.config.p2p && typeof this.config.p2p === "object") ? this.config.p2p : {};
    if (requireEncryption !== undefined) this.requireEncryption = requireEncryption !== false;
    else if (featureFlags && featureFlags.requireEncryption !== undefined) this.requireEncryption = featureFlags.requireEncryption !== false;
    else if (this.p2pConfig.requireEncryption !== undefined) this.requireEncryption = this.p2pConfig.requireEncryption !== false;
    else this.requireEncryption = true;
    this.economicsEnabled = economicsEnabled || enabled || false;
    this.activation = new ActivationLadder({ level: this.activationLevel });
    this.activationLadder = this.activation;
    this.health = new HealthStatus(healthOptions ?? {});
    this.healthStatus = this.health;
    this.lifecycle = new NodeLifecycle({
      dataDir: this.dataDir,
      enabled: this.economicsEnabled,
      featureFlags: this.featureFlags,
      config: this.testnetConfig,
    });
    this.nodeLifecycle = this.lifecycle;
  }

  // A peer is active only after a pinned TLS connection and a successful identity challenge.
  async connectPeer(url) {
    if (!this.nodeIdentity) throw new Error("connectPeer needs a node identity");
    const { peerId, peerPublicKey, peerFingerprint } = await introduce({ url, identity: this.nodeIdentity, chainId: this.genesis.chainId, pins: this.pins, tlsIdentity: this.tlsIdentity });
    const trusted = this.peerBook.trusted.get(peerId);
    if (!trusted) throw new PeerBookError("UNTRUSTED_NODE", "node identity is not in the trust list");
    const expectedPublicKey = typeof trusted === "string" ? trusted : trusted.publicKey;
    if (expectedPublicKey !== peerPublicKey) throw new PeerBookError("ID_MISMATCH", "peer public key does not match the operator trust entry");
    if (typeof trusted !== "string" && trusted.tlsFingerprint !== peerFingerprint) {
      throw new PeerBookError("TLS_PIN_MISMATCH", "peer TLS certificate does not match the operator trust entry");
    }
    this.peerBook.admit(url, peerId);
    this.peers.add(this.peerBook.normalize(url));
    if (this.hybridTransport) {
      try {
        const res = await peerRequest({ url, path: "/hybrid/keys", pins: this.pins, identity: this.tlsIdentity, timeoutMs: PEER_TIMEOUT_MS });
        const keys = res?.body?.keys ?? res?.body;
        if (keys) this.hybridTransport.handshake(url, keys);
        this.peerHybridKeys.set(url, url);
      } catch (e) {
        // Hybrid handshake is best-effort on connect; failure is surfaced by later message attempts.
      }
    }
    return peerId;
  }

  async maintainPeers() {
    if (this.dialing || this.closing || this.closed) return;
    this.dialing = true;
    try {
      // Rotate across trusted and learned addresses together. A fixed-order list would
      // permanently starve later peers (and all learned candidates) when early peers stay offline.
      const candidates = new Set(this.peerBook.candidateUrls());
      const availableTargets = [...new Set([
        ...[...this.trustedNodes.values()].map((entry) => entry.url).filter(Boolean),
        ...candidates,
      ])].filter((url) => !this.peerBook.isActive(url));
      const targets = selectDiverseTargets(availableTargets, {
        maxPerSource: this.peerSourceLimits?.maxOutboundTargetsPerSource ?? PEER_SOURCE_LIMIT_DEFAULTS.maxOutboundTargetsPerSource,
      });
      if (targets.length > 0) {
        const start = (this.dialCursor ?? 0) % targets.length;
        const attempts = Math.min(DIALS_PER_ROUND, targets.length);
        for (let i = 0; i < attempts; i += 1) {
          const url = targets[(start + i) % targets.length];
          await this.connectPeer(url).catch(() => {
            if (candidates.has(url)) this.peerBook.reject(url);
          });
        }
        this.dialCursor = (start + attempts) % targets.length;
      }
      for (const url of this.peerBook.activeUrls()) {
        const res = await peerRequest({ url, path: "/peers", pins: this.pins, identity: this.tlsIdentity, timeoutMs: PEER_TIMEOUT_MS }).catch(() => null);
        if (res?.status === 200 && Array.isArray(res.body?.peers)) {
          this.peerBook.setSelf(this.selfUrl);
          this.peerBook.learn(res.body.peers.slice(0, MAX_PEER_LIST));
        } else if (!this.allowed.has(url)) {
          // A discovered peer that no longer answers is removed from broadcasts and
          // returned to the bounded candidate pool so a later maintenance round can retry it.
          this.peerBook.drop(url);
          this.peers.delete(url);
          this.peerBook.learn([url]);
        }
      }
    } finally { this.dialing = false; }
  }

  // Message-triggered syncs are rate limited per peer; the periodic scheduler provides eventual catch-up.
  async syncIfDue(url) {
    if (!this.isAllowedPeer(url)) return { adopted: false, skipped: true };
    const last = this.syncedAt.get(url) ?? 0;
    if (Date.now() - last < SYNC_COOLDOWN_MS) return { adopted: false, skipped: true };
    this.syncedAt.set(url, Date.now());
    return this.sync(url);
  }

  // Every state change runs through this queue, so no two handlers interleave across awaits.
  assertStorageHealthy() {
    if (this.storageFault != null) {
      throw new ChainError("STORAGE_FAULT", "توقفت العقدة بعد فشل حفظ السلسلة؛ يلزم فحص التخزين وإعادة تشغيل العقدة.");
    }
  }

  run(fn) {
    if (this.closing || this.closed) {
      return Promise.reject(new Error("لا يمكن تنفيذ عملية على عقدة قيد الإغلاق أو مغلقة."));
    }
    const result = this.queue.then(() => {
      this.assertStorageHealthy();
      return fn();
    });
    this.queue = result.catch(() => {});
    return result;
  }

  // Serializes only the final durable chain mutation; network downloads stay outside this lock.
  // A failed mutation must not poison the queue: otherwise every later commit or sync adoption
  // waits on a promise that never settles and the node stops making progress.
  withChainMutation(fn) {
    const previous = this.chainMutation ?? Promise.resolve();
    let release;
    const current = new Promise((resolve) => { release = resolve; });
    this.chainMutation = previous.then(() => current, () => current);
    const result = previous.then(() => fn(), () => fn());
    return result.finally(release);
  }

  start() {
    if (this.closing || this.closed) throw new Error("لا يمكن بدء عقدة قيد الإغلاق أو مغلقة.");
    if (!this.initialized) throw new Error("لا يمكن تشغيل العقدة قبل اكتمال التهيئة بنجاح.");
    this.assertStorageHealthy();
    if (this.lifecycle && !this.lifecycle.isRunning()) {
      try { this.lifecycle.start(); } catch (e) { if (this.health) this.health.recordError(e); throw e; }
    }
    if (this.health) this.health.setMetric("startedAt", Date.now());
    if (this.validator && !this.consensusSafety) throw new Error("لا يمكن تشغيل مدقق دون سجل أمان الإجماع الدائم.");
    if (this.timer || this.dialTimer || this.syncTimer) return;
    if (this.miningAbortController.signal.aborted) this.miningAbortController = new AbortController();
    this.dialTimer = setInterval(() => this.maintainPeers().catch(() => {}), DIAL_INTERVAL_MS);
    this.mempoolGossipTimer = setInterval(() => {
      if (this.closing || this.closed) return;
      try { for (const tx of this.mempool.values()) this.gossip("/tx", tx); } catch {}
    }, 2000);
    this.syncTimer = setInterval(() => {
      if (this.syncRunning || this.closing || this.closed) return;
      this.syncRunning = true;
      Promise.resolve()
        .then(() => this.syncFromPeers({ maxDurationMs: 10_000 }))
        .then(() => { this.lastSyncError = null; })
        .catch((err) => {
          if (this.storageFault !== null || err?.code === "STORAGE_FAULT") {
            this.stop();
            return;
          }
          const message = err?.message ?? String(err);
          if (message !== this.lastSyncError) this.log("sync: " + message);
          this.lastSyncError = message;
        })
        .finally(() => {
          this.syncRunning = false;
          // Reclaim expired mining submissions once per sync cycle; a failure must not stop syncing.
          try {
            this.miningSubmissionStore?.compact();
          } catch (err) {
            this.log("mining submission journal compaction skipped: " + (err?.message ?? String(err)));
          }
        });
    }, this.syncIntervalMs);
    this.timer = setInterval(() => {
      try { this.phoneMiningSupervisor?.tick(); } catch { /* ignore */ }
      this.run(() => this.consensus.tick()).catch((err) => {
        // The same error would repeat every tick, so log it only when it changes.
        if (err.message !== this.lastError) this.log(`consensus: ${err.message}`);
        this.lastError = err.message;
      });
    }, TICK_MS);
  }

  stop() {
    this.miningAbortController?.abort();
    this.miningP2PService?.close();
    if (this.dialTimer) clearInterval(this.dialTimer);
    this.dialTimer = null;
    if (this.mempoolGossipTimer) clearInterval(this.mempoolGossipTimer);
    this.mempoolGossipTimer = null;
    if (this.syncTimer) clearInterval(this.syncTimer);
    this.syncTimer = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // ---------- Startup and persistence ----------

  loadAuthorityRoster() {
    let candidate = this.authorityRoster;
    if (candidate == null) candidate = this.authorityRosterPath;
    if (candidate == null && this.testnetConfig && typeof this.testnetConfig === "object") {
      candidate = this.testnetConfig.authorityRoster ?? this.testnetConfig.authorityRosterPath;
    }
    if (candidate == null && this.config && typeof this.config === "object") {
      candidate = this.config.authorityRoster ?? this.config.authorityRosterPath;
    }
    // No roster configured: keep legacy behaviour with a clear warning.
    if (candidate == null) {
      this.authorityRosterValidated = null;
      this.authorityKeys = null;
      try { this.log("WARNING: no authority roster configured; running in legacy mode (authorities not enforced)"); } catch { /* ignore */ }
      return;
    }
    // Resolve a path string into a parsed object.
    if (typeof candidate === "string") {
      let raw;
      try {
        raw = readFileSync(candidate, "utf8");
      } catch (err) {
        const e = new Error("BAD_ROSTER");
        e.code = "BAD_ROSTER";
        e.cause = err;
        throw e;
      }
      let parsed;
      try { parsed = JSON.parse(raw); } catch (err) {
        const e = new Error("BAD_ROSTER");
        e.code = "BAD_ROSTER";
        e.cause = err;
        throw e;
      }
      candidate = parsed;
    }
    let validated;
    try {
      validated = validateRoster(candidate);
    } catch (err) {
      const e = new Error("BAD_ROSTER");
      e.code = "BAD_ROSTER";
      e.cause = err;
      throw e;
    }
    this.authorityRosterValidated = validated;
    const entries = (validated && validated.entries) ? validated.entries : rosterEntries(candidate);
    const keys = {};
    for (const role of AUTHORITIES) {
      const entry = entries[role];
      keys[role] = entry ? (entry.key ?? entry.keyId ?? entry.publicKey ?? entry.authorityKeyId ?? entry.identity ?? entry.keyIdentity ?? null) : null;
      if (keys[role] != null) keys[role] = String(keys[role]);
    }
    this.authorityKeys = keys;
    // Bind authorities to their actual keys when present: a mismatch refuses startup.
    if (this.validator && keys.CONSENSUS && this.validator.publicKey && String(this.validator.publicKey) !== String(keys.CONSENSUS)) {
      const e = new Error("BAD_ROSTER");
      e.code = "BAD_ROSTER";
      throw e;
    }
    if (this.nodeIdentity && keys.NETWORK) {
      const netKey = this.nodeIdentity.publicKey ?? this.nodeIdentity.nodeId;
      if (netKey && String(netKey) !== String(keys.NETWORK)) {
        const e = new Error("BAD_ROSTER");
        e.code = "BAD_ROSTER";
        throw e;
      }
    }
  }

  async init() {
    if (this.closing || this.closed) throw new Error("لا يمكن تهيئة عقدة قيد الإغلاق أو مغلقة.");
    if (this.storageLock.token !== null) throw new Error("تم تهيئة العقدة وقفل التخزين مملوك بالفعل.");
    // Authority roster: fail closed before any work if a roster is configured but invalid or missing.
    this.loadAuthorityRoster();
    // Stage 6: fail-closed testnet config validation before touching storage.
    if (this.testnetConfig !== null) {
      this.testnetConfig = validateTestnetConfig(this.testnetConfig);
      if (Number.isInteger(this.testnetConfig.activationLevel)) {
        this.activationLevel = this.testnetConfig.activationLevel;
        this.activation = new ActivationLadder({ level: this.activationLevel });
        this.activationLadder = this.activation;
      }
    }
    this.storageLock.acquire();
    this.dataDir = this.storageLock.dataDirectory;
    const resourceAdapter = {
      read: () => {
        try {
          const cpus = os.cpus() || [];
          const load = os.loadavg ? (os.loadavg()[0] || 0) : 0;
          const cpuCount = cpus.length || 1;
          const cpuLoad = cpuCount > 0 ? Math.min(1, Math.max(0, load / cpuCount)) : 0;
          return {
            availableMemoryBytes: os.freemem ? os.freemem() : 0,
            freeMemoryBytes: os.freemem ? os.freemem() : 0,
            cpuLoad,
            batteryLevel: 1,
            charging: true,
            thermalState: "normal",
            cpuCount,
          };
        } catch {
          return { availableMemoryBytes: 0, freeMemoryBytes: 0, cpuLoad: 0, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 1 };
        }
      },
    };
    const phonePolicy = (this.testnetConfig && typeof this.testnetConfig === "object" && this.testnetConfig.phoneMining && typeof this.testnetConfig.phoneMining === "object")
      ? this.testnetConfig.phoneMining : {};
    this.phoneMiningSupervisor = new PhoneMiningSupervisor({
      filePath: join(this.dataDir, "phone-mining-supervisor.json"),
      resourceAdapter,
      logger: this.log,
      policy: phonePolicy,
      maxCpuShare: phonePolicy.maxCpuShare,
      minFreeMemoryBytes: phonePolicy.minFreeMemoryBytes,
      thermalStopState: phonePolicy.thermalStopState,
      minBatteryLevel: phonePolicy.minBatteryLevel,
    });
    try { this.phoneMiningSupervisor.start({}); } catch (e) { this.log("phone-mining supervisor start skipped: " + (e?.message ?? String(e))); }
    attachFeeModel(this, { filePath: join(this.dataDir, "fee-ops.jsonl") });
    this.#feeOpRecorded = new Set((this.feeModel?.getOps() ?? []).map((op) => op.txHash).filter(Boolean));
    // Create lifecycle with the resolved (locked) data directory.
    this.lifecycle = new NodeLifecycle({
      dataDir: this.dataDir,
      enabled: this.economicsEnabled,
      featureFlags: this.featureFlags,
      config: this.testnetConfig,
    });
    this.nodeLifecycle = this.lifecycle;
    try {
      this.lifecycle.init(this.testnetConfig ? validateTestnetConfig : undefined);
      this.lifecycle.recover();
      // B131: recover declared durable stores before the chain store, tx logs
      // and peer reputation ledger are loaded. Required failures stop startup.
      this.storeRecovery = createStoreRecovery({
        dataDir: this.dataDir,
        stores: nodeStoreDefinitions({ dataDir: this.dataDir }),
        now: () => Date.now(),
        // Recovery restores a store only from a verified generation. When none
        // exists it leaves the bad file in place and reports the condition, so
        // the store's own loader below still refuses startup with its stable
        // legacy error code (and records it in health metrics) as before.
        deferToLoader: true,
      });
      const recoveryReport = this.storeRecovery.recover();
      this.storageRecoveryReport = recoveryReport;
      this.log(formatStoreRecoveryReport(recoveryReport));
      if (!recoveryReport.ok) {
        const failed = recoveryReport.stores.find((entry) => entry.status === "unrecoverable" && entry.required);
        const recoveryError = new StoreRecoveryError(
          failed?.errorCode ?? "STORE_RECOVERY_NO_VALID_GENERATION",
          "Store recovery failed closed.",
        );
        recoveryError.report = recoveryReport;
        throw recoveryError;
      }
      // B130: load durable peer reputation before any P2P work. A corrupt or
      // unsafe store fails closed exactly like the other durable stores.
      this.peerReputationPath = join(this.dataDir, "peer-reputation.json");
      this.peerReputation = createPeerReputationLedger({
        store: this.peerReputationPath,
        generations: { schema: "snn-peer-reputation-v1", version: 1 },
      });
      if (existsSync(this.peerReputationPath)) this.peerReputation.load();
      this.feeHoldsPath = join(this.dataDir, "fee-holds.json");
      this.#loadFeeHolds();
      // An independent witness journal: every signing intent is fsynced here before the
      // signer runs, and a restart refuses to sign below the highest recorded slot.
      const storageVerification = (this.storageVerification = []);
      const storageIdentity = this.genesis.chainId + "|" + (this.nodeIdentity?.nodeId ?? "self");
      try {
        recordStorageStartup(storageVerification, "witness-highwater", () => {
          this.witnessHighWater = new WitnessHighWaterStore(join(this.dataDir, "witness-highwater.log"), {
            storageLock: this.storageLock,
            chainId: this.genesis.chainId,
            maxEntries: this.durableStoreOptions.maxWitnessEntries,
            maxBytes: this.durableStoreOptions.maxWitnessBytes,
          });
          this.witnessHighWater.load();
          return this.witnessHighWater.verificationSummary();
        });
      } catch (error) {
        this.log(formatStorageVerificationReport(storageVerification));
        throw error;
      }
      this.updateService = new UpdateService({ dataDir: this.dataDir, storageLock: this.storageLock });
      this.updateService.load();
      // Storage recovery before any read: restore a corrupt chain.json from its verified backup,
      // or cut a torn last line off the block log. Fail closed when nothing valid can be restored.
      recoverChainStorage(this.dataDir, { storageLock: this.storageLock, log: this.log });

      // Load a stable verifier secret only after acquiring the exclusive node data-directory lock.
      // Startup fails closed if the secret is missing-but-uncreatable, malformed, or unsafe.
      this.admissionSecret = loadOrCreateAdmissionSecret(this.dataDir, { storageLock: this.storageLock });
      try {
        recordStorageStartup(storageVerification, "admission-replay-ledger", () => {
          this.admissionReplayLedger = new DurableAdmissionReplayLedger(
            join(this.dataDir, "p2p-admission-replay.log"),
            {
              storageLock: this.storageLock,
              identity: storageIdentity,
              maxRecords: this.durableStoreOptions.maxAdmissionLedgerEntries,
              maxFileBytes: this.durableStoreOptions.maxAdmissionLedgerBytes,
            },
          );
          return this.admissionReplayLedger.verificationSummary();
        });
      } catch (error) {
        this.log(formatStorageVerificationReport(storageVerification));
        throw error;
      }
      this.miningSubmissionStore = new DurableMiningSubmissionStore(this.dataDir, { storageLock: this.storageLock });
      // Reclaim the space of submissions whose jobs have already expired; without this the journal
      // would fill its capacity and pause mining acceptance forever.
      try {
        this.miningSubmissionStore.compact();
      } catch (err) {
        this.log("mining submission journal compaction skipped: " + (err?.message ?? String(err)));
      }
      this.miningJobRegistry = new MiningJobRegistry({ submissionStore: this.miningSubmissionStore });
      if (this.peerMiningEnabled) {
        this.miningP2PService = new MiningP2PService({
          registry: this.miningJobRegistry,
          chainId: this.genesis.chainId,
          genesisHash: this.blocks[0]?.hash ?? genesisBlock(this.genesis).hash,
          selfNodeId: this.nodeIdentity?.nodeId ?? "self-node",
          send: (url, path, body) => this.post(url, path, body),
          signMessage: async (message) => {
            if (!this.nodeIdentity?.privateKeyDer) return null;
            return signWorkMessage(message, this.nodeIdentity.privateKeyDer);
          },
          log: this.log,
        });
      }
      const chainPath = join(this.dataDir, "chain.json");
      const snapshotManifestPath = join(this.dataDir, "snapshot-manifest.json");
      if (this.snapshotPath) {
        await importStateSnapshot({
          sourceDir: this.snapshotPath,
          dataDir: this.dataDir,
          config: this.genesis,
          overwrite: true,
        });
      } else if (!existsSync(chainPath) && existsSync(snapshotManifestPath)) {
        await importStateSnapshot({
          sourceDir: this.dataDir,
          dataDir: this.dataDir,
          config: this.genesis,
          overwrite: true,
        });
      }
      if (this.storage === "log") await this.recoverBlockLog();
      if (this.storage === "log" && existsSync(join(this.dataDir, BLOCK_LOG_DIR))) {
        this.blockLog = new RecordLog(join(this.dataDir, BLOCK_LOG_DIR));
        const blocks = this.blockLog.readAll();
        this.state = await replayChainAllowMissingCertificates(blocks, this.genesis);
        this.assertReplayedStateRoot(blocks, this.state);
        if (this.state.evmExecutionResultsByHash) this.evmResultsByHash = this.state.evmExecutionResultsByHash;
        this.blocks = blocks;
        this.loggedCount = blocks.length;
        this.loggedHash = blocks[blocks.length - 1].hash;
        await this.initializeTxLifecycle(this.blocks, storageVerification);
        this.checkExternalAnchor();
        await this.initializeConsensusSafety();
        this.syncReceiptIndex();
        this.initialized = true;
        return;
      }
      if (!existsSync(chainPath)) {
        this.blocks = [genesisBlock(this.genesis)];
        this.state = genesisState(this.genesis);
        this.persist();
        await this.initializeTxLifecycle(this.blocks, storageVerification);
        this.checkExternalAnchor();
        await this.initializeConsensusSafety({ allowInitialize: true });
        this.syncReceiptIndex();
        this.initialized = true;
        return;
      }
      let stored;
      try {
        stored = JSON.parse(readRegularFile(chainPath));
      } catch (error) {
        throw new ChainError("STORAGE_CORRUPT", "ملف السلسلة تالف ولا يمكن استعادته.");
      }
      // A stored chain is accepted only if it replays from genesis with valid certificates.
      this.state = await replayChainAllowMissingCertificates(stored.blocks, this.genesis);
      this.assertReplayedStateRoot(stored.blocks, this.state);
      if (this.state.evmExecutionResultsByHash) this.evmResultsByHash = this.state.evmExecutionResultsByHash;
      this.blocks = stored.blocks;
      await this.initializeTxLifecycle(this.blocks, storageVerification);
      this.checkExternalAnchor();
      await this.initializeConsensusSafety();
      this.syncReceiptIndex();
      this.initialized = true;
    } catch (error) {
      this.initialized = false;
      if (this.health) { this.health.setMetric("halted", 1); this.health.recordError(error); }
      if (this.lifecycle) try { this.lifecycle.shutdown(); } catch { /* ignore */ }
      this.consensusSafety = null;
      this.phoneMiningSupervisor = null;
      this.miningJobRegistry = null;
      this.miningSubmissionStore = null;
      this.updateService = null;
      this.admissionSecret = null;
      if (this.admissionReplayLedger) {
        try { this.admissionReplayLedger.close(); } catch { /* Preserve the startup failure; the lock is still held. */ }
        this.admissionReplayLedger = null;
      }
      try { this.storageLock.release(); } catch (releaseError) {
        throw new AggregateError([error, releaseError], "فشلت تهيئة العقدة وتعذر تحرير قفل التخزين.");
      }
      throw error;
    }
  }

  // The state root stored in the last block must match the state the chain replays to.
  // Without this a node could keep serving a chain whose state silently diverged from disk.
  assertReplayedStateRoot(blocks, state) {
    if (!hasStateRoot(this.genesis) || blocks.length < 2) return;
    const last = blocks[blocks.length - 1];
    if (last.stateRoot === undefined) {
      throw new ChainError("BAD_STATE_ROOT", "الكتلة الأخيرة بلا جذر حالة على سلسلة مفعّلة لجذر الحالة.");
    }
    if (last.stateRoot !== stateRootOf(state, this.genesis)) {
      throw new ChainError("BAD_STATE_ROOT", "جذر الحالة المخزن لا يطابق إعادة تشغيل السلسلة.");
    }
  }

  chainTransactions(blocks) {
    const out = [];
    for (const block of blocks) {
      for (const tx of block.txs ?? []) {
        out.push({ txId: txId(tx), height: block.height, blockHash: block.hash });
      }
    }
    return out;
  }

  // Load the durable transition log, settlement log and mempool snapshot. Reconcile all three
  // against the replayed committed chain before the node serves or signs anything.
  async initializeTxLifecycle(blocks, storageVerification = this.storageVerification ?? []) {
    const identity = `${this.genesis.chainId}|${genesisBlock(this.genesis).hash}`;
    const limits = this.durableStoreOptions;
    try {
      recordStorageStartup(storageVerification, "tx-transition-log", () => {
        const writers = createGenerationStoreWriters({
          path: join(this.dataDir, "tx-transitions.json"),
          schema: "tx-transition-log",
          version: 1,
          companionPaths: [join(this.dataDir, "tx-transitions.json.highwater.json")],
          maxGenerations: STORE_RECOVERY_DEFAULTS.maxGenerations,
        });
        this.txTransitionLog = new TxTransitionLog(join(this.dataDir, "tx-transitions.json"), {
          identity,
          maxEntries: limits.maxTxTransitionEntries,
          maxBytes: limits.maxTxTransitionBytes,
          atomicWrite: writers.atomicWrite,
          atomicWriteAnchor: writers.atomicWriteAnchor,
        });
        this.txTransitionLog.load();
        if (limits.auditRetentionDepth > 0) {
          this.txTransitionLog.compact({
            retentionDepth: limits.auditRetentionDepth,
            maxSegmentEntries: limits.sealedSegmentMaxEntries,
          });
        }
        return this.txTransitionLog.verificationSummary();
      });
      this.txLifecycle = new TxLifecycle({
        log: this.txTransitionLog,
        sealedTerminalEntries: this.txTransitionLog.sealedTerminalEntries(),
      });
      recordStorageStartup(storageVerification, "tx-settlement-log", () => {
        const writers = createGenerationStoreWriters({
          path: join(this.dataDir, "tx-settlements.json"),
          schema: "tx-settlement-log",
          version: 1,
          companionPaths: [join(this.dataDir, "tx-settlements.json.highwater.json")],
          maxGenerations: STORE_RECOVERY_DEFAULTS.maxGenerations,
        });
        this.txSettlementLog = new TxSettlementLog(join(this.dataDir, "tx-settlements.json"), {
          identity,
          maxEntries: limits.maxTxSettlementEntries,
          maxBytes: limits.maxTxSettlementBytes,
          atomicWrite: writers.atomicWrite,
          atomicWriteAnchor: writers.atomicWriteAnchor,
        });
        this.txSettlementLog.load();
        if (limits.auditRetentionDepth > 0) {
          this.txSettlementLog.compact({
            retentionDepth: limits.auditRetentionDepth,
            maxSegmentEntries: limits.sealedSegmentMaxEntries,
          });
        }
        return this.txSettlementLog.verificationSummary();
      });
      recordStorageStartup(storageVerification, "mempool-store", () => {
        const writers = createGenerationStoreWriters({
          path: join(this.dataDir, "mempool.json"),
          schema: "mempool-store",
          version: 1,
          companionPaths: [join(this.dataDir, "mempool.json.highwater.json")],
          maxGenerations: STORE_RECOVERY_DEFAULTS.maxGenerations,
        });
        this.mempoolStore = new MempoolStore(join(this.dataDir, "mempool.json"), {
          identity,
          maxEntries: limits.maxMempoolEntries,
          maxBytes: this.maxMempoolBytes,
          atomicWrite: writers.atomicWrite,
          atomicWriteAnchor: writers.atomicWriteAnchor,
        });
        this.mempoolStore.load();
        return this.mempoolStore.verificationSummary();
      });
    } catch (error) {
      this.log(formatStorageVerificationReport(storageVerification));
      throw error;
    }
    this.log(formatStorageVerificationReport(storageVerification));

    const chain = new Map();
    for (const item of this.chainTransactions(blocks)) chain.set(item.txId, item);
    const normalized = [];
    const seen = new Set();
    const storedEvm = [];
    const seenEvm = new Set();
    for (const raw of this.mempoolStore.entries) {
      if (raw !== null && typeof raw === "object" && !Array.isArray(raw) &&
          raw.kind === EVM_MEMPOOL_RECORD_KIND) {
        if (Object.keys(raw).sort().join("|") !== EVM_MEMPOOL_RECORD_KEYS ||
            raw.entry === null || typeof raw.entry !== "object" || Array.isArray(raw.entry)) {
          throw new ChainError("MEMPOOL_CORRUPT", "ملف قائمة الانتظار الدائم يحتوي على سجل EVM تالف.");
        }
        const entry = structuredClone(raw.entry);
        try {
          checkEvmEntryShape(entry);
        } catch (error) {
          const corrupt = new ChainError("MEMPOOL_CORRUPT", "ملف قائمة الانتظار الدائم يحتوي على معاملة EVM غير صالحة.");
          corrupt.cause = error;
          throw corrupt;
        }
        const id = evmEntryId(entry);
        if (seenEvm.has(id)) {
          throw new ChainError("MEMPOOL_CORRUPT", "ملف قائمة الانتظار الدائم يحتوي على معاملة EVM مكررة.");
        }
        seenEvm.add(id);
        storedEvm.push({ entry, id });
        continue;
      }
      let tx;
      try {
        tx = normalizeTx(raw);
      } catch (error) {
        const corrupt = new ChainError("MEMPOOL_CORRUPT", "ملف قائمة الانتظار الدائم يحتوي على معاملة غير صالحة.");
        corrupt.cause = error;
        throw corrupt;
      }
      const id = txId(tx);
      if (seen.has(id)) throw new ChainError("MEMPOOL_CORRUPT", "ملف قائمة الانتظار الدائم يحتوي على معاملة مكررة.");
      seen.add(id);
      normalized.push({ tx, id });
    }
    // Explicit recovery rule: a persisted Queued/Selected transaction is re-entered into the
    // mempool only when its lifecycle state agrees and the chain has not committed it. Every
    // other non-terminal state (Received, Validated, Executing) closes as Expired.
    const preserved = [];
    for (const { id } of normalized) {
      const state = this.txLifecycle.status(id).state;
      if (!chain.has(id) && (state === "Queued" || state === "Selected")) preserved.push(id);
    }
    this.runTxLifecycle(() => this.txLifecycle.reconcileChain([...chain.values()], { preserve: preserved }));
    this.syncReceiptIndex();

    const trial = await cloneState(this.state);
    this.mempool = new Map();
    this.mempoolBytes = 0;
    this.catchUpAttempts = 0;
    this.catchUpFailures = 0;
    this.stalledHeads = 0;
    this.mempoolState = null;
    this.mempoolStateHeight = null;
    for (const { tx, id } of normalized) {
      const state = this.txLifecycle.status(id).state;
      if (state !== "Queued" && state !== "Selected") continue;
      const hold = this.feeHolds.get(id);
      if (!hold) throw new ChainError("MEMPOOL_HOLD_MISSING", "معاملة معلنة في القائمة الدائمة بلا سجل احتجاز رسوم.");
      if (hold.status !== "held" || hold.settled === true || this.txSettlementLog.has(id)) {
        throw new ChainError("SETTLEMENT_STATE_MISMATCH", "حالة المعاملة المعلقة لا تطابق سجل التسوية.");
      }
      try {
        await applyUserTx(trial, tx, this.genesis, hold.amount, this.tip.height + 1);
      } catch {
        this.runTxLifecycle(() => this.txLifecycle.transition(id, "Expired", {
          reasonCode: "TX_RECOVERY_NOT_APPLICABLE",
        }));
        this.#appendSettlement(id, "Expired", hold, { reasonCode: "TX_RECOVERY_NOT_APPLICABLE" });
        continue;
      }
      this.mempool.set(id, tx);
      this.mempoolBytes += Buffer.byteLength(JSON.stringify(tx), "utf8");
      if (this.txReplayGuard) this.txReplayGuard.mark(this.genesis.chainId, id);
    }
    if (this.mempool.size > 0) {
      this.mempoolState = trial;
      this.mempoolStateHeight = this.tip.height;
    } else {
      this.mempoolState = null;
      this.mempoolStateHeight = null;
    }
    await this.#recoverEvmMempool(storedEvm);
    this.#reconcileSettlements();
    this.#persistFeeHolds();
    this.#persistMempool();
  }

  // Rebuilds pending EVM entries from the durable snapshot against the replayed confirmed
  // state. Entries already settled by a committed block or invalidated by a new block are
  // dropped; missing/foreign/corrupt entries refuse startup instead of re-executing.
  async #recoverEvmMempool(storedEntries) {
    this.evmMempool = new Map();
    this.evmMempoolBytes = 0;
    this.evmMempoolState = null;
    if (storedEntries.length === 0) return;
    if (!hasStateRoot(this.genesis)) {
      throw new ChainError("MEMPOOL_CORRUPT", "ملف قائمة الانتظار الدائم يحتوي على معاملات EVM على سلسلة غير مفعّلة لـEVM.");
    }
    const trial = this.state.evm.clone();
    const chainId = evmChainIdOf(this.genesis);
    const staleCodes = new Set(["NONCE_TOO_LOW", "NONCE_TOO_HIGH", "INSUFFICIENT_BALANCE"]);
    for (const { entry, id } of storedEntries) {
      try {
        await applyEvmEntry(trial, entry, chainId);
      } catch (error) {
        if (error instanceof EvmError && staleCodes.has(error.code)) continue;
        const corrupt = new ChainError("MEMPOOL_CORRUPT", "ملف قائمة الانتظار الدائم يحتوي على معاملة EVM غير صالحة.");
        corrupt.cause = error;
        throw corrupt;
      }
      const entryBytes = Buffer.byteLength(JSON.stringify(entry), "utf8");
      if (this.evmMempool.size >= MAX_MEMPOOL || entryBytes > this.maxMempoolBytes ||
          this.evmMempoolBytes + entryBytes > this.maxMempoolBytes) {
        throw new ChainError("MEMPOOL_CORRUPT", "ملف قائمة الانتظار الدائم يتجاوز حدود mempool الحالية.");
      }
      this.evmMempool.set(id, entry);
      this.evmMempoolBytes += entryBytes;
    }
    if (this.evmMempool.size > 0) this.evmMempoolState = trial;
  }

  runTxLifecycle(fn) {
    try {
      return fn();
    } catch (error) {
      if (typeof error?.code === "string" && error.code.startsWith("TX_LOG_")) {
        this.storageFault = error;
        this.stop();
        throw new ChainError(error.code, "فشل حفظ سجل انتقالات المعاملات؛ توقفت العقدة.");
      }
      throw error;
    }
  }

  // Runtime durable write failure is fail-stop: the node never keeps serving or signing
  // with uncertain storage state. The stable store reason code is preserved.
  #durableCall(fn) {
    try {
      return fn();
    } catch (error) {
      const code = typeof error?.code === "string" ? error.code : "STORAGE_FAULT";
      const failure = error instanceof ChainError ? error : new ChainError(code, "فشل حفظ حالة المعاملات الدائمة؛ أوقفت العقدة.");
      if (failure.cause === undefined) failure.cause = error;
      if (this.storageFault === null) this.storageFault = failure;
      if (this.health) {
        this.health.setMetric("halted", 1);
        this.health.recordError(failure);
      }
      this.stop();
      throw failure;
    }
  }

  // Refuse to sign a proposal or vote for a slot at or below the durable witness mark.
  // Called by the consensus engine right before it hands the message to the signer.

  checkExternalAnchor() {
    if (!this.tip || !this.tip.hash) return;
    const anchor = this.externalAnchor.read();
    if (anchor && (this.tip.height < anchor.height ||
        (this.tip.height === anchor.height && this.tip.hash !== anchor.hash))) {
      this.signingRefused = true;
      this.signingRefusalCode = "STORAGE_ROLLBACK_BEYOND_ANCHOR";
      if (this.health) {
        this.health.setMetric("signingRefused", 1);
        this.health.recordError(new ChainError(this.signingRefusalCode, "الحالة المستعادة أقدم من المرساة الخارجية؛ رفضت العقدة التوقيع حتى تُوفَّق."));
      }
      return;
    }
    this.signingRefused = false;
    this.signingRefusalCode = null;
    if (this.health) this.health.setMetric("signingRefused", 0);
    try {
      this.externalAnchor.record(this.tip.height, this.tip.hash);
    } catch (error) {
      this.log("external anchor record failed: " + (error?.message ?? String(error)));
    }
  }

  assertWitnessEpoch({ kind = "vote", height, round }) {
    if (this.signingRefused) {
      throw new ChainError(this.signingRefusalCode || "STORAGE_ROLLBACK_BEYOND_ANCHOR", "رفضت العقدة التوقيع حتى تُوفَّق مع المرساة الخارجية.");
    }
    if (this.witnessHighWater === null) return;
    this.witnessHighWater.record({ height, round, kind });
  }

  updateStatus() {
    if (!this.updateService) return { version: null, expiresAt: null, lastCheckAt: null, status: "unavailable", lastMetadataHash: null, lastError: null };
    return this.updateService.status();
  }

  async checkUpdate(...args) {
    if (!this.updateService) throw new Error("update service unavailable");
    return this.updateService.check(...args);
  }

  async initializeConsensusSafety({ allowInitialize = false } = {}) {
    if (!this.validator) return;
    this.storageLock.assertHeld();
    this.consensusSafety = new ConsensusSafetyStore({
      dataDir: this.dataDir,
      chainId: this.genesis.chainId,
      validator: this.validator.publicKey,
    });
    this.consensusSafety.load({ chainHeight: this.tip.height, blocks: this.blocks, allowInitialize });
    // Chain replay and certificate validation happened before this call. If a crash occurred
    // after persisting the chain but before updating the safety journal, safely catch the
    // journal up to the already-verified local tip before the validator starts signing again.
    const committedHeight = this.consensusSafety.state.committedHeight;
    if (this.tip.height > committedHeight) {
      this.storageLock.assertHeld();
      this.consensusSafety.markCommitted(this.tip.height, this.tip.hash, this.blocks);
    }
  }

  assertConsensusChainCompatible(blocks) {
    if (!this.consensusSafety) return;
    try {
      this.consensusSafety.assertCanCommitChain(blocks);
    } catch (error) {
      this.storageFault = error;
      this.stop();
      throw new ChainError("CONSENSUS_LOCK_CONFLICT", "تعارضت السلسلة المستلمة مع قفل إجماع دائم؛ أوقفت العقدة نفسها.");
    }
  }

  persistConsensusTip(blocks) {
    if (!this.consensusSafety || blocks.length < 1) return;
    this.storageLock.assertHeld();
    try {
      const tip = blocks[blocks.length - 1];
      this.consensusSafety.markCommitted(tip.height, tip.hash, blocks);
    } catch (error) {
      this.storageFault = error;
      this.stop();
      throw new ChainError("STORAGE_FAULT", "تعذر تثبيت ارتفاع السلسلة في سجل أمان الإجماع؛ توقفت العقدة.");
    }
  }

  // Explicitly expose a separate miner-only HTTPS listener after durable node startup.
  // Its certificate is intentionally distinct from validator peer mTLS credentials.
  listenExternalMiners({ tlsOptions, port, host = "127.0.0.1", ...limits } = {}) {
    if (!this.initialized || this.closing || this.closed) {
      throw new Error("External miners can only be enabled on an initialized, running node.");
    }
    if (this.genesis.rules !== RULES_HYBRID) {
      throw new Error("External proof-of-work miners require hybrid consensus rules.");
    }
    if (this.externalMiningProvider !== null || this.externalMinerTransport !== null) {
      throw new Error("An external mining provider is already configured.");
    }
    if (this.tlsIdentity && tlsOptions?.key === this.tlsIdentity.key &&
        tlsOptions?.cert === this.tlsIdentity.cert) {
      throw new Error("External miners must use dedicated TLS credentials, not validator peer credentials.");
    }
    const transport = new ExternalMinerHttpsTransport({ tlsOptions, ...limits });
    try {
      const server = transport.listen({ port, host });
      this.externalMinerTransport = transport;
      this.externalMiningProvider = transport.provider;
      return server;
    } catch (error) {
      void transport.close();
      throw error;
    }
  }

  async close() {
    this.closing = true;
    this.stop();
    if (this.lifecycle) { try { await this.lifecycle.shutdown(); } catch (e) { if (this.health) this.health.recordError(e); } }
    const shutdownErrors = [];
    const externalMinerTransport = this.externalMinerTransport;
    this.externalMinerTransport = null;
    if (externalMinerTransport) {
      try { await externalMinerTransport.close(); } catch (error) { shutdownErrors.push(error); }
      this.externalMiningProvider = null;
    }
    await Promise.allSettled([...this.activeSyncs]);
    await this.queue.catch(() => {});

    // A durable signer may own a separate process lock and queued signing work.
    // Drain and close it before releasing the node's storage lock; plain key objects
    // keep the existing lifecycle because they do not expose closeAsync().
    if (typeof this.validator?.closeAsync === "function") {
      try { await this.validator.closeAsync(); } catch (error) { shutdownErrors.push(error); }
    }
    if (this.admissionReplayLedger) {
      try { this.admissionReplayLedger.close(); } catch (error) { shutdownErrors.push(error); }
      this.admissionReplayLedger = null;
    }
    this.admissionSecret = null;
    // B130: persist the bounded reputation ledger before the storage lock goes.
    if (this.peerReputation) {
      try { this.peerReputation.save(); } catch (error) { shutdownErrors.push(error); }
      this.peerReputation = null;
    }
    try {
      if (this.storageLock.token !== null) this.storageLock.release();
    } catch (error) {
      shutdownErrors.push(error);
    }
    this.initialized = false;
    this.miningJobRegistry = null;
    this.miningSubmissionStore = null;
    this.closed = true;
    if (shutdownErrors.length > 0) {
      throw new AggregateError(shutdownErrors, "تعذر إغلاق جميع موارد العقدة بأمان.");
    }
  }

  persist(blocks = this.blocks) {
    this.storageLock.assertHeld();
    if (this.storage === "log") return this.persistLog(blocks);
    const path = join(this.dataDir, "chain.json");
    let previousChain = null;
    try {
      const previousStat = lstatSync(path);
      if (previousStat.isFile() && !previousStat.isSymbolicLink() && previousStat.size <= STORE_RECOVERY_DEFAULTS.maxStoreBytes) {
        previousChain = readFileSync(path);
      }
    } catch { /* fresh chain or unreadable previous file */ }
    // Use an unpredictable, exclusively-created sibling file: never follow a pre-planted .tmp symlink.
    const tmp = `${path}.${randomUUID()}.tmp`;
    let created = false;
    let renamed = false;
    try {
      const fd = openSync(tmp, "wx", 0o600);
      created = true;
      try {
        const data = Buffer.from(JSON.stringify({ blocks }), "utf8");
        let offset = 0;
        while (offset < data.length) {
          const written = writeSync(fd, data, offset, data.length - offset);
          if (written <= 0) throw new Error("تعذرت كتابة ملف السلسلة كاملاً.");
          offset += written;
        }
        // Flush the complete candidate before making it visible as the committed chain.
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, path); // atomic replace on the same filesystem
      renamed = true;
      // Persist the rename itself so a power loss cannot roll back the directory entry.
      syncDirectory(this.dataDir);
      if (previousChain !== null) {
        try {
          recordGeneration(path, previousChain, {
            schema: "snn-chain-json-v1",
            version: 1,
            now: () => Date.now(),
            maxGenerations: STORE_RECOVERY_DEFAULTS.maxGenerations,
          });
        } catch (error) {
          this.log("chain generation rotation skipped: " + (error?.message ?? String(error)));
        }
      }
    } finally {
      // Remove only a temporary file this call successfully created; never touch a pre-planted path.
      if (created && !renamed) {
        try { rmSync(tmp, { force: true }); } catch { /* Preserve the original persistence error. */ }
      }
    }
  }

  // Recover an interrupted reorg rewrite without discarding the only verified copy.
  // A new directory wins only after its complete log has been verified; otherwise restore the verified old copy.
  async recoverBlockLog() {
    const dir = join(this.dataDir, BLOCK_LOG_DIR);
    const old = `${dir}.old`;
    const tmp = `${dir}.tmp`;
    const corrupt = `${dir}.corrupt`;
    const verify = async (path) => {
      try {
        const log = new RecordLog(path);
        if (log.length < 1) return false;
        const blocks = log.readAll();
        await replayChain(blocks, this.genesis);
        return true;
      } catch {
        return false;
      }
    };

    const hasDir = existsSync(dir);
    const hasOld = existsSync(old);

    if (!hasDir && hasOld) {
      if (!(await verify(old))) throw new Error("تعذر استرداد سجل الكتل: النسخة القديمة تالفة؛ تم الحفاظ على الملفات.");
      renameSync(old, dir);
      syncDirectory(this.dataDir);
    } else if (hasDir && hasOld) {
      if (await verify(dir)) {
        // The replacement is complete and verified; only now is the old copy safe to remove.
        rmSync(old, { recursive: true, force: true });
        syncDirectory(this.dataDir);
      } else if (await verify(old)) {
        // Preserve the damaged replacement for diagnosis instead of deleting it.
        if (existsSync(corrupt)) throw new Error("تعذر استرداد سجل الكتل: مسار حفظ النسخة التالفة موجود مسبقاً.");
        renameSync(dir, corrupt);
        syncDirectory(this.dataDir);
        renameSync(old, dir);
        syncDirectory(this.dataDir);
      } else {
        throw new Error("تعذر استرداد سجل الكتل: النسختان غير صالحتين؛ تم الحفاظ على الملفات.");
      }
    } else if (hasDir && !(await verify(dir))) {
      throw new Error("تعذر استرداد سجل الكتل: السجل الموجود تالف ولا توجد نسخة احتياطية صالحة.");
    }

    // A temporary candidate is never committed by the rename protocol; discard it only after recovery succeeds.
    if (existsSync(tmp)) {
      rmSync(tmp, { recursive: true, force: true });
      syncDirectory(this.dataDir);
    }
  }

  // Log mode: append only the blocks not yet logged. If the chain was replaced (a reorg), rewrite the whole log.
  persistLog(blocks = this.blocks) {
    this.storageLock.assertHeld();
    const dir = join(this.dataDir, BLOCK_LOG_DIR);
    const diverged =
      this.loggedCount > blocks.length ||
      (this.loggedCount > 0 && blocks[this.loggedCount - 1]?.hash !== this.loggedHash);
    if (diverged) {
      const tmp = `${dir}.tmp`;
      const old = `${dir}.old`;
      rmSync(tmp, { recursive: true, force: true });
      const fresh = new RecordLog(tmp);
      for (const block of blocks) fresh.append(block);
      // Validate the complete candidate before touching the currently committed log.
      const candidate = new RecordLog(tmp);
      if (candidate.length !== blocks.length) {
        throw new Error("تعذر اعتماد سجل الكتل الجديد: عدد السجلات غير مطابق.");
      }
      if (existsSync(old)) {
        throw new Error("تعذر إعادة كتابة سجل الكتل: توجد نسخة احتياطية سابقة؛ تم الحفاظ على جميع الملفات.");
      }
      if (existsSync(dir)) {
        renameSync(dir, old);
        syncDirectory(this.dataDir);
      }
      renameSync(tmp, dir);
      syncDirectory(this.dataDir);
      try {
        this.blockLog = new RecordLog(dir);
        if (this.blockLog.length !== blocks.length) {
          throw new Error("عدد سجلات النسخة الجديدة غير مطابق.");
        }
      } catch (err) {
        // Never remove the verified previous copy if the replacement cannot be reopened.
        throw new Error(`تعذر التحقق من سجل الكتل الجديد؛ النسخة القديمة محفوظة: ${err.message}`);
      }
      if (existsSync(old)) {
        rmSync(old, { recursive: true, force: true });
        syncDirectory(this.dataDir);
      }
    } else {
      if (this.blockLog === null) this.blockLog = new RecordLog(dir);
      for (let i = this.loggedCount; i < blocks.length; i++) this.blockLog.append(blocks[i]);
    }
    this.loggedCount = blocks.length;
    this.loggedHash = blocks[blocks.length - 1].hash;
  }

  get tip() {
    return this.blocks[this.blocks.length - 1];
  }

  requireHybridTransport() {
    if (!this.hybridTransport) throw new HybridTransportError("HYBRID_TRANSPORT_REQUIRED", "hybrid channel required but absent");
    return this.hybridTransport;
  }

  hybridTransportStats() {
    return this.hybridTransport ? this.hybridTransport.stats() : { enabled: false, peers: 0, jobs: 0, counters: {} };
  }

  peerReputationStats() {
    return this.peerReputation ? this.peerReputation.stats(Date.now()) : null;
  }

  // Last startup store recovery report without absolute filesystem paths.
  storageRecoveryStatus() {
    const report = this.storageRecoveryReport;
    if (!report) return null;
    return {
      ok: report.ok,
      dryRun: report.dryRun,
      generatedAt: report.generatedAt,
      summary: report.summary,
      stores: report.stores.map((entry) => ({
        store: entry.store,
        status: entry.status,
        action: entry.action,
        classification: entry.classification,
        errorCode: entry.errorCode,
        quarantinePath: entry.quarantinePath ? basename(entry.quarantinePath) : null,
        restoredFrom: entry.restoredFrom ? basename(entry.restoredFrom) : null,
      })),
    };
  }

  // Address-free ban summary: a truncated hash of the peer id, never the id
  // itself, so the public status surface cannot leak peer addresses.
  peerReputationBanSummary() {
    if (!this.peerReputation) return [];
    return this.peerReputation.bans(Date.now()).slice(0, 100).map((entry) => ({
      peerIdHash: nodeCreateHash("sha256").update(entry.peerId, "utf8").digest("hex").slice(0, 16),
      level: entry.level,
      permanent: entry.permanent,
      bannedUntil: entry.bannedUntil,
    }));
  }

  status() {
    this.assertStorageHealthy();
    return {
      chainId: this.genesis.chainId,
      height: this.tip.height,
      tipHash: this.tip.hash,
      validator: this.validator !== null,
      validatorPublicKey: this.validator?.publicKey ?? null,
      round: this.consensus.height === this.tip.height + 1 ? this.consensus.round : null,
      peers: [...this.peers],
      mempool: this.mempool.size,
      mempoolBytes: this.mempoolBytes,
      mempoolBytesLimit: this.maxMempoolBytes,
      evmMempool: this.evmMempool.size,
      evmMempoolBytes: this.evmMempoolBytes,
      evmMempoolBytesLimit: this.maxMempoolBytes,
      evmPendingSubmissions: this.evmPendingSubmissions,
      evmPendingSubmissionsLimit: MAX_EVM_PENDING_SUBMISSIONS,
      evidence: this.evidence.size,
      lifecycleState: this.lifecycle ? this.lifecycle.state : undefined,
      activationLevel: this.activation ? this.activation.currentLevel() : undefined,
      healthOk: this.health ? this.health.snapshot().ok : undefined,
      peerReputation: this.peerReputationStats(),
      peerReputationBans: this.peerReputationBanSummary(),
      storage: { recovery: this.storageRecoveryStatus() },
      hybridTransport: this.hybridTransport ? this.hybridTransport.stats() : { enabled: false },
      hybridTransportCounters: this.hybridTransport ? this.hybridTransport.stats().counters : {},
      phoneMiningSupervisor: this.phoneMiningSupervisor !== null,
      phoneMining: this.phoneMiningSupervisor ? this.phoneMiningSupervisor.status() : null,
    };
  }

  // Authority helpers (B8): expose the validated roster and key binding.
  get authorities() { return this.authorityKeys; }
  authorityRosterValid() { return this.authorityRosterValidated; }
  authorityKey(role) {
    const r = String(role ?? "").trim().toUpperCase();
    return this.authorityKeys ? (this.authorityKeys[r] ?? null) : null;
  }
  isAuthorityKey(role, key) {
    const expected = this.authorityKey(role);
    if (expected === null) return true; // legacy mode: no enforcement
    return String(key) === String(expected);
  }
  assertAuthority(role, key) {
    if (!this.isAuthorityKey(role, key)) {
      const e = new Error("BAD_AUTHORITY");
      e.code = "BAD_AUTHORITY";
      throw e;
    }
    return true;
  }
  async handleHybridMessage(msg, peerId, fromUrl) {
    this.assertStorageHealthy();
    if (!msg || typeof msg !== "object") throw new ChainError("BAD_HYBRID_MESSAGE", "invalid hybrid message");
    const path = typeof msg.path === "string" ? msg.path : (typeof msg.type === "string" ? msg.type : null);
    const body = (msg.body !== undefined) ? msg.body : (msg.payload !== undefined ? msg.payload : msg);
    if (path === "/block" || path === "BLOCK") return this.receiveBlock(body?.block ?? body, fromUrl);
    if (path === "/tx" || path === "TX") return this.submitTx(body?.tx ?? body);
    if (path === "/evm-tx" || path === "EVM_TX") return this.submitEvmTx(body?.entry ?? body);
    if (path === "/consensus" || path === "CONSENSUS") return this.receiveConsensus(body?.kind, body?.payload, fromUrl);
    if (path === "/evidence" || path === "EVIDENCE") return this.receiveEvidence(body, fromUrl);
    if (path === "PING") return { ok: true };
    throw new ChainError("UNKNOWN_HYBRID_MESSAGE", "unknown hybrid message type");
  }

  // Stage 6 helpers.
  healthSnapshot() { return this.health ? this.health.snapshot() : null; }
  healthStatusSnapshot() { return this.health ? this.health.snapshot() : null; }
  activationLevelValue() { return this.activation ? this.activation.currentLevel() : 0; }
  hasCapability(cap) { return this.activation ? this.activation.hasCapability(cap) : false; }
  lifecycleState() { return this.lifecycle ? this.lifecycle.state : null; }

  async recordOwnerCheckpoint(body = {}) {
    const block = body?.block ?? body;
    const auth = body?.ownerAuthorization ?? body ?? {};
    const power = typeof block?.power === "bigint" ? block.power : (block?.power === undefined || block?.power === null ? 0n : BigInt(block.power));
    const total = typeof block?.total === "bigint" ? block.total : (block?.total === undefined || block?.total === null ? 0n : BigInt(block.total));
    return await this.stage5.finality.recordOwnerAuthorizedCheckpoint({
      ...block,
      power,
      total,
      ownerOperationType: auth.ownerOperationType ?? "CHECKPOINT",
      ownerChainId: auth.ownerChainId ?? body?.ownerChainId ?? block?.chainId ?? this.genesis.chainId,
      ownerSignatures: auth.ownerSignatures ?? body?.ownerSignatures ?? [],
      ownerRegistry: this.ownerRegistry,
      ownerReplayGuard: this.ownerReplayGuard,
      ownerThreshold: auth.ownerThreshold ?? body?.ownerThreshold ?? this.ownerThreshold,
    });
  }

  async recordOwnerCommitment(body = {}) {
    const block = body?.block ?? body;
    const auth = body?.ownerAuthorization ?? body ?? {};
    const power = typeof block?.power === "bigint" ? block.power : (block?.power === undefined || block?.power === null ? 0n : BigInt(block.power));
    const total = typeof block?.total === "bigint" ? block.total : (block?.total === undefined || block?.total === null ? 0n : BigInt(block.total));
    return await this.stage5.finality.recordOwnerAuthorizedCommitment({
      ...block,
      power,
      total,
      ownerOperationType: auth.ownerOperationType ?? "COMMITMENT",
      ownerChainId: auth.ownerChainId ?? body?.ownerChainId ?? block?.chainId ?? this.genesis.chainId,
      ownerSignatures: auth.ownerSignatures ?? body?.ownerSignatures ?? [],
      ownerRegistry: this.ownerRegistry,
      ownerReplayGuard: this.ownerReplayGuard,
      ownerThreshold: auth.ownerThreshold ?? body?.ownerThreshold ?? this.ownerThreshold,
    });
  }

  async recordOwnerConsensusChange(body = {}) {
    const block = body?.block ?? body;
    const auth = body?.ownerAuthorization ?? body ?? {};
    const power = typeof block?.power === "bigint" ? block.power : (block?.power === undefined || block?.power === null ? 0n : BigInt(block.power));
    const total = typeof block?.total === "bigint" ? block.total : (block?.total === undefined || block?.total === null ? 0n : BigInt(block.total));
    return await this.stage5.finality.authorizeOwnerConsensus({
      ...block,
      power,
      total,
      ownerOperationType: "CONSENSUS_CHANGE",
      ownerChainId: auth.ownerChainId ?? body?.ownerChainId ?? block?.chainId ?? this.genesis.chainId,
      ownerSignatures: auth.ownerSignatures ?? body?.ownerSignatures ?? [],
      ownerRegistry: this.ownerRegistry,
      ownerReplayGuard: this.ownerReplayGuard,
      ownerThreshold: auth.ownerThreshold ?? body?.ownerThreshold ?? this.ownerThreshold,
    });
  }

  validatorsInfo() {
    this.assertStorageHealthy();
    return {
      validators: [...this.state.stakes].map(([publicKey, stake]) => ({
        publicKey,
        stake: stake.toString(),
        jailed: this.state.jailed.has(publicKey),
      })),
    };
  }

  blocksFrom(height, limit = MAX_PAGE) {
    this.assertStorageHealthy();
    const start = Number.isInteger(height) && height >= 0 ? height : 0;
    const count = Number.isInteger(limit) ? Math.max(1, Math.min(limit, MAX_PAGE)) : MAX_PAGE;
    const page = [];
    let bytes = 2; // opening and closing JSON array brackets
    const end = Math.min(this.blocks.length, start + count);
    for (let i = start; i < end; i++) {
      const encoded = JSON.stringify(this.blocks[i]);
      const nextBytes = bytes + (page.length > 0 ? 1 : 0) + Buffer.byteLength(encoded, "utf8");
      if (nextBytes > MAX_PAGE_BYTES) {
        if (page.length === 0) {
          throw new ChainError("BLOCK_TOO_LARGE", "الكتلة أكبر من الحد المسموح لصفحة المزامنة.");
        }
        break;
      }
      page.push(this.blocks[i]);
      bytes = nextBytes;
    }
    return page;
  }

  balance(address) {
    this.assertStorageHealthy();
    return {
      address,
      units: this.state.ledger.balanceOf(address).toString(),
      nonce: this.state.ledger.nextNonce(address),
    };
  }

  // ---------- Peers and gossip ----------

  // Peers come only from the operator's configuration (--peer). Nothing received over the network adds one.
  addPeer(url) {
    if (url === this.selfUrl) return;
    this.allowed.add(url);
    this.peers.add(url);
  }

  isAllowedPeer(url) {
    if (this.allowed.has(url)) return true;
    try { return this.peerBook?.isActive(url) ?? false; } catch { return false; }
  }

  // Every peer request is HTTPS and pinned to the validator fingerprints of the genesis configuration.
  async ensureHybridPeer(peer) {
    if (!this.hybridTransport) return null;
    if (this.peerHybridKeys.has(peer)) return this.peerHybridKeys.get(peer);
    try {
      const res = await peerRequest({ url: peer, path: "/hybrid/keys", pins: this.pins, identity: this.tlsIdentity, timeoutMs: PEER_TIMEOUT_MS });
      const keys = res?.body?.keys ?? res?.body;
      if (keys && keys.x25519PublicKey && keys.mlkemPublicKey) {
        this.hybridTransport.handshake(peer, keys);
        this.peerHybridKeys.set(peer, peer);
        return peer;
      }
      throw new HybridTransportError("HYBRID_TRANSPORT_REQUIRED", "peer did not advertise complete hybrid keys");
    } catch (e) {
      throw e instanceof HybridTransportError ? e : new HybridTransportError("HYBRID_TRANSPORT_REQUIRED", e?.message ?? "hybrid handshake failed");
    }
  }

  async post(peer, path, body, headers = {}, _dup = false) {
    // TESTING ONLY: delay / reorder (jitter) injection.
    const maxDelay = (this.reorderWindowMs > 0 ? this.reorderWindowMs : this.delayMs) || 0;
    if (maxDelay > 0) {
      const d = (this.delayJitter || this.reorderWindowMs > 0)
        ? Math.floor(this.lossRng() * maxDelay)
        : maxDelay;
      if (d > 0) await new Promise((r) => setTimeout(r, d));
    }
    if (this.lossRate > 0 && this.lossRng() < this.lossRate) return false;
    if (!this.hybridTransport && this.requireEncryption) {
      throw new HybridTransportError("HYBRID_TRANSPORT_REQUIRED", "hybrid channel required but absent");
    }
    if (this.hybridTransport) {
      const peerId = await this.ensureHybridPeer(peer);
      const packet = this.hybridTransport.seal(peerId, JSON.stringify({ path, body }), { chainId: this.genesis.chainId });
      const res = await peerRequest({
        url: peer,
        method: "POST",
        path: "/hybrid",
        body: { peerId: this.selfUrl ?? peer, packet, aad: { chainId: this.genesis.chainId } },
        headers: { "x-peer-url": this.selfUrl ?? "", ...headers },
        pins: this.pins,
        identity: this.tlsIdentity,
        timeoutMs: PEER_TIMEOUT_MS,
      });
      const __ok1 = res.status === 200;
      if (!_dup && this.duplicateRate > 0 && this.lossRng() < this.duplicateRate) {
        setTimeout(() => { this.post(peer, path, body, headers, true).catch(() => {}); }, Math.floor(this.lossRng() * 50));
      }
      return __ok1;
    }
    const res = await peerRequest({
      url: peer,
      method: "POST",
      path,
      body,
      headers: { "x-peer-url": this.selfUrl ?? "", ...headers },
      pins: this.pins,
      identity: this.tlsIdentity,
      timeoutMs: PEER_TIMEOUT_MS,
    });
    const __ok2 = res.status === 200;
    if (!_dup && this.duplicateRate > 0 && this.lossRng() < this.duplicateRate) {
      setTimeout(() => { this.post(peer, path, body, headers, true).catch(() => {}); }, Math.floor(this.lossRng() * 50));
    }
    return __ok2;
  }

  // Failures are ignored on purpose: a dead peer must never stop the local node.
  async broadcast(path, body, exceptUrl = null) {
    await Promise.all(
      [...this.peers]
        .filter((peer) => peer !== exceptUrl)
        .map((peer) => this.post(peer, path, body).catch(() => false)),
    );
  }

  // Fire and forget: the queue never waits for the network.
  gossip(path, body, exceptUrl = null) {
    this.broadcast(path, body, exceptUrl).catch(() => {});
  }

  // ---------- Transactions ----------

  // Fee the next block will charge per transaction. Zero unless the genesis names economics.
  nextFee() {
    return feeOf(this.tip, this.genesis);
  }

  #loadFeeHolds() {
    if (!this.feeHoldsPath) return;
    const parsed = readCrashSafeJson(this.feeHoldsPath);
    if (parsed === null) return;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
        !Array.isArray(parsed.holds)) {
      throw new ChainError("STORAGE_CORRUPT", "ملف احتجاز الرسوم تالف.");
    }
    const allowedStatus = new Set(["held", "spent", "released", "refunded", "charged"]);
    for (const hold of parsed.holds) {
      if (!hold || typeof hold !== "object" || Array.isArray(hold) ||
          typeof hold.txId !== "string" ||
          (typeof hold.amount !== "string" && typeof hold.amount !== "bigint" && typeof hold.amount !== "number") ||
          (hold.status !== undefined && (typeof hold.status !== "string" || !allowedStatus.has(hold.status)))) {
        throw new ChainError("STORAGE_CORRUPT", "ملف احتجاز الرسوم يحتوي على حقول ذات أنواع خاطئة.");
      }
      const big = (value, fallback = 0n) => {
        if (value === undefined || value === null) return fallback;
        if (typeof value === "bigint") return value;
        if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
        if (typeof value === "string") return BigInt(value);
        throw new Error("bad integer");
      };
      try {
        const amount = big(hold.amount);
        const sendFee = big(hold.sendFee);
        const admissionFee = big(hold.admissionFee, sendFee);
        const executionFee = big(hold.executionFee, 0n);
        const charged = big(hold.charged);
        const released = big(hold.released, big(hold.refunded, 0n));
        const refunded = big(hold.refunded, released);
        if (amount < 0n || sendFee < 0n || admissionFee < 0n || executionFee < 0n ||
            charged < 0n || released < 0n || refunded < 0n) {
          throw new Error("negative amount");
        }
        this.feeHolds.set(hold.txId, {
          txId: hold.txId,
          amount,
          sendFee,
          admissionFee,
          executionFee,
          charged,
          released,
          refunded,
          status: hold.status ?? "held",
          settled: hold.settled === true,
          outcome: typeof hold.outcome === "string" ? hold.outcome : null,
          reasonCode: typeof hold.reasonCode === "string" ? hold.reasonCode : null,
          admissionReason: typeof hold.admissionReason === "string" ? hold.admissionReason : null,
          executionReason: typeof hold.executionReason === "string" ? hold.executionReason : null,
          settledAt: Number.isSafeInteger(hold.settledAt) ? hold.settledAt : null,
          createdAt: Number.isSafeInteger(hold.createdAt) ? hold.createdAt : null,
        });
      } catch (error) {
        const corrupt = new ChainError("STORAGE_CORRUPT", "ملف احتجاز الرسوم يحتوي على أرقام غير صالحة.");
        corrupt.cause = error;
        throw corrupt;
      }
    }
  }

  #persistFeeHolds() {
    if (!this.feeHoldsPath) return;
    const b = (value) => String(value ?? 0n);
    const document = {
      version: 1,
      holds: [...this.feeHolds.values()].map((hold) => ({
        txId: hold.txId,
        amount: b(hold.amount),
        sendFee: b(hold.sendFee),
        admissionFee: b(hold.admissionFee ?? hold.sendFee),
        executionFee: b(hold.executionFee),
        charged: b(hold.charged),
        released: b(hold.released),
        refunded: b(hold.refunded ?? hold.released),
        chargedAdmissionFee: b(hold.chargedAdmissionFee ?? hold.admissionFee),
        chargedExecutionFee: b(hold.chargedExecutionFee ?? hold.executionFee),
        status: hold.status ?? "held",
        settled: hold.settled === true,
        outcome: hold.outcome ?? null,
        reasonCode: hold.reasonCode ?? null,
        admissionReason: hold.admissionReason ?? null,
        executionReason: hold.executionReason ?? null,
        settledAt: hold.settledAt ?? null,
        createdAt: hold.createdAt ?? null,
      })),
    };
    try {
      atomicWriteFile(this.feeHoldsPath, JSON.stringify(document), { mode: 0o600 });
    } catch (error) {
      const failure = new Error("FEE_HOLDS_WRITE_FAILED");
      failure.code = "FEE_HOLDS_WRITE_FAILED";
      failure.cause = error;
      throw failure;
    }
  }

  #mempoolRecords({ tx = null, evmEntry = null } = {}) {
    const records = [...this.mempool.values()];
    if (tx !== null) records.push(tx);
    for (const entry of this.evmMempool.values()) {
      records.push({ kind: EVM_MEMPOOL_RECORD_KIND, entry });
    }
    if (evmEntry !== null) records.push({ kind: EVM_MEMPOOL_RECORD_KIND, entry: evmEntry });
    return records;
  }

  #persistMempool() {
    if (!this.mempoolStore) return;
    this.mempoolStore.save(this.#mempoolRecords());
  }

  #feeHoldAmount(tx, raw = tx, sendFee = this.nextFee()) {
    const limit = tx?.gasLimit ?? tx?.limit ?? tx?.resourceUnits ??
      raw?.gasLimit ?? raw?.limit ?? raw?.resourceUnits ?? 0;
    const units = typeof limit === "bigint" ? limit : (Number(limit) || 0);
    // Hold the actual next-block send fee plus the worst-case execution fee, so a
    // dynamic send fee from a full parent cannot exceed the hold at settlement.
    return sendFee + executionFeeFor(units, DEFAULT_FEES_V11);
  }

  #settlementHoldId(txId) {
    return `fee-hold:${txId}`;
  }

  #maxAdmission(hold) {
    let base = hold?.admissionFee ?? hold?.sendFee ?? 0n;
    if (base > hold.amount) base = hold.amount;
    if (base < 0n) base = 0n;
    return base;
  }

  #committedFeeFor(txIdToFind, hold) {
    for (const block of this.blocks) {
      const tx = (block.txs ?? []).find((candidate) => txId(candidate) === txIdToFind);
      if (!tx) continue;
      if (isWithdrawal(tx)) return 0n;
      const parent = block.height > 0 ? this.blocks[block.height - 1] : this.genesis;
      return feeOf(parent ?? this.genesis, this.genesis);
    }
    return this.#maxAdmission(hold);
  }

  #buildSettlementRecord(txIdToRecord, outcome, hold, options = {}) {
    let held = hold ? hold.amount : 0n;
    const big = (value, fallback = 0n) => {
      if (value === undefined || value === null) return fallback;
      try { return BigInt(value); } catch { return fallback; }
    };
    let admissionFee;
    let executionFee;
    let admissionReason;
    let executionReason;
    if (outcome === "Rejected") {
      admissionFee = 0n;
      executionFee = 0n;
      admissionReason = "ADMISSION_FEE_NOT_CHARGED_REJECTED";
      executionReason = "EXECUTION_COST_NOT_STARTED_REJECTED";
    } else if (outcome === "NetworkFailure") {
      admissionFee = 0n;
      executionFee = 0n;
      admissionReason = "ADMISSION_FEE_REFUNDED_NETWORK_FAILURE";
      executionReason = "EXECUTION_COST_NONE_NETWORK_FAILURE";
    } else if (outcome === "Expired" || outcome === "Cancelled") {
      admissionFee = this.#maxAdmission(hold);
      executionFee = 0n;
      admissionReason = outcome === "Expired" ? "ADMISSION_FEE_EXPIRED" : "ADMISSION_FEE_CANCELLED";
      executionReason = "EXECUTION_COST_ZERO_NOT_EXECUTED";
    } else if (outcome === "ExecutionFailed") {
      admissionFee = this.#maxAdmission(hold);
      executionFee = big(options.executionFee ?? options.actualExecutionFee);
      admissionReason = "ADMISSION_FEE_EXECUTED";
      executionReason = "EXECUTION_COST_REAL_FAILED";
    } else {
      admissionFee = big(options.admissionFee, this.#committedFeeFor(txIdToRecord, hold));
      executionFee = big(options.executionFee);
      admissionReason = "ADMISSION_FEE_EXECUTED";
      executionReason = "EXECUTION_COST_REAL";
    }
    if (admissionFee < 0n || executionFee < 0n) throw new ChainError("FEE_MODEL_AMOUNT_INVALID", "مبلغ رسم غير صالح.");
    // A pending transaction can wait across blocks while the parent-utilisation
    // send fee rises. The ledger debits the real block fee, so the settlement
    // record and hold must reflect that amount instead of capping it at the
    // admission estimate.
    if (outcome === "Committed" && hold && admissionFee > held) {
      held = admissionFee;
      hold.amount = held;
    }
    if (admissionFee + executionFee > held) throw new ChainError("FEE_MODEL_OVERCHARGE", "الرسم المطلوب يتجاوز مبلغ الاحتجاز.");
    const charged = admissionFee + executionFee;
    const refunded = held - charged;
    let height = options.height ?? null;
    let blockHash = options.blockHash ?? null;
    if (outcome === "Committed") {
      const location = this.snnTransactions?.get(txIdToRecord);
      if (height === null && location) height = location.height;
      if (blockHash === null && location) blockHash = location.blockHash;
    }
    return {
      txId: txIdToRecord,
      holdId: hold ? this.#settlementHoldId(txIdToRecord) : null,
      held: String(held),
      admissionFee: String(admissionFee),
      admissionReason,
      executionFee: String(executionFee),
      executionReason,
      charged: String(charged),
      refunded: String(refunded),
      reason: String(options.reasonCode ?? outcome).slice(0, 128),
      outcome,
      height,
      blockHash,
      at: Date.now(),
    };
  }

  #applySettlementToHold(record, hold) {
    const admissionFee = BigInt(record.admissionFee);
    const executionFee = BigInt(record.executionFee);
    const charged = BigInt(record.charged);
    const refunded = BigInt(record.refunded);
    hold.amount = BigInt(record.held);
    hold.admissionFee = hold.admissionFee ?? hold.sendFee ?? admissionFee;
    hold.executionFee = hold.executionFee ?? 0n;
    hold.chargedAdmissionFee = admissionFee;
    hold.chargedExecutionFee = executionFee;
    hold.charged = charged;
    hold.refunded = refunded;
    hold.released = refunded;
    hold.status = record.outcome === "NetworkFailure"
      ? "refunded"
      : (record.outcome === "Committed" || record.outcome === "ExecutionFailed" || charged > 0n ? "spent" : "released");
    hold.settled = true;
    hold.outcome = record.outcome;
    hold.reasonCode = record.reason;
    hold.admissionReason = record.admissionReason;
    hold.executionReason = record.executionReason;
    hold.settledAt = record.at;
  }

  #recordFeeOp(txIdToRecord, record, options = {}) {
    const model = this.feeModel;
    if (!model) return;
    if (record?.outcome === "Rejected") return;
    if (this.#feeOpRecorded.has(txIdToRecord)) return;
    model.charge({
      txId: txIdToRecord,
      type: "transfer",
      sendFee: record.admissionFee,
      executionFee: record.executionFee,
      total: record.charged,
      maxFee: record.held,
      outcome: record.outcome,
      reasonCode: options.reasonCode ?? null,
      started: false,
    });
    this.#feeOpRecorded.add(txIdToRecord);
  }

  #appendSettlement(txIdToRecord, outcome, hold, options = {}) {
    if (this.txSettlementLog && this.txSettlementLog.has(txIdToRecord)) {
      throw new ChainError("FEE_DOUBLE_DEBIT", "المعاملة سُوِّيت مسبقاً؛ رفض الخصم المزدوج.");
    }
    const raw = this.#buildSettlementRecord(txIdToRecord, outcome, hold, options);
    if (!this.txSettlementLog) {
      if (hold) this.#applySettlementToHold(raw, hold);
      this.#recordFeeOp(txIdToRecord, raw, options);
      return raw;
    }
    const record = this.txSettlementLog.append(raw);
    if (hold) this.#applySettlementToHold(record, hold);
    this.#recordFeeOp(txIdToRecord, record, options);
    return record;
  }

  #settleHold(txIdToSettle, outcome, options = {}) {
    const hold = this.feeHolds.get(txIdToSettle);
    if (!hold) throw new ChainError("SETTLEMENT_HOLD_MISSING", "لا يوجد سجل احتجاز لهذه المعاملة.");
    if (hold.status !== "held" || hold.settled === true ||
        (this.txSettlementLog && this.txSettlementLog.has(txIdToSettle))) {
      throw new ChainError("FEE_DOUBLE_DEBIT", "الاحتجاز سُوِّي مسبقاً؛ رفض الخصم المزدوج.");
    }
    // Validate amounts before any durable mutation.
    this.#buildSettlementRecord(txIdToSettle, outcome, hold, options);
    if (!this.txSettlementLog) {
      return this.#appendSettlement(txIdToSettle, outcome, hold, options);
    }
    return this.#durableCall(() => {
      const record = this.#appendSettlement(txIdToSettle, outcome, hold, options);
      this.#persistFeeHolds();
      return record;
    });
  }

  // Reconcile the settlement log, fee holds and transition log after restart or chain adoption.
  #reconcileSettlements() {
    if (!this.txSettlementLog) return;
    let changed = false;
    for (const record of this.txSettlementLog.entries) {
      const committed = this.snnTransactions.has(record.txId);
      if (record.outcome === "Committed" && !committed) {
        throw new ChainError("SETTLEMENT_LOG_CHAIN_MISMATCH", "سجل التسوية يقول إن المعاملة معتمدة لكن السلسلة لا تحتويها.");
      }
      if (record.outcome !== "Committed" && record.outcome !== "Rejected" && committed) {
        // A transaction recorded as non-committed (expired/cancelled/etc.) is
        // actually committed in the canonical chain. Repair the durable record
        // instead of halting, so catch-up after a reorg/partition can proceed.
        const hold = this.feeHolds.get(record.txId);
        if (hold) {
          const repaired = this.#buildSettlementRecord(record.txId, "Committed", hold, { reasonCode: "TX_COMMITTED" });
          this.txSettlementLog.replace(record.txId, repaired);
          this.#applySettlementToHold(repaired, hold);
          this.#recordFeeOp(record.txId, repaired, { reasonCode: "TX_COMMITTED" });
          changed = true;
          continue;
        }
        if (BigInt(record.held) === 0n) {
          continue;
        }
        throw new ChainError("SETTLEMENT_LOG_CHAIN_MISMATCH", "سجل التسوية يخالف معاملة معتمدة في السلسلة.");
      }
      const hold = this.feeHolds.get(record.txId);
      if (hold) {
        this.#applySettlementToHold(record, hold);
        this.#recordFeeOp(record.txId, record, {});
        changed = true;
      } else if (BigInt(record.held) !== 0n) {
        throw new ChainError("SETTLEMENT_HOLD_MISSING", "سجل التسوية يحتوي على احتجاز مفقود.");
      }
    }
    for (const [holdTxId, hold] of [...this.feeHolds]) {
      if (this.txSettlementLog.has(holdTxId)) continue;
      const committed = this.snnTransactions.has(holdTxId);
      const status = this.txLifecycle ? this.txLifecycle.status(holdTxId) : { state: "UNKNOWN", reasonCode: null };
      if (committed) {
        this.#appendSettlement(holdTxId, "Committed", hold, { reasonCode: "TX_COMMITTED" });
        changed = true;
        continue;
      }
      if (hold.status === "held" && (status.state === "Queued" || status.state === "Selected") && this.mempool.has(holdTxId)) {
        continue;
      }
      // Crash between a hold write and the settlement log write is repaired here from
      // chain/lifecycle truth. Expired and cancelled pay admission only; execution is zero.
      const outcome = status.state === "Cancelled" ? "Cancelled" : "Expired";
      const reason = status.state === "Expired" || status.state === "Cancelled"
        ? (status.reasonCode ?? "SETTLEMENT_RECOVERY_TERMINAL")
        : "SETTLEMENT_RECOVERY_NOT_COMMITTED";
      this.#appendSettlement(holdTxId, outcome, hold, { reasonCode: reason });
      changed = true;
    }
    if (changed) this.#persistFeeHolds();
  }

  async #ensureMempoolState() {
    const mutation = this.chainMutation ?? Promise.resolve();
    await mutation;
    if (this.mempoolState === null || this.mempoolStateHeight !== this.tip.height) {
      await this.pruneMempool(this.state, this.tip);
    }
  }

  async submitTx(raw) {
    await this.#ensureMempoolState();
    const tx = normalizeTx(raw);
    try { validateTxChainId(tx, this.genesis.chainId); } catch (e) { throw new ChainError(e.code ?? "BAD_TX", e.message); }
    const id = txId(tx);
    if (this.mempool.has(id)) return { txId: id, status: "known" };
    const __ls = this.txLifecycle ? this.txLifecycle.status(id).state : "UNKNOWN";
    // Defense in depth: shared replay guard across all entry paths (HTTP/P2P/CLI).
    // Only consulted for in-flight (non-committed, non-terminal) transactions so that
    // committed/reorged transactions keep their existing, more specific rejection codes.
    if (this.txReplayGuard && __ls !== "Committed" && !(this.txLifecycle && this.txLifecycle.isTerminal(id))) {
      try { this.txReplayGuard.check(this.genesis.chainId, id); }
      catch (e) { throw new ChainError(e.code ?? "TX_REPLAY", e.message); }
    }
    if (this.mempool.size >= MAX_MEMPOOL) throw new ChainError("MEMPOOL_FULL", "قائمة المعاملات المعلقة ممتلئة.");
    const txBytes = Buffer.byteLength(JSON.stringify(tx), "utf8");
    if (txBytes > this.maxMempoolBytes || this.mempoolBytes + txBytes > this.maxMempoolBytes) {
      throw new ChainError("MEMPOOL_BYTES_FULL", "تجاوزت قائمة معاملات SNN ميزانية البيانات المعلقة لهذه العقدة.");
    }
    if (this.mempoolStore) this.mempoolStore.assertCapacity(this.#mempoolRecords({ tx }));

    const lifecycleState = this.txLifecycle ? this.txLifecycle.status(id).state : "UNKNOWN";
    const sendFee = this.nextFee();
    const holdAmount = this.#feeHoldAmount(tx, raw, sendFee);
    // A terminal transaction can never re-enter. Still validate it against a shadow copy first
    // so a replay or a second spend with the same nonce reports the stable ledger reason code.
    if (this.txLifecycle && lifecycleState !== "UNKNOWN" && lifecycleState !== "Committed" && this.txLifecycle.isTerminal(id)) {
      const trial = await cloneState(this.mempoolState ?? this.state);
      await applyUserTx(trial, tx, this.genesis, holdAmount, this.tip.height + 1);
      throw new ChainError("TX_TRANSITION_TERMINAL", "المعاملة في حالة نهائية ولا يمكن إعادة إدخالها إلى قائمة الانتظار.");
    }
    let started = false;
    if (this.txLifecycle && lifecycleState === "UNKNOWN") {
      this.runTxLifecycle(() => this.txLifecycle.receive(id, { reasonCode: "TX_RECEIVED" }));
      started = true;
    }
    if (this.mempoolState === null) {
      const cloned = await cloneState(this.state);
      if (this.mempoolState === null) {
        this.mempoolState = cloned;
        this.mempoolStateHeight = this.tip.height;
      }
    }
    try {
      await applyUserTx(this.mempoolState, tx, this.genesis, holdAmount, this.tip.height + 1); // throws with a specific code if invalid
    } catch (error) {
      if (started) {
        const reasonCode = error?.code ?? "BAD_TX";
        this.runTxLifecycle(() => this.txLifecycle.transition(id, "Rejected", {
          reasonCode,
        }));
        if (this.txSettlementLog && !this.txSettlementLog.has(id)) {
          this.#durableCall(() => {
            this.#appendSettlement(id, "Rejected", null, { reasonCode });
          });
        }
      }
      throw error;
    }
    if (this.txLifecycle) {
      if (this.txLifecycle.status(id).state === "Received") {
        this.runTxLifecycle(() => this.txLifecycle.transition(id, "Validated", { reasonCode: "TX_VALIDATED" }));
      }
      if (this.txLifecycle.status(id).state === "Validated") {
        this.runTxLifecycle(() => this.txLifecycle.transition(id, "Queued", { reasonCode: "TX_QUEUED" }));
      }
      const afterState = this.txLifecycle.status(id).state;
      if (this.txLifecycle.isTerminal(id)) {
        throw new ChainError("TX_TRANSITION_TERMINAL", "المعاملة في حالة نهائية ولا يمكن إعادة إدخالها إلى قائمة الانتظار.");
      }
      if (afterState !== "Queued") {
        throw new ChainError("TX_TRANSITION_ILLEGAL", "لا يمكن إعادة المعاملة إلى قائمة الانتظار من حالتها الحالية.");
      }
    }

    this.mempool.set(id, tx);
    if (this.txReplayGuard) this.txReplayGuard.mark(this.genesis.chainId, id);
    this.mempoolBytes += txBytes;
    this.feeHolds.set(id, {
      txId: id,
      amount: holdAmount,
      sendFee,
      admissionFee: sendFee,
      executionFee: holdAmount - sendFee,
      chargedAdmissionFee: 0n,
      chargedExecutionFee: 0n,
      charged: 0n,
      released: 0n,
      refunded: 0n,
      status: "held",
      settled: false,
      outcome: null,
      reasonCode: null,
      admissionReason: null,
      executionReason: null,
      settledAt: null,
      createdAt: Date.now(),
    });
    this.#durableCall(() => {
      this.#persistFeeHolds();
      this.#persistMempool();
    });
    this.gossip("/tx", tx);
    return { txId: id, status: "accepted" };
  }

  settlementFor(txIdToRead) {
    this.assertStorageHealthy();
    return this.txSettlementLog ? this.txSettlementLog.get(txIdToRead) : null;
  }

  // Bounded full-history read across sealed segments and the live log.
  transactionHistory(txId, options = {}) {
    this.assertStorageHealthy();
    return {
      txId,
      transitions: this.txTransitionLog ? this.txTransitionLog.history(txId, options) : [],
      settlements: this.txSettlementLog ? this.txSettlementLog.history(txId, options) : [],
    };
  }

  *transactionHistoryStream(txId, { limit = 10_000 } = {}) {
    this.assertStorageHealthy();
    if (this.txTransitionLog) {
      for (const entry of this.txTransitionLog.historyStream(txId, { limit })) {
        yield Object.freeze({ kind: "transition", entry });
      }
    }
    if (this.txSettlementLog) {
      for (const entry of this.txSettlementLog.historyStream(txId, { limit })) {
        yield Object.freeze({ kind: "settlement", entry });
      }
    }
  }

  // Seal terminal records older than the retention depth. Records inside the
  // retention window stay in the live log and remain readable.
  compactTxStores({
    retentionDepth = this.durableStoreOptions.auditRetentionDepth,
    maxSegmentEntries = this.durableStoreOptions.sealedSegmentMaxEntries,
    onPhase = null,
  } = {}) {
    this.assertStorageHealthy();
    const transitions = this.txTransitionLog
      ? this.txTransitionLog.compact({ retentionDepth, maxSegmentEntries, onPhase })
      : null;
    const settlements = this.txSettlementLog
      ? this.txSettlementLog.compact({ retentionDepth, maxSegmentEntries, onPhase })
      : null;
    return { transitions, settlements };
  }

  compactTransactionStores(options = {}) {
    return this.compactTxStores(options);
  }

  // Explicit settlement entry point. A second debit or settlement for the same hold is refused
  // with the stable code FEE_DOUBLE_DEBIT, including after restart.
  settleFeeHold(txIdToSettle, outcome, options = {}) {
    this.assertStorageHealthy();
    if (typeof txIdToSettle !== "string" || !/^[0-9a-f]{64}$/.test(txIdToSettle)) {
      throw new ChainError("BAD_TX_ID", "معرّف المعاملة يجب أن يكون SHA-256 سداسياً بطول 64 خانة.");
    }
    if (!["Committed", "ExecutionFailed", "Expired", "Cancelled", "NetworkFailure"].includes(outcome)) {
      throw new ChainError("FEE_MODEL_OUTCOME_INVALID", "نتيجة تسوية غير معروفة.");
    }
    return this.#settleHold(txIdToSettle, outcome, options);
  }

  // Policy cancellation: not executed, so only the admission fee is charged.
  async cancelTx(txIdToCancel, { reasonCode = "TX_CANCELLED_BY_POLICY" } = {}) {
    this.assertStorageHealthy();
    if (typeof txIdToCancel !== "string" || !/^[0-9a-f]{64}$/.test(txIdToCancel)) {
      throw new ChainError("BAD_TX_ID", "معرّف المعاملة يجب أن يكون SHA-256 سداسياً بطول 64 خانة.");
    }
    const status = this.txLifecycle.status(txIdToCancel).state;
    if (status === "UNKNOWN") throw new ChainError("TX_NOT_PENDING", "المعاملة غير معروفة في قائمة الانتظار.");
    if (this.txLifecycle.isTerminal(txIdToCancel)) throw new ChainError("TX_TRANSITION_TERMINAL", "المعاملة في حالة نهائية.");
    if (status !== "Queued" && status !== "Selected") {
      throw new ChainError("TX_NOT_PENDING", "المعاملة ليست في قائمة الانتظار.");
    }
    this.runTxLifecycle(() => this.txLifecycle.transition(txIdToCancel, "Cancelled", { reasonCode }));
    const pending = this.mempool.get(txIdToCancel);
    if (pending !== undefined) {
      this.mempoolBytes -= Buffer.byteLength(JSON.stringify(pending), "utf8");
      this.mempool.delete(txIdToCancel);
    }
    const hold = this.feeHolds.get(txIdToCancel);
    if (hold && hold.status === "held") {
      this.#settleHold(txIdToCancel, "Cancelled", { reasonCode });
    }
    await this.pruneMempool();
    return this.txSettlementLog ? this.txSettlementLog.get(txIdToCancel) : null;
  }

  // Execution failure: charge the admission fee plus the real execution cost only; refund excess.
  async failTxExecution(txIdToFail, { actualExecutionFee = 0n, reasonCode = "EXECUTION_FAILED" } = {}) {
    this.assertStorageHealthy();
    if (typeof txIdToFail !== "string" || !/^[0-9a-f]{64}$/.test(txIdToFail)) {
      throw new ChainError("BAD_TX_ID", "معرّف المعاملة يجب أن يكون SHA-256 سداسياً بطول 64 خانة.");
    }
    const status = this.txLifecycle.status(txIdToFail).state;
    if (status === "UNKNOWN") throw new ChainError("TX_NOT_PENDING", "المعاملة غير معروفة في قائمة الانتظار.");
    if (this.txLifecycle.isTerminal(txIdToFail)) throw new ChainError("TX_TRANSITION_TERMINAL", "المعاملة في حالة نهائية.");
    if (!this.mempool.has(txIdToFail)) throw new ChainError("TX_NOT_PENDING", "المعاملة ليست في قائمة الانتظار.");
    const actual = typeof actualExecutionFee === "bigint" ? actualExecutionFee : BigInt(actualExecutionFee);
    const hold = this.feeHolds.get(txIdToFail);
    if (hold) {
      this.#buildSettlementRecord(txIdToFail, "ExecutionFailed", hold, { executionFee: actual, reasonCode });
    }
    this.runTxLifecycle(() => this.txLifecycle.transition(txIdToFail, "Rejected", { reasonCode }));
    const pending = this.mempool.get(txIdToFail);
    if (pending !== undefined) {
      this.mempoolBytes -= Buffer.byteLength(JSON.stringify(pending), "utf8");
      this.mempool.delete(txIdToFail);
    }
    if (hold && hold.status === "held") {
      this.#settleHold(txIdToFail, "ExecutionFailed", { executionFee: actual, reasonCode });
    }
    await this.pruneMempool();
    return this.txSettlementLog ? this.txSettlementLog.get(txIdToFail) : null;
  }

  // Network failure: refund the whole hold; no funds stay locked.
  async failTxNetwork(txIdToFail, { reasonCode = "NETWORK_FAILURE" } = {}) {
    this.assertStorageHealthy();
    if (typeof txIdToFail !== "string" || !/^[0-9a-f]{64}$/.test(txIdToFail)) {
      throw new ChainError("BAD_TX_ID", "معرّف المعاملة يجب أن يكون SHA-256 سداسياً بطول 64 خانة.");
    }
    const status = this.txLifecycle.status(txIdToFail).state;
    if (status === "UNKNOWN") throw new ChainError("TX_NOT_PENDING", "المعاملة غير معروفة في قائمة الانتظار.");
    if (this.txLifecycle.isTerminal(txIdToFail)) throw new ChainError("TX_TRANSITION_TERMINAL", "المعاملة في حالة نهائية.");
    if (!this.mempool.has(txIdToFail)) throw new ChainError("TX_NOT_PENDING", "المعاملة ليست في قائمة الانتظار.");
    const target = status === "Executing" ? "Rejected" : "Cancelled";
    this.runTxLifecycle(() => this.txLifecycle.transition(txIdToFail, target, { reasonCode }));
    const pending = this.mempool.get(txIdToFail);
    if (pending !== undefined) {
      this.mempoolBytes -= Buffer.byteLength(JSON.stringify(pending), "utf8");
      this.mempool.delete(txIdToFail);
    }
    const hold = this.feeHolds.get(txIdToFail);
    if (hold && hold.status === "held") {
      this.#settleHold(txIdToFail, "NetworkFailure", { reasonCode });
    }
    await this.pruneMempool();
    return this.txSettlementLog ? this.txSettlementLog.get(txIdToFail) : null;
  }

  // Signed EVM transfers. Accepted only on state-root-enabled chains, and checked against the confirmed EVM state first.
  // Synchronous: every check is in memory, and the JSON-RPC layer answers in the same call.
  async submitEvmTx(raw) {
    return this.addEvmEntry(raw);
  }

  // Checks that must run after any earlier queued contract admission has finished.
  #prepareEvmAdmission(raw) {
    if (!hasStateRoot(this.genesis)) throw new ChainError("EVM_DISABLED", "معاملات EVM غير مفعّلة على هذه السلسلة.");
    checkEvmEntryShape(raw);
    const entry = { ...raw };
    const id = evmEntryId(entry);
    if (this.evmMempool.has(id)) return { known: true, id };
    if (this.evmTransactions && this.evmTransactions.has(id)) return { known: true, id };
    if (this.evmMempool.size >= MAX_MEMPOOL) throw new ChainError("MEMPOOL_FULL", "قائمة المعاملات المعلقة ممتلئة.");
    const entryBytes = Buffer.byteLength(JSON.stringify(entry), "utf8");
    if (entryBytes > this.maxMempoolBytes || this.evmMempoolBytes + entryBytes > this.maxMempoolBytes) {
      throw new ChainError("MEMPOOL_BYTES_FULL", "تجاوزت قائمة معاملات EVM ميزانية البيانات المعلقة لهذه العقدة.");
    }
    if (this.mempoolStore) this.mempoolStore.assertCapacity(this.#mempoolRecords({ evmEntry: entry }));
    // Clone the full EVM account set only once per mempool epoch. Applying each new entry
    // to the shadow state also enforces sequential sender nonces and prevents duplicate-nonce
    // entries from consuming repeated O(ledger-size) clone work.
    if (this.evmMempoolState === null) this.evmMempoolState = this.state.evm.clone();
    return { known: false, entry, id, entryBytes };
  }

  #looksPlainEntry(entry) {
    return entry.to !== null && entry.to !== undefined &&
      (entry.data === undefined || entry.data === "0x") &&
      (entry.accessList === undefined || entry.accessList.length === 0) &&
      this.evmMempoolState.codeOf(entry.to) === "0x";
  }

  #acceptEvmEntry(prepared) {
    this.evmMempool.set(prepared.id, prepared.entry);
    this.evmMempoolBytes += prepared.entryBytes;
    try {
      this.#durableCall(() => this.#persistMempool());
    } catch (error) {
      this.evmMempool.delete(prepared.id);
      this.evmMempoolBytes -= prepared.entryBytes;
      this.evmMempoolState = null;
      throw error;
    }
    this.gossip("/evm-tx", prepared.entry);
    return { evmTxId: prepared.id, status: "accepted" };
  }

  // Contract creation and calls need the asynchronous EVM. They are serialized in arrival order
  // so the shared shadow state cannot interleave two executions.
  #queueEvmAdmission(raw) {
    if (this.evmPendingSubmissions >= MAX_EVM_PENDING_SUBMISSIONS) {
      throw new ChainError("EVM_ADMISSION_QUEUE_FULL", "طابور قبول معاملات EVM ممتلئ؛ أعد المحاولة لاحقاً.");
    }
    const run = async () => {
      const prepared = this.#prepareEvmAdmission(raw);
      if (prepared.known) return { evmTxId: prepared.id, status: "known" };
      if (this.txReplayGuard && !(this.evmTransactions && this.evmTransactions.has(prepared.id))) {
        try { this.txReplayGuard.check(this.genesis.chainId, prepared.id); }
        catch (e) { throw new ChainError(e.code ?? "TX_REPLAY", e.message); }
      }
      try {
        await applyEvmEntry(this.evmMempoolState, prepared.entry, evmChainIdOf(this.genesis));
      } catch (err) {
        if (err instanceof EvmError) throw new ChainError("BAD_EVM_TX", err.message);
        throw err;
      }
      return this.#acceptEvmEntry(prepared);
    };
    this.evmPendingSubmissions += 1;
    const next = this.evmSubmissionQueue.then(run, run).finally(() => { this.evmPendingSubmissions -= 1; });
    this.evmSubmissionQueue = next.catch(() => {});
    return next;
  }

  addEvmEntry(raw) {
    // Plain transfers keep the synchronous path. If an async contract admission is already queued
    // or the raw entry can be a contract tx, go through the ordered queue instead.
    if (this.evmPendingSubmissions > 0 || typeof raw !== "object" || raw === null || raw.to === null || raw.to === undefined ||
        (raw.data !== undefined && raw.data !== "0x") || (raw.accessList !== undefined && raw.accessList.length > 0)) {
      return this.#queueEvmAdmission(raw);
    }
    const prepared = this.#prepareEvmAdmission(raw);
    if (prepared.known) return { evmTxId: prepared.id, status: "known" };
    if (this.txReplayGuard && !(this.evmTransactions && this.evmTransactions.has(prepared.id))) {
      try { this.txReplayGuard.check(this.genesis.chainId, prepared.id); }
      catch (e) { throw new ChainError(e.code ?? "TX_REPLAY", e.message); }
    }
    if (!this.#looksPlainEntry(prepared.entry)) return this.#queueEvmAdmission(raw);
    try {
      applyTransferEntry(this.evmMempoolState, prepared.entry, evmChainIdOf(this.genesis));
    } catch (err) {
      if (err instanceof EvmError) throw new ChainError("BAD_EVM_TX", err.message);
      throw err;
    }
    return this.#acceptEvmEntry(prepared);
  }

  // Trusted, already admitted peers that may receive mining work. Mining never adds a peer.
  miningPeers() {
    const out = [];
    for (const [url, peerId] of this.peerBook?.active ?? []) {
      if (typeof peerId === "string" && peerId.length > 0) out.push({ url, peerId });
    }
    return out;
  }

  hasPendingWork() {
    return this.mempool.size > 0 || this.evmMempool.size > 0 || this.evidence.size > 0;
  }

  // Builds the next block from the mempool, keeping only transactions that apply in order.
  async assemble(evidence) {
    const trial = await cloneState(this.state);
    const included = [];
    const fee = this.nextFee();
    const maxTxs = this.genesis.blockLimits?.maxTxs;
    // Deterministic, fee-independent order: (sender, nonce, tx id). The producer
    // cannot skip a lower-fee transaction and include a later higher-fee one.
    const ordered = orderMempoolTxs([...this.mempool.entries()], {
      txOf: ([, tx]) => tx,
      idOf: ([id]) => id,
    });
    for (const [, tx] of ordered) {
      // Honor the configured SNN transaction-count limit while preserving deterministic order.
      if (maxTxs !== undefined && included.length >= maxTxs) break;
      let applied = false;
      try {
        await applyUserTx(trial, tx, this.genesis, fee, this.tip.height + 1);
        applied = true;
      } catch {
        // Invalid after earlier transactions in this block. It is pruned after the commit.
      }
      if (applied) {
        included.push(tx);
        const id = txId(tx);
        if (this.txLifecycle && this.txLifecycle.status(id).state === "Queued") {
          this.runTxLifecycle(() => this.txLifecycle.transition(id, "Selected", {
            reasonCode: "TX_SELECTED",
            height: this.tip.height + 1,
          }));
        }
      }
    }
    const evmTxs = this.selectEvmTxs();
    const block = buildBlock({
      height: this.tip.height + 1,
      timestamp: Math.max(Date.now(), this.tip.timestamp + 1), // milliseconds, strictly increasing
      prevHash: this.tip.hash,
      txs: included,
      evidence,
      // Omitted when empty, so blocks without EVM entries keep exactly the bytes they had before.
      ...(evmTxs.length > 0 ? { evmTxs } : {}),
    });
    // Chains with state-root-enabled chains record the resulting state root before work is mined, since work covers the hash.
    const sealed = hasStateRoot(this.genesis)
      ? await attachStateRoot(this.state, block, this.tip, this.genesis, this.blocks)
      : block;
    // Under hybrid rules every block carries proof of work. An optional external provider may solve the\n    // proposer-owned candidate; otherwise the node uses its cooperative local miner.
    if (this.genesis.rules !== RULES_HYBRID) return sealed;
    // Trusted peer miners solve the exact candidate this proposer assembled. Any failure,
    // timeout or rejection falls back to the local miner; a peer never blocks block production.
    if (this.miningP2PService && this.externalMiningProvider === null) {
      const peers = this.miningPeers();
      if (peers.length > 0) {
        try {
          return await this.miningP2PService.mineWithPeers({
            config: this.genesis,
            parent: this.tip,
            block: sealed,
            chain: this.blocks,
            peers,
            signal: this.miningAbortController.signal,
          });
        } catch (error) {
          if (this.miningAbortController.signal.aborted) throw error;
          this.log("peer mining failed; falling back to local PoW: " + (error?.code ?? error?.message ?? "unknown"));
        }
      }
    }
    if (this.externalMiningProvider) {
      try {
        return await mineCandidateWithProvider({
          provider: this.externalMiningProvider,
          registry: this.miningJobRegistry,
          config: this.genesis,
          parent: this.tip,
          chain: this.blocks,
          block: sealed,
          signal: this.miningAbortController.signal,
        });
      } catch (error) {
        // External miners are an optional work source. A timeout, unavailable transport, or
        // invalid response must never bypass local PoW validation or halt a validator forever.
        if (this.miningAbortController.signal.aborted) throw error;
        this.log("external mining provider failed; falling back to local PoW");
      }
    }
    return withWorkAsync(sealed, this.genesis, this.tip, this.blocks, { signal: this.miningAbortController.signal });
  }

  // Local SNN status: mempool acceptance is neither peer acknowledgement nor consensus commitment.
  transactionStatus(id) {
    this.assertStorageHealthy();
    if (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id)) {
      throw new ChainError("BAD_TX_ID", "معرّف المعاملة يجب أن يكون SHA-256 سداسياً بطول 64 خانة.");
    }
    this.syncReceiptIndex();
    // Where the transaction stands on this node, without changing the legacy status names.
    const state = this.txLifecycle ? this.txLifecycle.status(id).state : undefined;
    const lifecycle = state === undefined ? {} : { state };
    const committed = this.snnTransactions.get(id);
    if (committed !== undefined) return { txId: id, status: "COMMITTED", scope: "local-chain", included: true, finalized: false, finality: false, ...committed, ...lifecycle };
    if (this.mempool.has(id)) return { txId: id, status: "PENDING_LOCAL", scope: "local-node", included: false, finalized: false, durable: false, finality: false, ...lifecycle };
    // NOT_FOUND is local and non-conclusive: the tx may be known to peers or previously evicted.
    return { txId: id, status: "NOT_FOUND", scope: "local-node", included: false, finalized: false, finality: false, ...lifecycle };
  }

  // Receipt for an EVM transaction hash that is in a committed block, or null.
  evmReceipt(hash) {
    this.syncReceiptIndex();
    return this.evmReceipts.get(hash) ?? null;
  }

  // Transaction object for an EVM transaction hash, from a committed block or the mempool, or null.
  // A committed transaction wins: it is final, even if an identical pending entry is still draining.
  // The mempool is keyed by the entry's canonical-JSON id, not by the transaction hash, so the hash
  // is derived per entry: it is keccak over the signed transaction, the same hash a wallet computes.
  evmTransaction(hash) {
    this.syncReceiptIndex();
    const committed = this.evmTransactions.get(hash);
    if (committed !== undefined) return committed;
    if (!hasStateRoot(this.genesis) || this.evmMempool.size === 0) return null;
    for (const entry of this.evmMempool.values()) {
      if (transactionHashOf(entry) === hash) return pendingTransaction(entry, hash);
    }
    return null;
  }

  // The index follows the chain: new blocks are added, and it is rebuilt when a block it indexed is no longer on the chain.
  #isDurableReplay(chainId, id) {
    if (chainId !== this.genesis?.chainId) return false;
    try {
      if (this.txLifecycle) {
        const state = this.txLifecycle.status(id)?.state;
        if (state === "Committed" || (state && this.txLifecycle.isTerminal(id))) return true;
      }
    } catch {}
    if (this.mempool?.has(id)) return true;
    if (this.evmMempool?.has(id)) return true;
    if (this.feeHolds?.has(id)) return true;
    if (this.snnTransactions?.has(id)) return true;
    if (this.evmTransactions?.has(id)) return true;
    if (this.txSettlementLog?.has(id)) return true;
    return false;
  }

  syncReceiptIndex() {
    let { height, hash } = this.receiptIndex;
    const oldEvm = new Set(this.evmTransactions.keys());
    const oldSnn = new Set(this.snnTransactions.keys());
    if (height >= 0 && (height >= this.blocks.length || this.blocks[height].hash !== hash)) {
      this.evmReceipts = new Map();
      this.evmTransactions = new Map();
      this.snnTransactions = new Map();
      height = -1;
      hash = null;
    }
    for (let h = height + 1; h < this.blocks.length; h++) {
      const block = this.blocks[h];
      for (const tx of block.txs ?? []) this.snnTransactions.set(txId(tx), { height: block.height, blockHash: block.hash });
      for (const { hash: txHash, receipt } of receiptsOfBlock(block, this.evmResultsByHash?.get(block.hash) ?? null)) this.evmReceipts.set(txHash, receipt);
      for (const { hash: txHash, transaction } of transactionsOfBlock(block)) this.evmTransactions.set(txHash, transaction);
      height = h;
      hash = block.hash;
    }
    if (this.txReplayGuard) {
      for (const h of oldEvm) if (!this.evmTransactions.has(h)) this.txReplayGuard.unmark(this.genesis.chainId, h);
      for (const t of oldSnn) if (!this.snnTransactions.has(t)) this.txReplayGuard.unmark(this.genesis.chainId, t);
    }
    this.receiptIndex = { height, hash };
  }

  // Every EVM mempool entry has already been applied in insertion order to evmMempoolState.
  // That shadow state is rebuilt after every commit or chain adoption, so selecting a block's
  // entries does not need another full account-state clone or signature verification pass.
  // Selection order is deterministic and fee-independent: nonce ascending, then EVM entry id.
  // Per-sender nonce order is preserved and concurrent arrival order cannot change a block.
  selectEvmTxs() {
    if (!hasStateRoot(this.genesis) || this.evmMempool.size === 0) return [];
    const ordered = [...this.evmMempool.entries()]
      .map(([id, entry]) => ({ id, entry, nonce: BigInt(entry.nonce) }))
      .sort((left, right) => {
        if (left.nonce < right.nonce) return -1;
        if (left.nonce > right.nonce) return 1;
        if (left.id < right.id) return -1;
        if (left.id > right.id) return 1;
        return 0;
      });
    const selected = [];
    let blockGasLimit = 0n;
    for (const { entry } of ordered) {
      const nextTotal = blockGasLimit + BigInt(entry.gasLimit);
      // Stop at the first entry that cannot fit instead of skipping ahead to a later transaction.
      if (nextTotal > TESTNET_GAS_POLICY.blockGasLimit) break;
      blockGasLimit = checkBlockGas(nextTotal);
      selected.push(entry);
    }
    return selected;
  }

  // ---------- Evidence ----------

  // Evidence that can be included in a block at `height`: one per validator, and only while still active.
  // Validator keys excluded from the next election by locally verified evidence or a
  // temporary local peer ban. The committed jail set is checked again in candidate building.
  bannedValidatorKeys() {
    const banned = new Set(this.evidenceValidators ?? []);
    if (this.guard && typeof this.guard.isBanned === "function") {
      for (const entry of this.genesis.validators) {
        if (entry.tlsFingerprint && this.guard.isBanned(entry.tlsFingerprint)) banned.add(entry.publicKey);
      }
    }
    return [...banned].sort();
  }

  async pendingEvidence(height) {
    const chosen = [];
    const seen = new Set();
    for (const ev of [...this.evidence.values()].sort(byEvidenceKey)) {
      if (seen.has(ev.validator) || ev.height >= height) continue;
      try {
        await verifyEvidence(ev, this.genesis.chainId, this.state);
      } catch {
        continue;
      }
      seen.add(ev.validator);
      chosen.push(ev);
    }
    return chosen;
  }

  async receiveEvidence(raw, fromUrl = null) {
    this.assertStorageHealthy();
    const ev = normalizeEvidence(raw);
    const key = evidenceKey(ev);
    if (this.evidence.has(key) || this.evidenceValidators.has(ev.validator)) return { status: "known" };
    if (ev.height > this.tip.height + 1) throw new ChainError("BAD_EVIDENCE", "الدليل يخص ارتفاعاً مستقبلياً.");
    await verifyEvidence(ev, this.genesis.chainId, this.state);
    // Re-check after signature verification so concurrent direct callers cannot add two proofs.
    if (this.evidence.has(key) || this.evidenceValidators.has(ev.validator)) return { status: "known" };
    this.evidence.set(key, ev);
    this.evidenceValidators.add(ev.validator);
    this.gossip("/evidence", ev, fromUrl);
    return { status: "accepted" };
  }

  // ---------- Consensus messages from peers ----------

  async receiveConsensus(kind, payload, fromUrl) {
    this.assertStorageHealthy();
    if (kind === "proposal") {
      const result = await this.consensus.onProposal(payload);
      if (result === "behind" && fromUrl) await this.syncIfDue(fromUrl).catch((err) => {
        if (this.storageFault !== null || err?.code === "STORAGE_FAULT") throw err;
        return null;
      });
      if (result === "new") this.gossip("/consensus", { kind, payload }, fromUrl);
      return { result };
    }
    if (kind === "vote") {
      const result = await this.consensus.onVote(payload);
      if (result === "behind" && fromUrl) await this.syncIfDue(fromUrl).catch((err) => {
        if (this.storageFault !== null || err?.code === "STORAGE_FAULT") throw err;
        return null;
      });
      if (result === "new") this.gossip("/consensus", { kind, payload }, fromUrl);
      return { result };
    }
    throw new ChainError("BAD_KIND", "نوع رسالة الإجماع غير معروف.");
  }

  // Called by the consensus engine when a block gets a quorum of precommits.
  async commitBlock(block, state) {
    return this.withChainMutation(async () => {
      this.assertStorageHealthy();
      // State was computed against a particular parent. Never append it after the tip moved.
      if (block.height !== this.tip.height + 1 || block.prevHash !== this.tip.hash) {
        throw new ChainError("STALE_BLOCK", "تغيرت ذروة السلسلة قبل اعتماد الكتلة؛ يجب إعادة التحقق منها.");
      }
      if (hasStateRoot(this.genesis)) {
        if (block.stateRoot === undefined) {
          throw new ChainError("BAD_STATE_ROOT", "الكتلة بلا جذر حالة على سلسلة مفعّلة لجذر الحالة.");
        }
        if (block.stateRoot !== stateRootOf(state, this.genesis)) {
          throw new ChainError("BAD_STATE_ROOT", "جذر الحالة لا يطابق الحالة الناتجة عن الكتلة.");
        }
      }
      const candidateBlocks = [...this.blocks, block];
      // A locally committed block that carries its own finality proof legitimately
      // overrides a durable lock at the same height. Clear the stale lock before the
      // fail-closed check so the commit (and later restart) do not halt, while sync
      // paths remain fail-closed for the same conflict.
      if (this.consensusSafety?.state?.lock) {
        const safetyState = this.consensusSafety.state;
        const lock = safetyState.lock;
        const proofRound = block?.certificate?.round ?? block?.commitCertificate?.round ??
          block?.finalityProof?.round ?? block?.finalityCertificate?.round ?? block?.proof?.round ?? null;
        // A lock is released only by a finality proof from a strictly higher round at the
        // same height (Tendermint lock-release rule). A same-or-lower round conflict stays
        // fail-closed, matching the B58 protected rule.
        if (block.height === safetyState.height && block.hash !== lock.hash &&
            hasFinalityOverrideProof(block) &&
            Number.isSafeInteger(proofRound) && proofRound > lock.round) {
          const cleared = { ...safetyState, lock: null };
          this.consensusSafety.persist(cleared);
          this.consensusSafety.state = cleared;
        }
      }
      this.assertConsensusChainCompatible(candidateBlocks);
      try {
        this.persist(candidateBlocks);
        this.persistConsensusTip(candidateBlocks);
        const adoptedTip = candidateBlocks[candidateBlocks.length - 1];
        try { this.externalAnchor.record(adoptedTip.height, adoptedTip.hash); } catch (anchorErr) { this.log("external anchor record failed: " + (anchorErr?.message ?? String(anchorErr))); }
      } catch (err) {
        if (this.storageFault === null) this.storageFault = err;
        if (this.health) { this.health.setMetric("halted", 1); this.health.recordError(err); }
        this.stop();
        throw new ChainError("STORAGE_FAULT", "فشل حفظ الكتلة؛ أوقفت العقدة نفسها لمنع متابعة الإجماع بحالة تخزين غير مؤكدة.");
      }
      if (Array.isArray(state.evmExecutionResults)) this.evmResultsByHash.set(block.hash, state.evmExecutionResults);
      const evmResults = Array.isArray(state.evmExecutionResults) ? state.evmExecutionResults : [];
      for (let i = 0; i < (block.evmTxs ?? []).length; i++) {
        const entry = block.evmTxs[i];
        const id = evmEntryId(entry);
        if (this.#feeOpRecorded.has(id)) continue;
        const res = evmResults[i] ?? {};
        const gasUsed = BigInt(res.gasUsed ?? 0n);
        const fee = BigInt(res.fee ?? 0n);
        const success = res.status === 1;
        if (this.feeModel) {
          this.feeModel.charge({
            txId: id,
            type: "evm",
            sendFee: 0n,
            executionFee: fee.toString(),
            gasUsed: gasUsed.toString(),
            total: fee.toString(),
            maxFee: fee.toString(),
            outcome: success ? "success" : "failed",
            started: true,
            success,
          });
        }
        this.#feeOpRecorded.add(id);
      }
      this.checkExternalAnchor();
      // The block is committed with a quorum, and this chain finalizes at depth one.
      for (const tx of block.txs ?? []) {
        const id = txId(tx);
        try {
          this.runTxLifecycle(() => this.txLifecycle.advanceTo(id, "Committed", {
            reasonCode: "TX_COMMITTED",
            height: block.height,
            blockHash: block.hash,
          }));
        } catch (e) {
          if (e?.code !== "TX_TRANSITION_TERMINAL") throw e;
          // A transaction may expire locally while the block is still committed by quorum.
          // Record an explicit, auditable transition to Committed instead of leaving
          // the stale terminal state in the local log or /tx-status.
          this.runTxLifecycle(() => this.txLifecycle.forceCommitted(id, {
            reasonCode: "TX_COMMITTED_AFTER_LOCAL_EXPIRY",
            height: block.height,
            blockHash: block.hash,
          }));
        }
      }
      // The fee actually debited for an SNN transaction is the block fee of the
      // parent (feeOf), not a value read from tx fields that normalise away.
      // Withdrawals pay no user fee. Charge only what the ledger moved.
      const blockFee = feeOf(this.tip, this.genesis);
      for (const tx of block.txs ?? []) {
        const id = txId(tx);
        const hold = this.feeHolds.get(id);
        if (!hold) continue;
        const admission = isWithdrawal(tx) ? 0n : blockFee;
        // Consensus currently debits only the admission fee for an SNN transfer.
        // The execution hold is therefore refunded in full; execution cost is real (zero here).
        try {
          this.#settleHold(id, "Committed", {
            admissionFee: admission,
            executionFee: 0n,
            reasonCode: "TX_COMMITTED",
            height: block.height,
            blockHash: block.hash,
          });
        } catch (e) {
          if (e?.code !== "FEE_DOUBLE_DEBIT") throw e;
          // A retried commit must not fail forever because the fee hold was already settled.
          this.log("fee settle skipped: " + (e?.message ?? String(e)));
        }
      }
      // Remove committed transactions from a private copy of the pending pools before
      // rebuilding, so the published state and pending cache change together.
      const baseMempool = new Map(this.mempool);
      let baseMempoolBytes = this.mempoolBytes;
      for (const tx of block.txs ?? []) {
        const id = txId(tx);
        const pending = baseMempool.get(id);
        if (pending !== undefined) {
          baseMempoolBytes -= Buffer.byteLength(JSON.stringify(pending), "utf8");
          baseMempool.delete(id);
        }
      }
      const baseEvmMempool = new Map(this.evmMempool);
      let baseEvmMempoolBytes = this.evmMempoolBytes;
      for (const entry of block.evmTxs ?? []) {
        const id = evmEntryId(entry);
        const pending = baseEvmMempool.get(id);
        if (pending !== undefined) {
          baseEvmMempoolBytes -= Buffer.byteLength(JSON.stringify(pending), "utf8");
          baseEvmMempool.delete(id);
        }
      }
      const rebuilt = await this.#rebuildMempool(state, block, baseMempool, baseMempoolBytes, baseEvmMempool, baseEvmMempoolBytes);
      // Publish the committed chain tip, its replayed state, and the rebuilt pending
      // cache in one synchronous step.
      this.blocks = candidateBlocks;
      this.state = state;
      this.mempool = rebuilt.mempool;
      this.mempoolBytes = rebuilt.mempoolBytes;
      this.mempoolState = rebuilt.mempoolState;
      this.mempoolStateHeight = rebuilt.baseTipHeight;
      this.evmMempool = rebuilt.evmMempool;
      this.evmMempoolBytes = rebuilt.evmMempoolBytes;
      this.evmMempoolState = rebuilt.evmMempoolState;
      for (const ev of block.evidence) {
        this.evidence.delete(evidenceKey(ev));
        this.evidenceValidators.delete(ev.validator);
      }
      for (const [key, ev] of this.evidence) {
        if (state.jailed.has(ev.validator)) {
          this.evidence.delete(key);
          this.evidenceValidators.delete(ev.validator);
        }
      }
      this.checkExternalAnchor();
      await this.#durableCall(() => this.#persistMempool());
    });
  }

  // Drops mempool entries that no longer apply after a block changed the state.
  // The rebuild is computed into fresh collections first and only published in one
  // synchronous step, so readers never observe a new chain tip with a stale
  // pending-transaction cache (or the reverse).
  async pruneMempool(targetState = this.state, targetTip = this.tip) {
    const rebuilt = await this.#rebuildMempool(targetState, targetTip);
    this.mempool = rebuilt.mempool;
    this.mempoolBytes = rebuilt.mempoolBytes;
    this.mempoolState = rebuilt.mempoolState;
    this.evmMempool = rebuilt.evmMempool;
    this.evmMempoolBytes = rebuilt.evmMempoolBytes;
    this.evmMempoolState = rebuilt.evmMempoolState;
    this.#durableCall(() => {
      this.#persistMempool();
    });
  }

  async #rebuildMempool(targetState, targetTip, baseMempool = this.mempool, baseBytes = this.mempoolBytes, baseEvmMempool = this.evmMempool, baseEvmBytes = this.evmMempoolBytes) {
    const trial = await cloneState(targetState);
    const fee = feeOf(targetTip, this.genesis);
    const newMempool = new Map();
    let newBytes = 0;
    for (const [id, tx] of [...baseMempool]) {
      try {
        await applyUserTx(trial, tx, this.genesis, fee, targetTip.height + 1);
        newMempool.set(id, tx);
        newBytes += Buffer.byteLength(JSON.stringify(tx), "utf8");
      } catch {
        let reasonCode = "TX_PRUNED_FROM_MEMPOOL";
        let outcome = "Expired";
        if (this.txLifecycle) {
          const status = this.txLifecycle.status(id);
          if (status.state !== "UNKNOWN" && !this.txLifecycle.isTerminal(id)) {
            this.runTxLifecycle(() => this.txLifecycle.transition(id, "Expired", { reasonCode }));
          } else if (status.state === "Cancelled") {
            outcome = "Cancelled";
            reasonCode = status.reasonCode ?? reasonCode;
          } else if (status.state === "Expired") {
            reasonCode = status.reasonCode ?? reasonCode;
          } else if (status.state === "Rejected") {
            outcome = null;
          }
        }
        const hold = this.feeHolds.get(id);
        if (hold && hold.status === "held" && outcome !== null) {
          // Not executed and dropped from the queue: charge admission fee only.
          this.#settleHold(id, outcome, { reasonCode });
        }
      }
    }
    // The rebuilt state is now the confirmed state plus every still-valid pending SNN transaction.
    const mempoolState = newMempool.size > 0 ? trial : null;

    let evmMempool = new Map();
    let evmMempoolBytes = 0;
    let evmMempoolState = null;
    if (hasStateRoot(this.genesis) && baseEvmMempool.size > 0) {
      const evmTrial = targetState.evm.clone();
      const chainId = evmChainIdOf(this.genesis);
      const survivors = new Map();
      let bytes = 0;
      for (const [id, entry] of [...baseEvmMempool]) {
        try {
          await applyEvmEntry(evmTrial, entry, chainId);
          survivors.set(id, entry);
          bytes += Buffer.byteLength(JSON.stringify(entry), "utf8");
        } catch {
          // Dropped from the pending EVM pool; no fee hold exists for EVM entries here.
          if (this.txReplayGuard) this.txReplayGuard.unmark(this.genesis.chainId, id);
        }
      }
      evmMempool = survivors;
      evmMempoolBytes = bytes;
      evmMempoolState = survivors.size > 0 ? evmTrial : null;
    }
    return {
      mempool: newMempool,
      mempoolBytes: newBytes,
      mempoolState,
      baseTipHeight: targetTip.height,
      evmMempool,
      evmMempoolBytes,
      evmMempoolState,
    };
  }

  // ---------- Certified blocks from peers ----------

  // Accepts a certified block that extends our tip. Certificates are checked by applyCommitted.
  async receiveBlock(block, fromUrl) {
    this.assertStorageHealthy();
    if (block === null || typeof block !== "object" || typeof block.height !== "number") {
      throw new ChainError("BAD_BLOCK", "شكل الكتلة غير صالح.");
    }
    if (block.height <= this.tip.height) {
      if (this.blocks[block.height].hash === block.hash) return { accepted: false, reason: "known" };
      if (fromUrl) await this.sync(fromUrl).catch((err) => {
        if (this.storageFault !== null || err?.code === "STORAGE_FAULT") throw err;
        return null;
      });
      return { accepted: false, reason: "conflicting block, sync requested" };
    }
    if (block.height > this.tip.height + 1) {
      if (fromUrl) await this.syncIfDue(fromUrl).catch((err) => {
        if (this.storageFault !== null || err?.code === "STORAGE_FAULT") throw err;
        return null;
      });
      return { accepted: false, reason: "behind, synced" };
    }
    if (!(block.timestamp <= Date.now() + MAX_CLOCK_DRIFT_MS)) {
      throw new ChainError("BAD_TIMESTAMP", "الكتلة مختومة بوقت أبعد من الساعة المسموحة.");
    }
    const state = await applyCommitted(this.state, block, this.tip, this.genesis, this.blocks);
    await this.commitBlock(block, state);
    this.gossip("/block", block, fromUrl);
    return { accepted: true, height: block.height };
  }

  // Shares one in-flight peer sync; current peers validate a suffix, while legacy peers use full-chain replay.
  sync(url, timeoutMs = null) {
    if (this.closing || this.closed) {
      return Promise.reject(new Error("لا يمكن مزامنة عقدة قيد الإغلاق أو مغلقة."));
    }
    // Manual and automatic triggers can overlap. Share the same in-flight operation per peer
    // so duplicate requests cannot each download and replay a full candidate chain.
    this.syncTasks ??= new Map(); // tolerate lightweight test/embedding instances without constructor state
    const existing = this.syncTasks.get(url);
    if (existing) return existing;
    let tracked;
    const resolvedTimeout = (Number.isFinite(timeoutMs) && timeoutMs >= 100) ? Number(timeoutMs) : (this.syncTimeoutMs ?? 30_000);
    const task = Promise.resolve().then(() => Promise.race([
      this.syncInternal(url),
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new ChainError("SYNC_TIMEOUT", "انتهت مهلة المزامنة مع النظير.")), resolvedTimeout);
        // Keep the timer from keeping the process alive if the sync finishes first.
        if (typeof timer?.unref === "function") timer.unref();
      }),
    ]));
    tracked = task.finally(() => {
      this.activeSyncs.delete(tracked);
      if (this.syncTasks.get(url) === tracked) this.syncTasks.delete(url);
    });
    this.activeSyncs.add(tracked);
    this.syncTasks.set(url, tracked);
    return tracked;
  }

  async syncInternal(url) {
    this.assertStorageHealthy();
    if (!this.isAllowedPeer(url)) throw new ChainError("PEER_NOT_ALLOWED", "هذا العنوان ليس نظيراً معتمداً.");

    // Current peers expose /status, allowing us to verify the committed prefix and fetch only
    // the missing suffix. A 404 falls back to the legacy full-chain exchange for compatibility.
    const statusRes = await peerRequest({
      url,
      path: "/status",
      pins: this.pins,
      identity: this.tlsIdentity,
      timeoutMs: PEER_TIMEOUT_MS,
    });
    if (statusRes.status === 200) return this.syncFromKnownPrefix(url, statusRes.body);
    if (statusRes.status !== 404) throw new ChainError("SYNC_FAILED", `تعذر قراءة حالة النظير ${url}`);
    return this.syncFullChain(url);
  }

  async syncFromKnownPrefix(url, remoteStatus) {
    if (remoteStatus === null || typeof remoteStatus !== "object" ||
        remoteStatus.chainId !== this.genesis.chainId ||
        !Number.isSafeInteger(remoteStatus.height) || remoteStatus.height < 0 ||
        typeof remoteStatus.tipHash !== "string" || !/^[0-9a-f]{64}$/.test(remoteStatus.tipHash)) {
      throw new ChainError("SYNC_FAILED", "حالة النظير غير صالحة أو تخص سلسلة أخرى.");
    }
    const baseBlocks = this.blocks;
    const baseTip = this.tip;
    const localHeight = baseTip.height;
    if (remoteStatus.height < localHeight) {
      throw new ChainError("REORG_BELOW_COMMITTED", "النظير يعرض سلسلة أقصر من السلسلة المعتمدة محلياً.");
    }
    if (remoteStatus.height === localHeight) {
      if (remoteStatus.tipHash !== this.tip.hash) {
        throw new ChainError("REORG_BELOW_COMMITTED", "النظير يعرض كتلة مختلفة عند الذروة المعتمدة.");
      }
      return { adopted: false, height: this.tip.height };
    }

    const missing = remoteStatus.height - localHeight;
    if (missing > MAX_SYNC_BLOCKS) {
      throw new ChainError("SYNC_TOO_LARGE", "عدد الكتل المفقودة يتجاوز حد جلسة المزامنة.");
    }

    // Confirm that the peer has our exact committed tip before downloading any suffix.
    const anchorRes = await peerRequest({
      url,
      path: `/blocks?from=${localHeight}&limit=1`,
      pins: this.pins,
      identity: this.tlsIdentity,
      timeoutMs: 10_000,
    });
    const anchorPage = anchorRes.status === 200 ? anchorRes.body : null;
    if (!Array.isArray(anchorPage) || anchorPage.length !== 1 ||
        anchorPage[0]?.height !== localHeight || anchorPage[0]?.hash !== baseTip.hash) {
      throw new ChainError("REORG_BELOW_COMMITTED", "النظير لا يشاركنا بادئة السلسلة المعتمدة نفسها.");
    }

    const suffix = [];
    let totalBytes = 0;
    for (let from = localHeight + 1; from <= remoteStatus.height; ) {
      const res = await peerRequest({
        url,
        path: `/blocks?from=${from}&limit=${MAX_PAGE}`,
        pins: this.pins,
        identity: this.tlsIdentity,
        timeoutMs: 10_000,
      });
      if (res.status !== 200) throw new ChainError("SYNC_FAILED", `فشل الاتصال بـ ${url}`);
      const page = res.body;
      if (!Array.isArray(page) || page.length === 0 || page.length > MAX_PAGE) {
        throw new ChainError("SYNC_FAILED", "صفحة الكتل غير صالحة أو انتهت قبل الارتفاع المعلن.");
      }
      const pageBytes = Buffer.byteLength(JSON.stringify(page), "utf8");
      if (totalBytes + pageBytes > (this.maxSyncBytes ?? MAX_SYNC_BYTES)) {
        throw new ChainError("SYNC_TOO_LARGE", "الحجم الإجمالي للاحقة السلسلة يتجاوز حد المزامنة الآمن.");
      }
      totalBytes += pageBytes;
      const remaining = remoteStatus.height - from + 1;
      const accepted = page.slice(0, remaining);
      suffix.push(...accepted);
      if (suffix.length > MAX_SYNC_BLOCKS) {
        throw new ChainError("SYNC_TOO_LARGE", "عدد كتل المزامنة يتجاوز الحد المسموح.");
      }
      from += accepted.length;
    }

    const candidateBlocks = [...baseBlocks, ...suffix];
    if (candidateBlocks[candidateBlocks.length - 1]?.hash !== remoteStatus.tipHash) {
      throw new ChainError("SYNC_FAILED", "تغيرت ذروة النظير أثناء المزامنة؛ أعد المحاولة.");
    }
    if (!keepsCommittedPrefix(baseBlocks, candidateBlocks)) {
      throw new ChainError("REORG_BELOW_COMMITTED", "السلسلة المعروضة تعيد كتابة كتل معتمدة عندنا.");
    }

    // Replay the full candidate chain from genesis to obtain a consistent state,
    // which avoids any state drift from the base state caused by concurrent
    // syncs or concurrent block production during the download window.
    const state = await replayChain(candidateBlocks, this.genesis);
    return this.adoptSyncedChain(candidateBlocks, state, baseTip);
  }

  async syncFullChain(url) {
    const baseBlocks = this.blocks;
    const baseTip = this.tip;
    const blocks = [];
    let totalBytes = 0;
    for (let from = 0; ; ) {
      const res = await peerRequest({
        url,
        path: `/blocks?from=${from}&limit=${MAX_PAGE}`,
        pins: this.pins,
        identity: this.tlsIdentity,
        timeoutMs: 10_000,
      });
      if (res.status !== 200) throw new ChainError("SYNC_FAILED", `فشل الاتصال بـ ${url}`);
      const page = res.body;
      if (!Array.isArray(page) || page.length > MAX_PAGE) throw new ChainError("SYNC_FAILED", "استجابة المزامنة غير صالحة.");
      const pageBytes = Buffer.byteLength(JSON.stringify(page), "utf8");
      if (totalBytes + pageBytes > (this.maxSyncBytes ?? MAX_SYNC_BYTES)) {
        throw new ChainError("SYNC_TOO_LARGE", "الحجم الإجمالي للسلسلة المعروضة يتجاوز حد المزامنة الآمن.");
      }
      totalBytes += pageBytes;
      blocks.push(...page);
      if (blocks.length > MAX_SYNC_BLOCKS) throw new ChainError("SYNC_FAILED", "السلسلة المعروضة أكبر من الحد المسموح.");
      if (page.length === 0) break;
      from += page.length;
    }
    if (!Array.isArray(blocks) || blocks.length === 0) return { adopted: false, height: this.tip.height };
    if (!keepsCommittedPrefix(baseBlocks, blocks)) {
      throw new ChainError("REORG_BELOW_COMMITTED", "السلسلة المعروضة تعيد كتابة كتل معتمدة عندنا.");
    }
    if (this.genesis.rules !== RULES_HYBRID && blocks.length <= this.blocks.length) {
      return { adopted: false, height: this.tip.height };
    }
    const state = await replayChain(blocks, this.genesis);
    return this.adoptSyncedChain(blocks, state, baseTip);
  }

  async adoptSyncedChain(candidateBlocks, state, baseTip) {
    return this.withChainMutation(async () => {
      this.assertStorageHealthy();
      if (this.tip.height !== baseTip.height || this.tip.hash !== baseTip.hash) {
        throw new ChainError("SYNC_STALE", "تغيرت ذروة السلسلة أثناء تنزيل المزامنة؛ أُلغيت النتيجة القديمة وأعيدت المحاولة لاحقاً.");
      }
      if (!decideAdoption(this.blocks, candidateBlocks, this.genesis).adopt) {
        return { adopted: false, height: this.tip.height };
      }
      // A synced chain is only adopted when its last state root matches the replayed state.
      this.assertReplayedStateRoot(candidateBlocks, state);
      // Fail closed: a synced chain that conflicts with the durable consensus lock must
      // never be adopted silently. The lock is only overridden by a chain that carries the
      // required finality proof, as enforced by assertConsensusChainCompatible.
      this.assertConsensusChainCompatible(candidateBlocks);
      try {
        this.persist(candidateBlocks);
        this.persistConsensusTip(candidateBlocks);
        const adoptedTip = candidateBlocks[candidateBlocks.length - 1];
        try { this.externalAnchor.record(adoptedTip.height, adoptedTip.hash); } catch (anchorErr) { this.log("external anchor record failed: " + (anchorErr?.message ?? String(anchorErr))); }
      } catch (err) {
        if (this.storageFault === null) this.storageFault = err;
        this.stop();
        throw new ChainError("STORAGE_FAULT", "فشل حفظ السلسلة المتزامنة؛ أوقفت العقدة نفسها لمنع متابعة العمل بحالة تخزين غير مؤكدة.");
      }
      this.runTxLifecycle(() => this.txLifecycle.reconcileChain(this.chainTransactions(candidateBlocks), { repairTerminal: true }));
      if (this.rewardClaims) {
        try { this.rewardClaims.reconcileChain(candidateBlocks); } catch (e) { this.log("reward claim reconcile skipped: " + (e?.message ?? String(e))); }
      }
      const adoptedTip = candidateBlocks[candidateBlocks.length - 1];
      const rebuilt = await this.#rebuildMempool(state, adoptedTip, this.mempool, this.mempoolBytes, this.evmMempool, this.evmMempoolBytes);
      // Publish the adopted chain, its replayed state, and the rebuilt pending cache
      // in one synchronous step, so a concurrent wallet read or submit cannot see a
      // new tip with a stale pending-transaction nonce.
      this.blocks = candidateBlocks;
      this.state = state;
      if (state.evmExecutionResultsByHash) this.evmResultsByHash = state.evmExecutionResultsByHash;
      this.mempool = rebuilt.mempool;
      this.mempoolBytes = rebuilt.mempoolBytes;
      this.mempoolState = rebuilt.mempoolState;
      this.mempoolStateHeight = rebuilt.baseTipHeight;
      this.evmMempool = rebuilt.evmMempool;
      this.evmMempoolBytes = rebuilt.evmMempoolBytes;
      this.evmMempoolState = rebuilt.evmMempoolState;
      this.syncReceiptIndex();
      this.checkExternalAnchor();
      for (const [key, ev] of this.evidence) {
        if (state.jailed.has(ev.validator)) {
          this.evidence.delete(key);
          this.evidenceValidators.delete(ev.validator);
        }
      }
      await this.#durableCall(() => this.#persistMempool());
      this.#durableCall(() => this.#reconcileSettlements());
      return { adopted: true, height: this.tip.height };
    });
  }

  async syncFromPeers(options = {}) {
    if (this.closing || this.closed) return;
    const maxDurationMs = (options && Number.isFinite(options.maxDurationMs) && options.maxDurationMs >= 100)
      ? Number(options.maxDurationMs) : Infinity;
    const deadline = maxDurationMs === Infinity ? Infinity : Date.now() + maxDurationMs;
    this.catchUpAttempts = (this.catchUpAttempts ?? 0) + 1;
    const startedHeight = this.tip?.height ?? 0;
    let lastHeight = startedHeight;
    let stalledRounds = 0;
    let anyFailure = false;
    for (let round = 0; round < 8 && !this.closing && !this.closed; round++) {
      if (deadline !== Infinity && Date.now() >= deadline) {
        this.log("syncFromPeers: bounded duration reached, stopping catch-up");
        break;
      }
      let progress = false;
      const peersForRound = [...this.peers];
      let orderedPeers = peersForRound;
      try {
        const beacon = createRoundBeacon({
          roundId: `sync:${this.genesis.chainId}:${this.tip?.height ?? 0}:${round}`,
          chainId: this.genesis.chainId,
          participants: peersForRound,
        });
        for (let index = 0; index < peersForRound.length; index += 1) {
          beacon.commit(peersForRound[index], this.tip?.height ?? 0, index + 1);
          beacon.reveal(peersForRound[index], this.tip?.height ?? 0, index + 1);
        }
        const seed = beacon.seed;
        const graph = {
          nodes: peersForRound,
          edges: peersForRound.flatMap((a, i) => peersForRound.slice(i + 1).map((b) => [a, b, 1])),
          hamiltonian: "adjacency",
        };
        const sample = samplePeers({ seed, graph, candidates: peersForRound, count: peersForRound.length });
        if (verifyQuantumWalkSample(sample, graph) && sample.selected.length === peersForRound.length) {
          orderedPeers = sample.selected;
        }
      } catch {
        orderedPeers = peersForRound;
      }
      for (let peerIndex = 0; peerIndex < orderedPeers.length; peerIndex += 1) {
        const peer = orderedPeers[peerIndex];
        if (peerIndex > 0) await new Promise((resolve) => setTimeout(resolve, staggeredDelay(peerIndex, 50)));
        if (this.closing || this.closed) break;
        if (deadline !== Infinity && Date.now() >= deadline) break;
        let lastErr = null;
        for (let attempt = 0; attempt < 5 && !this.closing && !this.closed; attempt++) {
          if (deadline !== Infinity && Date.now() >= deadline) break;
          try {
            const remaining = deadline === Infinity ? this.syncTimeoutMs : Math.max(100, deadline - Date.now());
            const perPeerTimeout = Math.min(this.syncTimeoutMs ?? 30_000, remaining);
            await this.sync(peer, perPeerTimeout);
            lastErr = null;
            break;
          } catch (err) {
            if (this.storageFault !== null || err?.code === "STORAGE_FAULT") throw err;
            lastErr = err;
            anyFailure = true;
            if (attempt < 4) await new Promise((r) => setTimeout(r, jitteredRetryDelay(attempt, 100, 50, `${peer}:${attempt}`)));
          }
        }
        if (lastErr !== null) {
          this.log("sync peer error: " + peer + " " + (lastErr?.code ?? "") + " " + (lastErr?.message ?? ""));
          // Ordinary peer/network failures must not prevent trying the remaining configured peers.
        }
      }
      if (deadline !== Infinity && Date.now() >= deadline) {
        this.log("syncFromPeers: bounded duration reached, stopping catch-up");
        break;
      }
      if ((this.tip?.height ?? 0) > lastHeight) {
        lastHeight = this.tip.height;
        stalledRounds = 0;
        progress = true;
      } else {
        stalledRounds += 1;
      }
      if (stalledRounds >= 2) {
        if (lastHeight === startedHeight) this.stalledHeads = (this.stalledHeads ?? 0) + 1;
        break;
      }
      if (!progress && round > 0) break;
    }
    if ((this.tip?.height ?? 0) <= startedHeight && this.peers.size > 0) {
      this.catchUpFailures = (this.catchUpFailures ?? 0) + 1;
    }
  }

  p2pStats() {
    if (!this.miningDistributor) this.miningDistributor = new MiningDistributor();
    if (!this.ddosGuard) this.ddosGuard = new P2PDDoSGuard({ reputation: this.peerReputation ?? null });
    if (!this.feeMarket) this.feeMarket = new FeeMarket();
    if (!this.rewardClaims) this.rewardClaims = new RewardClaimStore({ filePath: join(this.dataDir, "reward-claims.jsonl") });
    const dist = this.miningDistributor.stats();
    const guard = this.ddosGuard.stats();
    const fee = this.feeMarket.estimateFee(Array.from(this.mempool?.values?.() ?? []));
    return {
      peers: dist.peers,
      jobsSent: dist.deliveredMessages,
      jobsReceived: dist.jobs,
      rejected: dist.rejected + guard.rejected,
      blockedPeers: dist.blockedPeers,
      catchUpAttempts: this.catchUpAttempts ?? 0,
      catchUpFailures: this.catchUpFailures ?? 0,
      stalledHeads: this.stalledHeads ?? 0,
      backpressureDrops: guard.rejected,
      limits: guard.limits,
      fee,
      duplicateClaims: this.rewardClaims.duplicateClaims,
      rejectedShares: this.rewardClaims.rejectedShares,
      acceptedShares: this.acceptedShares ?? 0,
      invalidPow: this.invalidPow ?? 0,
      credited: this.rewardClaims.claims?.size ?? this.credited ?? 0,
      peerReputation: this.peerReputationStats(),
      peerReputationBans: this.peerReputationBanSummary(),
    };
  }

}

// ---------- HTTP interface ----------

function sendJson(res, status, body, { close = false } = {}) {
  const text = JSON.stringify(body, (key, value) => (typeof value === "bigint" ? value.toString() : value));
  const headers = { "content-type": "application/json", "content-length": Buffer.byteLength(text) };
  if (close) {
    headers.connection = "close";
    res.once("finish", () => res.socket?.destroy());
  }
  res.writeHead(status, headers);
  res.end(text);
}

export async function readRawBody(req) {
  const preRead = req?.[P2P_PRE_READ_RAW_BODY];
  if (preRead !== undefined) return preRead;
  const context = req?.[P2P_REQUEST_BODY_LIMIT];
  const maxBytes = context?.maxMessageBytes ?? MAX_BODY_BYTES;
  const code = context ? "P2P_MESSAGE_TOO_LARGE" : "TOO_LARGE";
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > maxBytes) throw new ChainError(code, "الطلب أكبر من الحد المسموح.");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

const MAX_JSON_NESTING_DEPTH = 32;

function jsonNestingDepth(text) {
  let depth = 0, max = 0, inStr = false, esc = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (c === "\\") { esc = true; continue; }
      if (c === "\"") inStr = false;
      continue;
    }
    if (c === "\"") { inStr = true; continue; }
    if (c === "{" || c === "[") { depth++; if (depth > max) max = depth; }
    else if (c === "}" || c === "]") { depth--; if (depth < 0) return Infinity; }
  }
  if (inStr) return Infinity;
  if (depth < 0) return Infinity;
  return max;
}

function parseJsonBody(rawBody) {
  try {
    // Fatal UTF-8 decoding prevents replacement-character normalization from
    // silently changing the bytes that an admission digest is meant to bind.
    const text = new TextDecoder("utf-8", { fatal: true }).decode(rawBody);
    if (text.length > 0 && jsonNestingDepth(text) > MAX_JSON_NESTING_DEPTH) {
      throw new ChainError("RPC_JSON_TOO_DEEP", "JSON nesting exceeds the allowed depth.");
    }
    return JSON.parse(text || "null");
  } catch (err) {
    if (err && err.code === "RPC_JSON_TOO_DEEP") throw err;
    throw new ChainError("BAD_JSON", "الطلب ليس JSON صالحاً أو ترميزه UTF-8 غير صالح.");
  }
}

export async function readJsonWithRawBody(req) {
  const rawBody = await readRawBody(req);
  return Object.freeze({ body: parseJsonBody(rawBody), rawBody });
}

async function readJson(req) {
  return parseJsonBody(await readRawBody(req));
}

function requirePeerUrl(body) {
  if (typeof body?.url !== "string" || !/^https?:\/\//.test(body.url)) {
    throw new ChainError("BAD_PEER", "عنوان النظير غير صالح.");
  }
  return body.url;
}

// Token bucket per remote address. The address comes from the socket, not from a header a peer can set.
// The hard cap prevents an attacker using many source addresses from growing this map without bound.
// When full, expired entries are reclaimed; new addresses fail closed until capacity is available.
export function makeLimiter({ maxBuckets = 10_000, ratePerSec = RATE_PER_SEC, burst = RATE_BURST } = {}) {
  if (!Number.isSafeInteger(maxBuckets) || maxBuckets < 1 ||
      !Number.isSafeInteger(ratePerSec) || ratePerSec < 1 ||
      !Number.isSafeInteger(burst) || burst < 1) {
    throw new TypeError("rate limiter limits must be positive safe integers");
  }
  const buckets = new Map(); // insertion order is least-recently-used to most-recently-used
  let lastNow = 0;
  return (key) => {
    // Clamp clock rollback so LRU order and expiry timestamps remain consistent.
    const now = Math.max(Date.now(), lastNow);
    lastNow = now;
    let b = buckets.get(key);
    if (!b) {
      // Only the oldest entry can be expired: every access moves its bucket to the end.
      // This makes reclamation amortized O(number of removed buckets), not a full-map scan
      // for every new address when the table is full.
      while (buckets.size >= maxBuckets) {
        const oldest = buckets.entries().next().value;
        if (!oldest || now - oldest[1].at <= 60_000) return false;
        buckets.delete(oldest[0]);
      }
      b = { tokens: burst, at: now };
    } else {
      b.tokens = Math.min(burst, b.tokens + ((now - b.at) * ratePerSec) / 1000);
      b.at = now;
      buckets.delete(key); // move active bucket to the most-recently-used end
    }
    if (b.tokens < 1) {
      buckets.set(key, b);
      return false;
    }
    b.tokens -= 1;
    buckets.set(key, b);
    return true;
  };
}

// tlsOptions: { key, cert } PEM. Without it the server is plain HTTP, which only tests should use.
// abuseOptions: optional P2P abuse limit overrides; defaults come from node.p2pAbuseLimits or the shared defaults.
// B130: a stable reputation id for a peer, derived from the TLS fingerprint
// when one is pinned and from the remote address otherwise. Unknown shapes get
// a "peer:" prefix so an address can never be confused with a public key.
function reputationPeerIdOf(peer) {
  if (typeof peer !== "string" || peer.length === 0) return null;
  if (/^[0-9a-f]{32,128}$/i.test(peer)) return peer.toLowerCase();
  if (/^[A-Za-z][A-Za-z0-9._:-]{1,127}$/.test(peer)) return peer;
  return "peer:" + peer;
}

export function createHttpServer(node, tlsOptions = null, abuseOptions = node?.p2pAbuseLimits ?? {}) {
  const limits = normalizeP2PAbuseLimits(abuseOptions);
  const log = typeof node?.log === "function" ? node.log : () => {};
  const securityOptions = (abuseOptions && typeof abuseOptions === "object") ? (abuseOptions.securityOptions ?? {}) : {};
  const requirePostQuantum = securityOptions.requirePostQuantum === true || node?.requirePostQuantum === true;
  const logReject = (code, peer) => {
    try {
      log(`p2p-reject code=${code} peer=${peer ?? "unknown"}`);
      // B130: protocol violations feed the reputation ledger. Plain rate
      // limiting stays with the limiter, so a slow client is throttled but not
      // banned, and the guard handles transport-level floods itself.
      const reputation = node?.peerReputation ?? null;
      const offense = offenseCodeForViolation(code);
      if (reputation && offense !== null && offense !== "RATE_LIMIT_EXCEEDED") {
        const peerId = reputationPeerIdOf(peer);
        if (peerId !== null) reputation.recordOffense(peerId, offense, Date.now());
      }
    } catch { /* logging and reputation must not break request handling */ }
  };
  // B122: per-route service limits. Mining and consensus routes have their own
  // per-peer token bucket and a tighter request body cap than the global default.
  const ROUTE_LIMITS = Object.freeze({
    "/mining/work": Object.freeze({ ratePerSec: 10, burst: 20, maxMessageBytes: 64 * 1024 }),
    "/mining/solution": Object.freeze({ ratePerSec: 10, burst: 20, maxMessageBytes: 64 * 1024 }),
    "/consensus": Object.freeze({ ratePerSec: 50, burst: 100, maxMessageBytes: 512 * 1024 }),
  });
  const routeLimiters = new Map();
  for (const [routePath, cfg] of Object.entries(ROUTE_LIMITS)) {
    routeLimiters.set(routePath, makeLimiter({ maxBuckets: limits.maxRateBuckets, ratePerSec: cfg.ratePerSec, burst: cfg.burst }));
  }
  const p2pConfig = VALIDATED_PROTOCOL_CONFIG.p2p;
  const envelopeGuard = new EnvelopeReplayGuard({ now: () => Date.now() });
  const identityQuota = new VerifiedIdentityQuota({ now: () => Date.now() });
  const checkIdentityQuota = (res, identity, route) => {
    const result = identityQuota.check(identity, route, Date.now());
    if (!result.ok) {
      logReject(result.code, identity);
      res.setHeader("Retry-After", "1");
      sendJson(res, 429, { error: "identity quota exceeded", code: result.code });
      return false;
    }
    return true;
  };
  const verifyMiningPeerEnvelope = async (peerId, body) => {
    const key = node.authenticatedPeers?.get?.(peerId)?.publicKey;
    if (typeof key !== "string" || !/^[0-9a-f]{64}$/i.test(key)) {
      return { ok: false, status: 403, error: "peer key unknown", code: "MINING_PEER_KEY_UNKNOWN" };
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return { ok: false, status: 400, error: "invalid body", code: "MINING_PEER_BODY_INVALID" };
    }
    // B123: when a signed timestamped envelope is supplied, verify it strictly
    // (schema, clock skew, replay window, Ed25519 signature) and reject replay
    // or stale sequence numbers per session before touching the mining service.
    if (body.envelope !== undefined) {
      try {
        const verified = await envelopeGuard.accept(body.envelope, { publicKeyHex: key, now: Date.now() });
        if (verified.peerId !== peerId) {
          return { ok: false, status: 403, error: "envelope peer mismatch", code: "ENVELOPE_PEER_MISMATCH" };
        }
        const message = body.message ?? verified.payload?.message ?? verified.payload;
        return { ok: true, message, envelope: verified };
      } catch (error) {
        const code = typeof error?.code === "string" ? error.code : "ENVELOPE_INVALID";
        const status = (code === "ENVELOPE_SEQ_REPLAY" || code === "ENVELOPE_REPLAY_WINDOW") ? 409 : 403;
        return { ok: false, status, error: error?.message ?? "envelope rejected", code };
      }
    }
    if (typeof body.signature !== "string" || body.signature.length === 0) {
      return { ok: false, status: 403, error: "signature required", code: "MINING_PEER_SIGNATURE_REQUIRED" };
    }
    const ok = await verifyWorkMessageSignature(body.message, key, body.signature);
    if (!ok) return { ok: false, status: 403, error: "signature invalid", code: "MINING_PEER_SIGNATURE_INVALID" };
    return { ok: true, message: body.message };
  };
  const allow = makeLimiter({ maxBuckets: limits.maxRateBuckets, ratePerSec: limits.maxPerPeerRatePerSec, burst: limits.maxPerPeerBurst });
  const allowPubkey = makeLimiter({ maxBuckets: limits.maxRateBuckets, ratePerSec: limits.maxPerPubkeyRatePerSec, burst: limits.maxPerPubkeyBurst });
  const allowConnection = createConnectionRateLimiter({ ratePerSec: limits.maxPerConnectionRatePerSec, burst: limits.maxPerConnectionBurst });
  const connections = new P2PConnectionLimiter({ maxPerPeer: limits.maxConnectionsPerPeer, maxGlobal: limits.maxConnectionsGlobal });
  const outstanding = new P2POutstandingLimiter({ maxPerPeer: limits.maxOutstandingRequestsPerPeer, maxTotal: limits.maxOutstandingRequestsTotal });
  const dispatch = new BoundedPeerQueue({
    maxConcurrent: limits.maxConcurrentRequests,
    maxLength: limits.maxQueueLength,
    maxPerPeer: Math.min(p2pConfig.maxQueuePerPeer, limits.maxQueueLength),
    name: "p2p",
  });
  const guard = node.guard ?? (node.guard = new PeerGuard());
  const ddosGuard = new P2PDDoSGuard({
    maxMessageBytes: limits.maxMessageBytes,
    maxConnections: limits.maxConnectionsGlobal,
    ratePerSec: limits.maxPerPeerRatePerSec,
    burst: limits.maxPerPeerBurst,
    reputation: null,
    rateCheck: (peerId) => allow(peerId),
    now: () => Date.now(),
  });
  if (node) node.ddosGuard = ddosGuard;
  const pipeline = new SecurityPipeline({
    name: "p2p-http",
    now: () => Date.now(),
    limits: { maxMessageBytes: limits.maxMessageBytes },
    reputation: node?.peerReputation ?? null,
    peerGuard: guard,
    envelopeGuard,
    quota: identityQuota,
    ddosGuard,
    requirePostQuantum,
  });
  const sendError = (res, err, peer, fingerprint) => {
    const abuse = err instanceof P2PAbuseError || (typeof err?.code === "string" && err.code.startsWith("P2P_"));
    const known = err instanceof LedgerError || err instanceof ChainError || err instanceof OwnerKeyConsensusError || err instanceof Stage5IntegrationError || err instanceof ConsensusFinalityError || abuse;
    const storageFault = err?.code === "STORAGE_FAULT";
    if (abuse) logReject(err.code, peer);
    // A local disk failure is not evidence of peer misconduct; do not penalize its certificate.
    if (known && !abuse && !storageFault && fingerprint !== null) guard.recordBad(fingerprint, err.code);
    const status = abuse
      ? (err.code === "P2P_MESSAGE_TOO_LARGE" ? 413 : (err.code === "P2P_QUEUE_FULL" ? 503 : 429))
      : storageFault ? 503 : (err?.code === "TOO_LARGE" ? 413 : known ? 400 : 500);
    return sendJson(res, status, {
      error: known ? err.message : "internal error",
      code: known ? err.code : "INTERNAL",
    }, { close: err?.code === "P2P_MESSAGE_TOO_LARGE" });
  };
  const processRequest = async (req, res, peer) => {
    const fingerprint = peerFingerprintOf(req.socket);
    // A banned pinned peer gets no answer at all.
    if (fingerprint !== null && guard.isBanned(fingerprint)) {
      req.socket.destroy();
      return;
    }
    try {
      const url = new URL(req.url, "http://localhost");
      const { pathname } = url;
      // Sent by peers, used only to skip them when re-gossiping. It never adds a peer.
      const fromUrl = req.headers["x-peer-url"] || null;
      // B123: identity-bound quota for generic P2P channels (hybrid, block, tx,
      // evidence, ...). The mining/submit-share/consensus routes apply their own
      // quota after signature verification below, so they are excluded here.
      const SELF_QUOTA_ROUTES = new Set(["/mining/work", "/mining/solution", "/submit-share", "/consensus"]);
      if (req.method === "POST" && !SELF_QUOTA_ROUTES.has(pathname)) {
        const identity = fingerprint !== null
          ? (node.authenticatedPeerCertificates?.get?.(fingerprint) ?? fingerprint)
          : peer;
        if (!checkIdentityQuota(res, identity, "/p2p-channel")) return;
      }

      if (req.method === "GET" && pathname === "/status") return sendJson(res, 200, node.status());
      if (req.method === "GET" && pathname === "/work") {
        const job = {
          jobId: "job-" + (node.genesis?.chainId ?? "test") + "-1",
          chainId: node.genesis?.chainId ?? "test",
          height: 1,
          parentHash: "0".repeat(64),
          merkleRoot: "0".repeat(64),
          timestamp: Date.now(),
          target: "f".repeat(64),
          nonceStart: 0,
          nonceCount: 1000000,
          expiresAt: Date.now() + 600000,
        };
        node.miningJobs = node.miningJobs ?? new Map();
        node.miningJobIds = node.miningJobIds ?? new Set();
        node.miningJobs.set(job.jobId, job);
        node.miningJobIds.add(job.jobId);
        return sendJson(res, 200, job);
      }
      if (req.method === "GET" && pathname === "/healthz") {
        const status = node.status();
        const tip = node.tip ?? null;
        const lastBlockAgeSeconds = tip && Number.isFinite(Number(tip.timestamp))
          ? Math.max(0, (Date.now() - Number(tip.timestamp)) / 1000)
          : null;
        const ok = (status.healthOk !== false) && (lastBlockAgeSeconds === null || lastBlockAgeSeconds < 300);
        return sendJson(res, ok ? 200 : 503, {
          ok,
          height: status.height,
          lastBlockAgeSeconds,
          peerCount: Array.isArray(status.peers) ? status.peers.length : 0,
          mempoolSize: status.mempool,
        });
      }
      if (req.method === "GET" && pathname === "/update/status") {
        let status;
        if (typeof node?.updateStatus === "function") status = node.updateStatus();
        else if (node?.updateService && typeof node.updateService.status === "function") status = node.updateService.status();
        else status = { version: null, expiresAt: null, lastCheckAt: null, status: "unavailable", lastMetadataHash: null, lastError: null };
        // Keep the response small.
        const body = {
          version: status?.version ?? null,
          expiresAt: status?.expiresAt ?? null,
          lastCheckAt: status?.lastCheckAt ?? null,
          status: status?.status ?? "unknown",
        };
        return sendJson(res, 200, body);
      }
      if (req.method === "POST" && pathname === "/submit-share") {
        let body = null;
        try {
          const raw = await readRawBody(req);
          body = parseJsonBody(raw);
        } catch (e) {
          node.rejectedShares = (node.rejectedShares ?? 0) + 1;
          return sendJson(res, 400, { accepted: false, code: "SHARE_BODY_INVALID" });
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          node.rejectedShares = (node.rejectedShares ?? 0) + 1;
          return sendJson(res, 400, { accepted: false, code: "SHARE_BODY_INVALID" });
        }
        // Hybrid mode only: must be sealed.
        if (!body.packet && !body.sealed) {
          node.rejectedShares = (node.rejectedShares ?? 0) + 1;
          return sendJson(res, 400, { accepted: false, code: "SHARE_UNSEALED" });
        }
        if (!node.hybridTransport) {
          node.rejectedShares = (node.rejectedShares ?? 0) + 1;
          return sendJson(res, 503, { accepted: false, code: "HYBRID_TRANSPORT_UNAVAILABLE" });
        }
        try {
          let share = body;
          let peerId = (typeof body.minerId === "string" && body.minerId) ? body.minerId :
                      (typeof body.peerId === "string" && body.peerId) ? body.peerId : "anonymous";
          const b64 = body.packet ?? body.sealed;
          const packet = channelPacketFromBase64(b64);
          const opened = node.hybridTransport.open(peerId, packet, { chainId: node.genesis?.chainId });
          share = JSON.parse(new TextDecoder().decode(opened));
          if (typeof share.minerId === "string" && share.minerId) peerId = share.minerId;

          if (typeof share.jobId !== "string" || !Number.isSafeInteger(share.nonce)) {
            node.rejectedShares = (node.rejectedShares ?? 0) + 1;
            return sendJson(res, 400, { accepted: false, code: "SHARE_INVALID" });
          }
          const job = (node.miningJobs ?? new Map()).get(share.jobId);
          if (!job) {
            node.rejectedShares = (node.rejectedShares ?? 0) + 1;
            return sendJson(res, 400, { accepted: false, code: "SHARE_UNKNOWN_JOB" });
          }
          const start = Number.isSafeInteger(job.nonceStart) ? job.nonceStart : 0;
          const count = Number.isSafeInteger(job.nonceCount) ? job.nonceCount : 0;
          if (share.nonce < start || share.nonce >= start + count) {
            node.rejectedShares = (node.rejectedShares ?? 0) + 1;
            return sendJson(res, 400, { accepted: false, code: "SHARE_NONCE_OUT_OF_RANGE" });
          }
          // PoW verification.
          const target = BigInt("0x" + job.target);
          const header = {
            chainId: job.chainId,
            height: job.height,
            parentHash: job.parentHash,
            merkleRoot: job.merkleRoot,
            timestamp: job.timestamp,
            target,
            nonce: share.nonce,
          };
          const hash = workHash(header);
          const hashHex = hash.toString(16).padStart(64, "0");
          if (typeof share.hash === "string" && share.hash.toLowerCase() !== hashHex) {
            node.invalidPow = (node.invalidPow ?? 0) + 1;
            node.rejectedShares = (node.rejectedShares ?? 0) + 1;
            return sendJson(res, 400, { accepted: false, code: "SHARE_POW_INVALID" });
          }
          if (hash > target) {
            node.invalidPow = (node.invalidPow ?? 0) + 1;
            node.rejectedShares = (node.rejectedShares ?? 0) + 1;
            return sendJson(res, 400, { accepted: false, code: "SHARE_POW_INVALID" });
          }

          // B122: the share must belong to this job/chain and carry a hash that matches
          // the work actually computed. A missing hash would let a signature cover empty text.
          if (typeof share.chainId === "string" && share.chainId !== job.chainId) {
            node.rejectedShares = (node.rejectedShares ?? 0) + 1;
            return sendJson(res, 400, { accepted: false, code: "SHARE_WRONG_CHAIN" });
          }
          if (typeof job.expiresAt === "number" && Number.isFinite(job.expiresAt) && job.expiresAt <= Date.now()) {
            node.rejectedShares = (node.rejectedShares ?? 0) + 1;
            return sendJson(res, 400, { accepted: false, code: "SHARE_JOB_EXPIRED" });
          }
          if (typeof share.hash !== "string" || share.hash.toLowerCase() !== hashHex) {
            node.invalidPow = (node.invalidPow ?? 0) + 1;
            node.rejectedShares = (node.rejectedShares ?? 0) + 1;
            return sendJson(res, 400, { accepted: false, code: "SHARE_POW_INVALID" });
          }

          // Credit once via durable reward claim store. B122: the dedup key excludes the
          // self-declared peer/miner id, so the same work (job + nonce) cannot be credited
          // twice by resending it under another identity or after a restart.
          node.rewardClaims = node.rewardClaims ?? new RewardClaimStore({ filePath: join(node.dataDir, "reward-claims.jsonl") });
          const shareId = `${job.chainId}:${share.jobId}:${share.nonce}`;
          // Reject an exact replay at the HTTP layer so duplicate shares are not reported as accepted.
          if (node.rewardClaims.idempotencyKeys.has(shareId)) {
            node.rejectedShares = (node.rejectedShares ?? 0) + 1;
            return sendJson(res, 400, { accepted: false, code: "DUPLICATE_SHARE" });
          }
          const publicKey = share.publicKey ?? share.pubKey ?? null;
          const mlPublicKey = share.mlPublicKey ?? share.mlPubKey ?? null;
          const identity = publicKey ? createHash("sha256").update(String(publicKey)).digest("hex") : peerId;
          const blockHash = job.parentHash ?? job.merkleRoot ?? "";
          const shareSignature = share.signature ?? share.sig ?? share.s ?? null;
          const signMessage = `${job.chainId}:${job.height}:${share.jobId}:${job.parentHash}:${share.nonce}:${(share.hash ?? "").toLowerCase()}:${peerId}`;
          // Full hybrid signature is mandatory: Ed25519 plus the second factor, no fallback.
          // Routed through the unified security pipeline as a PQ-required path.
          try {
            await pipeline.runFrom("signature", {
              peerId: peerId ?? "anonymous",
              requirePostQuantum: true,
              missingPqCode: "SHARE_HYBRID_SIGNATURE_REQUIRED",
              invalidPqCode: "SHARE_SIGNATURE_INVALID",
              postQuantum: { signature: shareSignature, ed25519PublicKey: publicKey, mldsa65PublicKey: mlPublicKey, message: signMessage },
            }, async () => {});
          } catch (err) {
            node.rejectedShares = (node.rejectedShares ?? 0) + 1;
            return sendJson(res, 400, { accepted: false, code: err?.code ?? "SHARE_SIGNATURE_INVALID" });
          }
          if (!shareSignature || !publicKey || !mlPublicKey) {
            node.rejectedShares = (node.rejectedShares ?? 0) + 1;
            return sendJson(res, 400, { accepted: false, code: "SHARE_HYBRID_SIGNATURE_REQUIRED" });
          }
          // B123: verify the hybrid signature before applying the identity quota,
          // so quota is charged only to a verified miner identity.
          let preverified = false;
          try {
            const edPub = Buffer.from(String(publicKey ?? ""), "hex");
            const mlPub = Buffer.from(String(mlPublicKey ?? ""), "hex");
            const envBuf = Buffer.from(String(shareSignature ?? ""), "hex");
            if (edPub.length === 32 && mlPub.length === 1952 && envBuf.length > 0) {
              const decoded = decodeHybridSignatureEnvelope(new Uint8Array(envBuf));
              if (Buffer.from(decoded.payload).toString("utf8") === String(signMessage)) {
                preverified = verifyHybridSignature(new Uint8Array(envBuf), new Uint8Array(edPub), new Uint8Array(mlPub), { enabled: true }) === true;
              }
            }
          } catch {
            preverified = false;
          }
          if (!preverified) {
            node.rejectedShares = (node.rejectedShares ?? 0) + 1;
            return sendJson(res, 400, { accepted: false, code: "SHARE_SIGNATURE_INVALID" });
          }
          if (!checkIdentityQuota(res, identity, "/submit-share")) {
            node.rejectedShares = (node.rejectedShares ?? 0) + 1;
            return;
          }
          try {
            await node.rewardClaims.recordClaim({
              identity,
              height: job.height,
              blockHash,
              peerId: peerId,
              publicKey,
              signature: shareSignature,
              chainId: job.chainId,
              message: signMessage,
              idempotencyKey: shareId,
              // Durable store must reject a replay too, not only the HTTP pre-check.
              rejectIdempotentReplay: true,
              verifyHybrid: async (pk, msg, sig) => {
                try {
                  const edPub = Buffer.from(String(pk ?? ""), "hex");
                  const mlPub = Buffer.from(String(mlPublicKey ?? ""), "hex");
                  const envBuf = Buffer.from(String(sig ?? ""), "hex");
                  if (edPub.length !== 32 || mlPub.length !== 1952 || envBuf.length === 0) return false;
                  const decoded = decodeHybridSignatureEnvelope(new Uint8Array(envBuf));
                  if (Buffer.from(decoded.payload).toString("utf8") !== String(msg)) return false;
                  return verifyHybridSignature(new Uint8Array(envBuf), new Uint8Array(edPub), new Uint8Array(mlPub), { enabled: true }) === true;
                } catch {
                  return false;
                }
              },
            });
          } catch (err) {
            const rawCode = (err && err.code) ? err.code : "SHARE_REJECTED";
            const code = rawCode === "REWARD_CLAIM_SIGNATURE_INVALID" ? "SHARE_SIGNATURE_INVALID" : rawCode;
            if (code === "REWARD_SECURITY_DUPLICATE_CREDIT" || code === "REWARD_CLAIM_REPLAY" || code === "REWARD_CLAIM_IDEMPOTENCY_REPLAY") {
              node.rejectedShares = (node.rejectedShares ?? 0) + 1;
              return sendJson(res, 400, { accepted: false, code: "DUPLICATE_SHARE" });
            }
            node.rejectedShares = (node.rejectedShares ?? 0) + 1;
            return sendJson(res, 400, { accepted: false, code });
          }

          node.acceptedShares = (node.acceptedShares ?? 0) + 1;
          node.credited = (node.credited ?? 0) + 1;
          return sendJson(res, 200, { accepted: true, shareId });
        } catch (err) {
          node.rejectedShares = (node.rejectedShares ?? 0) + 1;
          const code = (err && err.code) ? err.code : "SHARE_REJECTED";
          return sendJson(res, 400, { accepted: false, code });
        }
      }
      if (req.method === "GET" && pathname === "/hybrid-identity") {
        if (!node.hybridTransport) return sendJson(res, 503, { error: "hybrid unavailable", code: "HYBRID_TRANSPORT_UNAVAILABLE" });
        return sendJson(res, 200, { keys: node.hybridTransport.localKeys ?? node.hybridTransport.currentKeys ?? null });
      }
      if (req.method === "GET" && pathname === "/identity") {
        if (!node.nodeIdentity) return sendJson(res, 404, { error: "no identity", code: "NO_IDENTITY" });
        return sendJson(res, 200, { chainId: node.genesis.chainId, nodeId: node.nodeIdentity.nodeId, publicKey: node.nodeIdentity.publicKey, admission: { version: 1, required: true, purpose: P2P_HELLO_ADMISSION_PURPOSE } });
      }
      if (req.method === "POST" && pathname === "/admission/challenge") {
        if (!node.admissionSecret || !node.admissionReplayLedger || !node.initialized) {
          return sendJson(res, 503, { error: "admission verifier unavailable", code: "ADMISSION_UNAVAILABLE" });
        }
        const request = await readJson(req);
        if (!request || typeof request !== "object" || Array.isArray(request) ||
            Object.getPrototypeOf(request) !== Object.prototype ||
            Reflect.ownKeys(request).length !== 2 ||
            !Object.hasOwn(request, "purpose") || !Object.hasOwn(request, "payloadDigest") ||
            !P2P_ADMISSION_PURPOSES.includes(request.purpose)) {
          throw new ChainError("ADMISSION_CHALLENGE_REQUEST_INVALID", "طلب تحدي Admission غير صالح.");
        }
        return sendJson(res, 200, createAdmissionChallenge({
          secret: node.admissionSecret,
          chainId: node.genesis.chainId,
          purpose: request.purpose,
          payloadDigest: request.payloadDigest,
          difficultyBits: admissionDifficultyBitsForPurpose(request.purpose),
          ttlMs: 60_000,
        }));
      }
      if (req.method === "GET" && pathname === "/challenge") {
        if (!node.nodeIdentity) return sendJson(res, 404, { error: "no identity", code: "NO_IDENTITY" });
        return sendJson(res, 200, node.handshake.challenge());
      }
      if (req.method === "POST" && pathname === "/hello") {
        if (!node.nodeIdentity) return sendJson(res, 404, { error: "no identity", code: "NO_IDENTITY" });
        // The Hashcash proof was verified and durably consumed before this handler was queued.
        const rawBody = await readRawBody(req);
        const body = parseJsonBody(rawBody);
        const peerIdentity = await node.handshake.verify(body);
        const isNewPeer = !node.authenticatedPeers.has(peerIdentity.nodeId);
        if (fingerprint !== null) {
          node.authenticatedPeerCertificates ??= new Map();
          const boundNodeId = node.authenticatedPeerCertificates.get(fingerprint);
          if (boundNodeId !== undefined && boundNodeId !== peerIdentity.nodeId) {
            throw new ChainError("PEER_IDENTITY_CONFLICT", "شهادة TLS موثقة مرتبطة مسبقاً بهوية عقدة أخرى.");
          }
          if (boundNodeId === undefined && node.authenticatedPeerCertificates.size >= MAX_AUTHENTICATED_PEERS) {
            throw new ChainError("AUTHENTICATED_PEER_LIMIT", "بلغ عدد شهادات النظراء الموثقة الحد المسموح.");
          }
        }
        if (isNewPeer && node.authenticatedPeers.size >= MAX_AUTHENTICATED_PEERS) {
          throw new ChainError("AUTHENTICATED_PEER_LIMIT", "بلغ عدد النظراء الموثقين الحد المسموح.");
        }
        let sourceKey = null;
        if (isNewPeer) {
          sourceKey = peerSourceKeyForAddress(req.socket?.remoteAddress ?? "");
          node.authenticatedPeerSources ??= new Map();
          const maxInbound = node.peerSourceLimits?.maxInboundPeersPerSource ?? PEER_SOURCE_LIMIT_DEFAULTS.maxInboundPeersPerSource;
          if ((node.authenticatedPeerSources.get(sourceKey) ?? 0) >= maxInbound) {
            throw new ChainError("P2P_SOURCE_INBOUND_LIMIT", "بلغ حد المصدر الواحد للنظراء الموثقين.");
          }
        }
        if (fingerprint !== null) {
          node.authenticatedPeerCertificates ??= new Map();
          node.authenticatedPeerCertificates.set(fingerprint, peerIdentity.nodeId);
        }
        node.authenticatedPeers.set(peerIdentity.nodeId, { publicKey: peerIdentity.publicKey, at: Date.now() });
        if (isNewPeer) {
          node.authenticatedPeerSources ??= new Map();
          node.authenticatedPeerSources.set(sourceKey, (node.authenticatedPeerSources.get(sourceKey) ?? 0) + 1);
        }
        return sendJson(res, 200, { authenticated: peerIdentity.nodeId });
      }
      // Hybrid transport endpoints (B14).
      if (req.method === "GET" && pathname === "/hybrid/keys") {
        if (!node.hybridTransport) return sendJson(res, 404, { error: "hybrid transport disabled", code: "HYBRID_TRANSPORT_DISABLED" });
        return sendJson(res, 200, { peerId: node.selfUrl ?? node.nodeIdentity?.nodeId ?? null, suite: node.hybridTransport.suite ?? HYBRID_TRANSPORT_SUITE, version: HYBRID_TRANSPORT_VERSION, keys: node.hybridTransport.localKeys });
      }
      if (req.method === "POST" && pathname === "/hybrid/handshake") {
        if (!node.hybridTransport) return sendJson(res, 404, { error: "hybrid transport required", code: "HYBRID_TRANSPORT_REQUIRED" });
        const body = await readJson(req);
        const peerId = (typeof body?.peerId === "string" && body.peerId.length > 0) ? body.peerId : (fingerprint === null ? "unknown" : (node.authenticatedPeerCertificates?.get(fingerprint) ?? "unknown"));
        try {
          const r = node.hybridTransport.handshake(peerId, body?.keys ?? body);
          return sendJson(res, 200, r);
        } catch (e) {
          return sendJson(res, 400, { error: e?.message ?? "handshake failed", code: e?.code ?? "HYBRID_TRANSPORT_HANDSHAKE_FAILED" });
        }
      }
      if (req.method === "POST" && pathname === "/hybrid") {
        if (!node.hybridTransport) return sendJson(res, 404, { error: "hybrid transport required", code: "HYBRID_TRANSPORT_REQUIRED" });
        const body = await readJson(req);
        const packet = body?.packet ?? body?.envelope ?? body?.message ?? body;
        const peerId = (typeof body?.peerId === "string" && body.peerId.length > 0) ? body.peerId : (fromUrl ?? "unknown");
        let plaintext;
        try {
          plaintext = node.hybridTransport.open(peerId, packet, body?.aad ?? {});
        } catch (e) {
          if (fingerprint !== null && node.guard) { try { node.guard.recordBad(fingerprint, e?.code ?? "HYBRID_BAD"); } catch {} }
          return sendJson(res, 400, { error: e?.message ?? "open failed", code: e?.code ?? "HYBRID_OPEN_FAILED" });
        }
        let msg = plaintext;
        if (Buffer.isBuffer(msg) || msg instanceof Uint8Array) {
          try { msg = JSON.parse(Buffer.from(msg).toString("utf8")); } catch { msg = { type: "RAW", data: Buffer.from(msg).toString("base64") }; }
        } else if (typeof msg === "string") {
          try { msg = JSON.parse(msg); } catch { msg = { type: "TEXT", text: msg }; }
        }
        try {
          const result = await node.run(() => node.handleHybridMessage(msg, peerId, fromUrl));
          return sendJson(res, 200, result ?? { ok: true });
        } catch (e) {
          const known = e instanceof LedgerError || e instanceof ChainError;
          return sendJson(res, known ? 400 : 500, { error: known ? e.message : "internal error", code: known ? e.code : "INTERNAL" });
        }
      }
      // Gate plaintext peer message paths when hybrid transport is required/enabled.
      if (node.hybridTransport && (pathname === "/block" || pathname === "/tx" || pathname === "/evm-tx" || pathname === "/consensus" || pathname === "/evidence")) {
        return sendJson(res, 410, { error: "plaintext path disabled; use hybrid channel", code: "HYBRID_PLAINTEXT_DISABLED" });
      }
      if (req.method === "GET" && pathname === "/validators") return sendJson(res, 200, node.validatorsInfo());
      if (req.method === "GET" && pathname === "/peers") {
        const peers = [...(node.selfUrl ? [node.selfUrl] : []), ...(node.peerBook?.activeUrls() ?? [])];
        return sendJson(res, 200, { peers: peers.slice(0, MAX_PEER_LIST) });
      }
      if (req.method === "GET" && pathname === "/blocks") {
        const from = Number(url.searchParams.get("from") ?? 0);
        const limit = Number(url.searchParams.get("limit") ?? MAX_PAGE);
        return sendJson(res, 200, node.blocksFrom(Number.isInteger(from) && from >= 0 ? from : 0, limit));
      }
      if (req.method === "GET" && pathname === "/balance") {
        return sendJson(res, 200, node.balance(url.searchParams.get("address") ?? ""));
      }
      if (req.method === "POST" && pathname === "/rpc") {
        const body = await readJson(req);
        // JSON-RPC includes eth_sendRawTransaction and receipt-index reads; serialize the
        // entire dispatch with block commits, sync adoption, and the native transaction routes.
        const RPC_TIMEOUT_MS = 60_000;
        let timer;
        const timeoutPromise = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new ChainError("RPC_TIMEOUT", "JSON-RPC request timed out.")), RPC_TIMEOUT_MS);
        });
        try {
          const result = await Promise.race([node.run(() => handleRpc(node, body)), timeoutPromise]);
          return sendJson(res, 200, result);
        } catch (err) {
          if (err && err.code === "RPC_TIMEOUT") return sendJson(res, 504, { error: err.message, code: err.code });
          throw err;
        } finally { if (timer) clearTimeout(timer); }
      }
      if (req.method === "GET" && pathname === "/tx-status") {
        const id = url.searchParams.get("txId");
        return sendJson(res, 200, await node.run(() => node.transactionStatus(id)));
      }
      if (req.method === "POST" && pathname === "/tx") {
        const body = await readJson(req);
        return sendJson(res, 200, await node.run(() => node.submitTx(body)));
      }
      if (req.method === "POST" && pathname === "/evm-tx") {
        const body = await readJson(req);
        return sendJson(res, 200, await node.run(() => node.submitEvmTx(body)));
      }
      if (req.method === "POST" && pathname === "/owner/checkpoint") {
        const body = await readJson(req);
        return sendJson(res, 200, await node.run(() => node.recordOwnerCheckpoint(body)));
      }
      if (req.method === "POST" && pathname === "/owner/commitment") {
        const body = await readJson(req);
        return sendJson(res, 200, await node.run(() => node.recordOwnerCommitment(body)));
      }
      if (req.method === "POST" && pathname === "/owner/consensus-change") {
        const body = await readJson(req);
        return sendJson(res, 200, await node.run(() => node.recordOwnerConsensusChange(body)));
      }
      if (req.method === "POST" && pathname === "/block") {
        const body = await readJson(req);
        return sendJson(res, 200, await node.run(() => node.receiveBlock(body, fromUrl)));
      }
      if (req.method === "GET" && pathname === "/mining/status") {
        if (!node.miningP2PService) return sendJson(res, 404, { error: "mining off", code: "MINING_OFF" });
        return sendJson(res, 200, node.miningP2PService.status({ height: node.tip.height, tipHash: node.tip.hash }));
      }
      if (req.method === "GET" && pathname === "/phone-mining/status") {
        if (!node.phoneMiningSupervisor) return sendJson(res, 404, { error: "phone mining off", code: "PHONE_MINING_OFF" });
        return sendJson(res, 200, node.phoneMiningSupervisor.status());
      }
      if (req.method === "GET" && pathname === "/mining/phone/status") {
        if (!node.phoneMiningSupervisor) return sendJson(res, 404, { error: "phone mining off", code: "PHONE_MINING_OFF" });
        return sendJson(res, 200, node.phoneMiningSupervisor.status());
      }
      if (req.method === "POST" && pathname === "/mining/work") {
        if (!node.miningP2PService) return sendJson(res, 404, { error: "mining off", code: "MINING_OFF" });
        const peerId = fingerprint === null ? null : node.authenticatedPeerCertificates?.get(fingerprint) ?? null;
        if (!peerId) return sendJson(res, 403, { error: "unknown peer", code: "MINING_PEER_UNKNOWN" });
        const body = await readJson(req);
        const verified = await verifyMiningPeerEnvelope(peerId, body);
        if (!verified.ok) return sendJson(res, verified.status, { error: verified.error, code: verified.code });
        if (!checkIdentityQuota(res, peerId, "/mining/work")) return;
        return sendJson(res, 200, await node.run(() => node.miningP2PService.answerWorkRequest({
          peerId,
          raw: verified.message ?? body.message,
          config: node.genesis,
          currentTip: node.tip,
          expectedTarget: expectedTarget(node.genesis, node.tip, node.blocks, node.tip.height + 1),
          signal: node.miningAbortController?.signal,
        })));
      }
      if (req.method === "POST" && pathname === "/mining/solution") {
        if (!node.miningP2PService) return sendJson(res, 404, { error: "mining off", code: "MINING_OFF" });
        // The peer identity comes from the pinned TLS certificate bound during admission,
        // never from a field the caller can set.
        const peerId = fingerprint === null ? null : node.authenticatedPeerCertificates?.get(fingerprint) ?? null;
        if (!peerId) return sendJson(res, 403, { error: "unknown peer", code: "MINING_PEER_UNKNOWN" });
        const body = await readJson(req);
        const verified = await verifyMiningPeerEnvelope(peerId, body);
        if (!verified.ok) return sendJson(res, verified.status, { error: verified.error, code: verified.code });
        if (!checkIdentityQuota(res, peerId, "/mining/solution")) return;
        return sendJson(res, 200, await node.run(() => node.miningP2PService.handleSolution({
          peerId,
          raw: verified.message ?? body.message,
          config: node.genesis,
          currentTip: node.tip,
          expectedTarget: expectedTarget(node.genesis, node.tip, node.blocks, node.tip.height + 1),
        })));
      }
      if (req.method === "POST" && pathname === "/consensus") {
        const body = await readJson(req);
        let kind = body?.kind;
        let payload = body?.payload;
        if (body?.envelope !== undefined) {
          const envPeerId = body.envelope?.peerId;
          const key = node.authenticatedPeers?.get?.(envPeerId)?.publicKey;
          if (typeof key !== "string") {
            return sendJson(res, 403, { error: "envelope peer unknown", code: "ENVELOPE_PEER_KEY_UNKNOWN" });
          }
          let verified;
          try {
            verified = await envelopeGuard.accept(body.envelope, { publicKeyHex: key, now: Date.now() });
          } catch (error) {
            const code = typeof error?.code === "string" ? error.code : "ENVELOPE_INVALID";
            const status = (code === "ENVELOPE_SEQ_REPLAY" || code === "ENVELOPE_REPLAY_WINDOW") ? 409 : 403;
            return sendJson(res, status, { error: error?.message ?? "envelope rejected", code });
          }
          if (!checkIdentityQuota(res, verified.peerId, "/consensus")) return;
          kind = verified.payload?.kind ?? body.kind;
          payload = verified.payload?.payload ?? body.payload;
        } else {
          const identity = fingerprint !== null
            ? (node.authenticatedPeerCertificates?.get?.(fingerprint) ?? fingerprint)
            : peer;
          if (!checkIdentityQuota(res, identity, "/consensus")) return;
        }
        return sendJson(res, 200, await node.run(() => node.receiveConsensus(kind, payload, fromUrl)));
      }
      if (req.method === "POST" && pathname === "/evidence") {
        const body = await readJson(req);
        return sendJson(res, 200, await node.run(() => node.receiveEvidence(body, fromUrl)));
      }
      if (req.method === "POST" && pathname === "/sync") {
        const body = await readJson(req);
        const peer = requirePeerUrl(body);
        return sendJson(res, 200, await node.run(() => node.sync(peer)));
      }
      return sendJson(res, 404, { error: "not found" });
    } catch (err) {
      return sendError(res, err, peer, fingerprint);
    }
  };
  const handler = async (req, res) => {
    const remote = req.socket.remoteAddress ?? "unknown";
    const fingerprint = peerFingerprintOf(req.socket);
    const peer = fingerprint ?? remote;
    // A banned pinned peer gets no answer at all.
    if (fingerprint !== null && guard.isBanned(fingerprint)) {
      req.socket.destroy();
      return;
    }
    // B130: a peer banned by the reputation ledger is refused before any size,
    // rate, admission or queue work is done.
    const reputationPeerId = reputationPeerIdOf(peer);
    let reputationBan = reputationPeerId !== null && node?.peerReputation
      ? node.peerReputation.banInfo(reputationPeerId, Date.now())
      : null;
    // Route the reputation decision through the unified security pipeline so it
    // is counted and reported alongside the other protections.
    try {
      await pipeline.run({ peerId: reputationPeerId ?? peer, reputationId: reputationPeerId, peerGuardId: fingerprint, skipSize: true, skipRate: false }, async () => {});
    } catch (err) {
      if (err?.code === "PEER_BANNED") {
        reputationBan = err.ban ?? reputationBan;
        logReject("PEER_BANNED", peer);
        return sendJson(res, 403, {
          error: "peer banned",
          code: "PEER_BANNED",
          level: reputationBan?.level ?? "hard",
          bannedUntil: reputationBan?.bannedUntil ?? null,
        });
      }
      if (err?.code === "PEER_GUARD_BANNED") {
        req.socket.destroy();
        return;
      }
      if (err?.code === "RATE_LIMITED") {
        logReject("RATE_LIMITED", peer);
        res.setHeader("Retry-After", "1");
        return sendJson(res, 429, { error: "rate limited", code: "RATE_LIMITED" });
      }
      throw err;
    }
    if (reputationBan !== null) {
      logReject("PEER_BANNED", peer);
      return sendJson(res, 403, {
        error: "peer banned",
        code: "PEER_BANNED",
        level: reputationBan.level,
        bannedUntil: reputationBan.bannedUntil,
      });
    }
    // Key the per-peer rate limit by the authenticated TLS fingerprint when one
    // is available, so peers that legitimately share an IP (localhost testnets,
    // NAT) do not consume each other's token bucket. Fall back to the remote
    // address for unpinned/unauthenticated connections. Routed through the
    // unified pipeline (DDoS guard holds the authoritative bucket).
    const pubkey = req.headers["x-miner-pubkey"] ?? req.headers["x-pubkey"];
    if (typeof pubkey === "string" && pubkey.length > 0) {
      if (!allowPubkey(pubkey)) {
        logReject("P2P_PUBKEY_RATE_LIMITED", peer);
        res.setHeader("Retry-After", "1");
        return sendJson(res, 429, { error: "pubkey rate limited", code: "P2P_PUBKEY_RATE_LIMITED" });
      }
    }
    if (!allowConnection(req.socket)) {
      logReject("P2P_CONNECTION_RATE_LIMITED", peer);
      return sendJson(res, 429, { error: "connection rate limited", code: "P2P_CONNECTION_RATE_LIMITED" });
    }
    let pathname = null;
    try { pathname = new URL(req.url, "http://localhost").pathname; } catch { pathname = null; }
    const routeConfig = pathname !== null ? ROUTE_LIMITS[pathname] ?? null : null;
    const effectiveMaxBytes = routeConfig ? Math.min(limits.maxMessageBytes, routeConfig.maxMessageBytes) : limits.maxMessageBytes;
    // Reject a declared oversized body before reading or queuing the request.
    const declaredHeader = req.headers["content-length"];
    if (declaredHeader !== undefined) {
      const declared = Number(declaredHeader);
      if (!Number.isSafeInteger(declared) || declared < 0) {
        logReject("P2P_BAD_CONTENT_LENGTH", peer);
        return sendJson(res, 400, { error: "invalid content-length", code: "P2P_BAD_CONTENT_LENGTH" });
      }
      if (declared > effectiveMaxBytes) {
        logReject("P2P_MESSAGE_TOO_LARGE", peer);
        return sendJson(res, 413, { error: "message too large", code: "P2P_MESSAGE_TOO_LARGE" }, { close: true });
      }
    }
    if (routeConfig) {
      const routeLimiter = routeLimiters.get(pathname);
      if (!routeLimiter || !routeLimiter(peer)) {
        logReject("P2P_ROUTE_RATE_LIMITED", peer);
        res.setHeader("Retry-After", "1");
        return sendJson(res, 429, { error: "route rate limited", code: "P2P_ROUTE_RATE_LIMITED" });
      }
    }
    const admitted = outstanding.admit(peer);
    if (!admitted.ok) {
      logReject(admitted.code, peer);
      return sendJson(res, 429, { error: "too many outstanding requests", code: admitted.code });
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      outstanding.release(peer);
    };
    res.once?.("finish", release);
    res.once?.("close", release);
    req[P2P_REQUEST_BODY_LIMIT] = { maxMessageBytes: effectiveMaxBytes };
    const admissionPurpose = pathname === null ? null : admissionPurposeForPath(pathname, req.method);
    const sessionRoute = pathname !== null && isSessionAdmissionPath(pathname, req.method);
    const sessionAdmitted = sessionRoute && (fingerprint !== null
      ? node.admissionSessions?.has(fingerprint) === true
      : req.socket?.[P2P_ADMISSION_SESSION] === true);
    if (admissionPurpose !== null && !sessionAdmitted) {
      try {
        if (pathname === "/hello" && !node.nodeIdentity) {
          release();
          return sendJson(res, 404, { error: "no identity", code: "NO_IDENTITY" });
        }
        let rawBody;
        if (req.method !== "GET" && req.method !== "HEAD") {
          // Read bounded bytes only. No JSON parsing, queueing or storage happens
          // until the proof is verified and its nonce is durably consumed.
          rawBody = await readRawBody(req);
          req[P2P_PRE_READ_RAW_BODY] = rawBody;
        }
        requireInboundAdmission({
          node, method: req.method, url: req.url, pathname, rawBody, headers: req.headers,
        });
        if (sessionRoute) {
          req.socket[P2P_ADMISSION_SESSION] = true;
          if (fingerprint !== null) {
            node.admissionSessions ??= new Set();
            if (node.admissionSessions.size < MAX_ADMISSION_SESSIONS) node.admissionSessions.add(fingerprint);
          }
        }
      } catch (error) {
        release();
        return sendError(res, error, peer, fingerprint);
      }
    }
    const handleInternalError = () => {
      if (!res.headersSent) {
        logReject("P2P_INTERNAL", peer);
        sendJson(res, 500, { error: "internal error", code: "INTERNAL" });
      } else {
        res.destroy();
      }
    };
    try {
      const enqueued = dispatch.enqueue(peer, () => processRequest(req, res, peer));
      if (!enqueued.accepted) {
        release();
        logReject(enqueued.code, peer);
        return sendJson(res, 503, {
          error: enqueued.code === "P2P_PEER_QUEUE_FULL" ? "peer request queue is full" : "request queue is full",
          code: enqueued.code,
        });
      }
      enqueued.promise.catch(handleInternalError).finally(release);
    } catch (error) {
      release();
      const code = error instanceof P2PAbuseError ? error.code : "P2P_QUEUE_FULL";
      logReject(code, peer);
      return sendJson(res, code === "P2P_QUEUE_FULL" ? 503 : 429, {
        error: code === "P2P_QUEUE_FULL" ? "request queue is full" : "request rejected",
        code,
      });
    }
  };
  let server;
  if (!tlsOptions) {
    server = http.createServer({ maxHeaderSize: limits.maxHeaderBytes }, handler);
  } else {
    // Mutual TLS: the server asks for a client certificate, and drops any connection whose
    // certificate fingerprint is not a validator pin, before any HTTP bytes are parsed.
    server = https.createServer(
      // The validator's SPKI fingerprint is checked by the secureConnection listener below before HTTP handling.
      // codeql[js/disabling-certificate-validation]
      // lgtm[js/disabling-certificate-validation]
      { ...tlsOptions, ...TLS_VERSION_OPTIONS, requestCert: true, rejectUnauthorized: false, maxHeaderSize: limits.maxHeaderBytes }, // nosemgrep: problem-based-packs.insecure-transport.js-node.bypass-tls-verification.bypass-tls-verification -- self-signed mTLS peers are authenticated by SPKI pinning before HTTP handling
      handler,
    );
    server.prependListener("secureConnection", (socket) => {
      if (!isPinnedSocket(socket, node.pins)) socket.destroy();
    });
  }
  server.headersTimeout = limits.headersTimeoutMs;
  server.requestTimeout = limits.requestTimeoutMs;
  server.keepAliveTimeout = limits.keepAliveTimeoutMs;
  server.maxHeadersCount = 64;
  server.maxRequestsPerSocket = limits.maxRequestsPerSocket;
  server.on("connection", (socket) => {
    const peer = socket.remoteAddress ?? "unknown";
    const admission = connections.admit(peer);
    if (!admission.ok) {
      logReject(admission.code, peer);
      socket.destroy();
      return;
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      connections.release(peer);
    };
    socket.once("close", release);
  });
  server.p2pAbuseLimits = limits;
  server.securityPipeline = pipeline;
  server.securityPipelineReport = () => pipeline.report();
  server.p2pAbuseStats = () => ({
    connections: connections.stats(),
    outstanding: outstanding.stats(),
    queue: dispatch.stats(),
    identityQuota: identityQuota.stats(),
    envelopeGuard: envelopeGuard.stats(),
    securityPipeline: pipeline.report(),
  });
  return server;
}
