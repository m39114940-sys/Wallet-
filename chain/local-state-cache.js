// Local state-cache audit format. This is NOT a fast-sync or compact snapshot importer.
// Every verification replays the supplied full block history from the configured Genesis.
// The cache is accepted only as a deterministic comparison artifact; it never replaces chain replay.
import { canonicalJson, sha256Hex } from "./crypto.js";
import { genesisBlock, replayChain } from "./core.js";

export const LOCAL_STATE_CACHE_FORMAT = "snn-local-state-cache";
export const LOCAL_STATE_CACHE_VERSION = 1;

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function exactKeys(value, expected) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).sort().join("|") === [...expected].sort().join("|");
}

function stateView(state) {
  return {
    ledger: state.ledger.toJSON(),
    validators: {
      stakes: [...state.stakes]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([publicKey, stake]) => [publicKey, stake.toString()]),
      jailed: [...state.jailed].sort(),
    },
    evm: state.evm?.toJSON() ?? null,
    evmRoot: state.evm?.root() ?? null,
  };
}

function chainAnchor(blocks, config) {
  if (!Array.isArray(blocks) || blocks.length === 0) fail("BAD_CACHE_CHAIN", "A non-empty verified block history is required.");
  const genesis = genesisBlock(config);
  if (blocks[0]?.hash !== genesis.hash || blocks[0]?.height !== 0) {
    fail("BAD_CACHE_GENESIS", "The supplied history does not start at the configured Genesis.");
  }
  const tip = blocks[blocks.length - 1];
  if (tip?.height !== blocks.length - 1 || typeof tip.hash !== "string") {
    fail("BAD_CACHE_TIP", "The supplied history has an invalid checkpoint tip.");
  }
  return {
    genesisHash: genesis.hash,
    checkpoint: { height: tip.height, hash: tip.hash },
  };
}

// Create a deterministic audit cache from a complete chain replay.
// The full ledger transaction history is deliberately retained; this format is not compact.
export async function createLocalStateCache({ blocks, config }) {
  const anchor = chainAnchor(blocks, config);
  const state = await replayChain(blocks, config);
  const view = stateView(state);
  return {
    format: LOCAL_STATE_CACHE_FORMAT,
    version: LOCAL_STATE_CACHE_VERSION,
    chainId: config.chainId,
    genesisHash: anchor.genesisHash,
    checkpoint: anchor.checkpoint,
    state: view,
    stateDigest: sha256Hex(canonicalJson(view)),
  };
}

// Verify a cache against the exact local chain identity and a fresh replay from Genesis.
// Returns the replayed state, never a state hydrated from the cache.
export async function verifyLocalStateCache({ cache, blocks, config }) {
  if (!exactKeys(cache, ["format", "version", "chainId", "genesisHash", "checkpoint", "state", "stateDigest"])) {
    fail("BAD_CACHE_SCHEMA", "The local state cache has missing or unknown top-level fields.");
  }
  if (cache.format !== LOCAL_STATE_CACHE_FORMAT || cache.version !== LOCAL_STATE_CACHE_VERSION) {
    fail("UNSUPPORTED_CACHE_VERSION", "The local state cache format or version is unsupported.");
  }
  if (cache.chainId !== config.chainId) fail("CACHE_CHAIN_MISMATCH", "The local state cache belongs to another chain.");
  if (typeof cache.genesisHash !== "string" || !/^[0-9a-f]{64}$/.test(cache.genesisHash)) {
    fail("BAD_CACHE_GENESIS", "The local state cache Genesis hash is malformed.");
  }
  if (!exactKeys(cache.checkpoint, ["height", "hash"]) ||
      !Number.isSafeInteger(cache.checkpoint.height) || cache.checkpoint.height < 0 ||
      typeof cache.checkpoint.hash !== "string" || !/^[0-9a-f]{64}$/.test(cache.checkpoint.hash)) {
    fail("BAD_CACHE_CHECKPOINT", "The local state cache checkpoint is malformed.");
  }
  if (typeof cache.stateDigest !== "string" || !/^[0-9a-f]{64}$/.test(cache.stateDigest)) {
    fail("BAD_CACHE_DIGEST", "The local state cache digest is malformed.");
  }

  const anchor = chainAnchor(blocks, config);
  if (cache.genesisHash !== anchor.genesisHash ||
      cache.checkpoint.height !== anchor.checkpoint.height ||
      cache.checkpoint.hash !== anchor.checkpoint.hash) {
    fail("CACHE_CHECKPOINT_MISMATCH", "The local state cache is not anchored to this exact chain tip.");
  }

  const replayed = await replayChain(blocks, config);
  const expected = stateView(replayed);
  const digest = sha256Hex(canonicalJson(cache.state));
  if (digest !== cache.stateDigest || canonicalJson(cache.state) !== canonicalJson(expected)) {
    fail("CACHE_STATE_MISMATCH", "The cached state does not match a fresh full replay from Genesis.");
  }
  return { state: replayed, height: anchor.checkpoint.height, hash: anchor.checkpoint.hash };
}
