// Opt-in proposer node with durable mining lease wiring.
// Legacy ChainNode behavior in node.js is unchanged. This subclass adds the lease listener.
import { RULES_HYBRID } from "../chain/core.js";
import { DurableMiningLeaseStore } from "./mining-lease-store.js";
import { formatStorageVerificationReport, recordStorageStartup } from "./storage-integrity-report.js";
import { MiningLeaseCoordinator } from "./mining-lease-coordinator.js";
import { MiningJobRegistry } from "./mining-job-contract.js";
import { ExternalMinerHttpsTransport } from "./external-miner-https-transport.js";
import { ChainNode as BaseChainNode, makeLimiter, createHttpServer } from "./node.js";

export { makeLimiter, createHttpServer };

export class LeaseMinerChainNode extends BaseChainNode {
  constructor(options) {
    super(options);
    this.miningLeaseStore = null;
    this.miningLeaseCoordinator = null;
  }

  listenExternalMiners({ tlsOptions, port, host = "127.0.0.1", leaseStorePath = null,
    proposerEpoch = 0, leaseNonceCount = 1_000_000, leaseRewardUnits = 1n,
    leaseMaxJobs = 256, ...limits } = {}) {
    if (leaseStorePath === null) {
      return super.listenExternalMiners({ tlsOptions, port, host, ...limits });
    }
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
    let leaseStore = null;
    const previousRegistry = this.miningJobRegistry;
    const previousPeerRegistry = this.miningP2PService?.registry ?? null;
    const previousPeerBrokerRegistry = this.miningP2PService?.broker?.registry ?? null;
    let transport = null;
    const storageVerification = [];
    try {
      recordStorageStartup(storageVerification, "mining-lease-store", () => {
        leaseStore = new DurableMiningLeaseStore(leaseStorePath, {
          identity: this.genesis.chainId + "|" + (this.nodeIdentity?.nodeId ?? "self"),
          maxRecords: this.durableStoreOptions.maxMiningLeaseEntries,
          maxFileBytes: this.durableStoreOptions.maxMiningLeaseBytes,
        });
        return leaseStore.verificationSummary();
      });
      // Lease mode uses the lease journal as the authoritative durable acceptance record
      // for the external-miner listener. The peer-miner path keeps its own durable
      // submission registry so a restart cannot reopen P2P replay either.
      this.miningJobRegistry = new MiningJobRegistry({ submissionStore: null });
      const coordinator = new MiningLeaseCoordinator({
        leaseStore,
        proposerEpoch,
        leaseNonceCount,
        rewardUnits: leaseRewardUnits,
        maxJobs: leaseMaxJobs,
      });
      if (this.miningP2PService) {
        if (this.miningSubmissionStore) {
          const peerRegistry = new MiningJobRegistry({ submissionStore: this.miningSubmissionStore });
          this.miningP2PService.registry = peerRegistry;
          this.miningP2PService.broker.registry = peerRegistry;
        }
        this.miningP2PService.attachLeaseStore(leaseStore, { proposerEpoch });
      }
      transport = new ExternalMinerHttpsTransport({
        tlsOptions,
        ...limits,
        leaseStore,
        leaseCoordinator: coordinator,
        proposerEpoch,
        leaseNonceCount,
      });
      const server = transport.listen({ port, host });
      this.externalMinerTransport = transport;
      this.externalMiningProvider = transport.provider;
      this.miningLeaseStore = leaseStore;
      this.miningLeaseCoordinator = coordinator;
      this.log(formatStorageVerificationReport(storageVerification));
      return server;
    } catch (error) {
      this.log(formatStorageVerificationReport(storageVerification));
      this.miningJobRegistry = previousRegistry;
      this.miningLeaseCoordinator = null;
      if (this.miningP2PService) {
        try { this.miningP2PService.attachLeaseStore(null); } catch { /* preserve startup error */ }
        if (previousPeerRegistry !== null) this.miningP2PService.registry = previousPeerRegistry;
        if (previousPeerBrokerRegistry !== null) this.miningP2PService.broker.registry = previousPeerBrokerRegistry;
      }
      if (transport) void transport.close();
      if (leaseStore) {
        try { leaseStore.close(); } catch { /* preserve startup error */ }
      }
      throw error;
    }
  }

  miningRewardBalance(minerId) {
    return this.miningLeaseCoordinator?.rewardBalance(minerId) ?? 0n;
  }

  async close() {
    if (this.closing || this.closed) return super.close();
    this.closing = true;
    this.stop();
    const shutdownErrors = [];
    const externalMinerTransport = this.externalMinerTransport;
    this.externalMinerTransport = null;
    this.miningLeaseCoordinator = null;
    if (this.miningP2PService) {
      try { this.miningP2PService.attachLeaseStore(null); } catch { /* preserve close errors */ }
    }
    if (externalMinerTransport) {
      try { await externalMinerTransport.close(); } catch (error) { shutdownErrors.push(error); }
      this.externalMiningProvider = null;
    }
    const miningLeaseStore = this.miningLeaseStore;
    this.miningLeaseStore = null;
    if (miningLeaseStore) {
      try { miningLeaseStore.close(); } catch (error) { shutdownErrors.push(error); }
    }
    try {
      await super.close();
    } catch (error) {
      if (error instanceof AggregateError) shutdownErrors.push(...error.errors);
      else shutdownErrors.push(error);
    }
    if (shutdownErrors.length > 0) {
      throw new AggregateError(shutdownErrors, "Failed to close all node resources safely.");
    }
  }
}
