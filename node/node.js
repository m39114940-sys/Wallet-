// Public node entry point. The core node lives in node-core.js.
// This wrapper adds the opt-in durable mining lease listener without changing default behavior.
import { RULES_HYBRID } from "../chain/core.js";
import { DurableMiningLeaseStore } from "./mining-lease-store.js";
import { MiningJobRegistry } from "./mining-job-contract.js";
import { ExternalMinerHttpsTransport } from "./external-miner-https-transport.js";
import { ChainNode as BaseChainNode, makeLimiter, createHttpServer } from "./node-core.js";

export { makeLimiter, createHttpServer };

export class ChainNode extends BaseChainNode {
  constructor(options) {
    super(options);
    this.miningLeaseStore = null;
  }

  listenExternalMiners({ tlsOptions, port, host = "127.0.0.1", leaseStorePath = null,
    proposerEpoch = 0, leaseNonceCount = 1_000_000, ...limits } = {}) {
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
    let transport = null;
    try {
      leaseStore = new DurableMiningLeaseStore(leaseStorePath);
      // Lease mode uses the lease journal as the authoritative durable acceptance record.
      this.miningJobRegistry = new MiningJobRegistry({ submissionStore: null });
      transport = new ExternalMinerHttpsTransport({
        tlsOptions,
        ...limits,
        leaseStore,
        proposerEpoch,
        leaseNonceCount,
      });
      const server = transport.listen({ port, host });
      this.externalMinerTransport = transport;
      this.externalMiningProvider = transport.provider;
      this.miningLeaseStore = leaseStore;
      return server;
    } catch (error) {
      this.miningJobRegistry = previousRegistry;
      if (transport) void transport.close();
      if (leaseStore) {
        try { leaseStore.close(); } catch { /* preserve startup error */ }
      }
      throw error;
    }
  }

  async close() {
    if (this.closing || this.closed) return super.close();
    this.closing = true;
    this.stop();
    const shutdownErrors = [];
    const externalMinerTransport = this.externalMinerTransport;
    this.externalMinerTransport = null;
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
