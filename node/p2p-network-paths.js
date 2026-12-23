// Inventory of every P2P network entry point and its admission coverage.
// This is a data-only module: it documents which routes pass through admission,
// which enforce size/timeout/rate limits, and what is still missing. It is used
// by docs generation and by tests that assert the inventory stays complete.

export const P2P_NETWORK_PATHS = Object.freeze([
  { path: "/status", method: "GET", family: "health", admission: false, sizeLimit: false, timeout: false, rateLimit: true, replay: false, notes: "cheap read-only health; separately rate-limited" },
  { path: "/identity", method: "GET", family: "handshake", admission: false, sizeLimit: false, timeout: false, rateLimit: true, replay: false, notes: "advertises protocol/admission version (no-downgrade anchor)" },
  { path: "/challenge", method: "GET", family: "handshake", admission: false, sizeLimit: false, timeout: true, rateLimit: true, replay: false, notes: "issues single-use handshake nonce" },
  { path: "/admission/challenge", method: "POST", family: "handshake", admission: true, sizeLimit: true, timeout: true, rateLimit: true, replay: true, notes: "issues scoped Hashcash challenge bound to chain/purpose/payload" },
  { path: "/hello", method: "POST", family: "handshake", admission: true, sizeLimit: true, timeout: true, rateLimit: true, replay: true, notes: "mandatory admission; signed identity proof after admission" },
  { path: "/validators", method: "GET", family: "discovery", admission: false, sizeLimit: false, timeout: false, rateLimit: true, replay: false, notes: "read-only validator list" },
  { path: "/peers", method: "GET", family: "discovery", admission: false, sizeLimit: false, timeout: false, rateLimit: true, replay: false, notes: "bounded peer list" },
  { path: "/blocks", method: "GET", family: "sync", admission: true, sizeLimit: true, timeout: true, rateLimit: true, replay: true, notes: "paginated; MAX_PAGE/MAX_PAGE_BYTES; admission+replay enforced" },
  { path: "/balance", method: "GET", family: "rpc", admission: false, sizeLimit: false, timeout: false, rateLimit: true, replay: false, notes: "read-only balance" },
  { path: "/rpc", method: "POST", family: "rpc", admission: true, sizeLimit: true, timeout: true, rateLimit: true, replay: true, notes: "JSON-RPC; serialized with chain mutations; admission+replay enforced" },
  { path: "/tx", method: "POST", family: "transaction", admission: true, sizeLimit: true, timeout: true, rateLimit: true, replay: true, notes: "native SNN tx; mempool bounds; admission+replay enforced" },
  { path: "/evm-tx", method: "POST", family: "transaction", admission: true, sizeLimit: true, timeout: true, rateLimit: true, replay: true, notes: "EVM tx; mempool bounds; admission+replay enforced" },
  { path: "/block", method: "POST", family: "gossip", admission: true, sizeLimit: true, timeout: true, rateLimit: true, replay: true, notes: "block reception; reject stale/duplicate; admission enforced" },
  { path: "/consensus", method: "POST", family: "consensus", admission: true, sizeLimit: true, timeout: true, rateLimit: true, replay: true, notes: "vote messages; reject stale round; admission enforced" },
  { path: "/evidence", method: "POST", family: "consensus", admission: true, sizeLimit: true, timeout: true, rateLimit: true, replay: true, notes: "evidence submission; admission enforced" },
  { path: "/sync", method: "POST", family: "sync", admission: true, sizeLimit: true, timeout: true, rateLimit: true, replay: true, notes: "chain sync; per-peer cooldown; admission+replay enforced" },
]);

export function getNetworkPathInventory() {
  return P2P_NETWORK_PATHS.map((entry) => ({ ...entry }));
}

export function networkPathByName(path, method = "GET") {
  return P2P_NETWORK_PATHS.find((e) => e.path === path && e.method === method) || null;
}

export function unprotectedNetworkPaths() {
  return P2P_NETWORK_PATHS.filter((e) => !e.admission);
}

export const NETWORK_PATH_COUNT = P2P_NETWORK_PATHS.length;
export const PROTECTED_PATH_COUNT = P2P_NETWORK_PATHS.filter((e) => e.admission).length;
export const UNPROTECTED_PATH_COUNT = P2P_NETWORK_PATHS.filter((e) => !e.admission).length;
