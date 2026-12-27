export class FeeMarketError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "FeeMarketError";
    this.code = code;
  }
}

const fail = (code, message) => { throw new FeeMarketError(code, message); };

export class FeeMarket {
  constructor({ minFeeRate = 1, maxFeeRate = 1000, blockSize = 100, targetWaitBlocks = 1 } = {}) {
    if (!Number.isFinite(minFeeRate) || minFeeRate < 0) fail("FEE_MARKET_CONFIG_INVALID", "Invalid min fee rate.");
    if (!Number.isFinite(maxFeeRate) || maxFeeRate < minFeeRate) fail("FEE_MARKET_CONFIG_INVALID", "Invalid max fee rate.");
    if (!Number.isSafeInteger(blockSize) || blockSize < 1) fail("FEE_MARKET_CONFIG_INVALID", "Invalid block size.");
    this.minFeeRate = minFeeRate;
    this.maxFeeRate = maxFeeRate;
    this.blockSize = blockSize;
    this.targetWaitBlocks = targetWaitBlocks;
  }

  #rateOf(tx) {
    if (typeof tx?.feeRate === "number" && Number.isFinite(tx.feeRate)) return tx.feeRate;
    if (typeof tx?.fee === "number" && typeof tx?.size === "number" && tx.size > 0) return tx.fee / tx.size;
    if (typeof tx?.fee === "number") return tx.fee;
    return this.minFeeRate;
  }

  estimateFee(mempool = []) {
    if (!Array.isArray(mempool)) fail("FEE_MARKET_MEMPOOL_INVALID", "Mempool must be an array.");
    const rates = mempool.map((tx) => this.#rateOf(tx)).sort((a, b) => a - b);
    let median = this.minFeeRate;
    if (rates.length > 0) {
      const mid = Math.floor(rates.length / 2);
      median = rates.length % 2 === 0 ? (rates[mid - 1] + rates[mid]) / 2 : rates[mid];
    }
    const feeRate = Math.min(this.maxFeeRate, Math.max(this.minFeeRate, median));
    const waitBlocks = Math.max(1, Math.ceil(mempool.length / this.blockSize));
    return { feeRate, waitBlocks, minFeeRate: this.minFeeRate, maxFeeRate: this.maxFeeRate, mempoolSize: mempool.length };
  }
}

export function estimateFee(mempool, options = {}) {
  return new FeeMarket(options).estimateFee(mempool);
}

export function createFeeMarket(options = {}) {
  return new FeeMarket(options);
}

// Aliases
export { FeeMarket as SnnFeeMarket };
export { FeeMarket as DynamicFeeMarket };