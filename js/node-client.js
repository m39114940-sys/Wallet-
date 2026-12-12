// Browser client for the node's public wallet API (node/wallet-api.js).
// The API is served on the wallet's own origin through a reverse proxy, so every request is
// same-origin and the page's Content-Security-Policy stays at connect-src 'self'.
// Every response is validated before the UI trusts it; a malformed answer is treated as no node.
import { ADDRESS_PATTERN, parseAmount } from "./ledger.js";

export const WALLET_API_BASE = "/wallet-api/v1";
const HASH_HEX = /^[0-9a-f]{64}$/;
const UNITS = /^(0|[1-9][0-9]*)$/;
const CHAIN_ID = /^[A-Za-z0-9._:-]{1,64}$/;
const DEFAULT_TIMEOUT_MS = 8000;

export class NodeApiError extends Error {
  constructor(code, message, status = 0) {
    super(message);
    this.name = "NodeApiError";
    this.code = code;
    this.status = status;
  }
}

const isNonNegativeInt = (n) => Number.isSafeInteger(n) && n >= 0;

async function request(fetchFn, path, { method = "GET", body, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  let res;
  try {
    res = await fetchFn(`${WALLET_API_BASE}${path}`, {
      method,
      headers: body === undefined ? { accept: "application/json" } : { accept: "application/json", "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      signal: controller?.signal,
    });
  } catch {
    throw new NodeApiError("NODE_UNREACHABLE", "تعذّر الاتصال بالعقدة.");
  } finally {
    if (timer) clearTimeout(timer);
  }
  let data;
  try {
    data = await res.json();
  } catch {
    throw new NodeApiError("NODE_BAD_RESPONSE", "ردّ العقدة غير صالح.", res.status);
  }
  if (!res.ok) {
    const code = typeof data?.code === "string" ? data.code : "NODE_ERROR";
    const message = typeof data?.error === "string" && data.error.length <= 300 ? data.error : "رفضت العقدة الطلب.";
    throw new NodeApiError(code, message, res.status);
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new NodeApiError("NODE_BAD_RESPONSE", "ردّ العقدة غير صالح.", res.status);
  }
  return data;
}

function bad() {
  throw new NodeApiError("NODE_BAD_RESPONSE", "ردّ العقدة غير صالح.");
}

export async function fetchNodeStatus(fetchFn, options) {
  const s = await request(fetchFn, "/status", options);
  if (typeof s.chainId !== "string" || !CHAIN_ID.test(s.chainId) || !isNonNegativeInt(s.height) ||
      typeof s.tipHash !== "string" || !HASH_HEX.test(s.tipHash) ||
      typeof s.feeUnits !== "string" || !UNITS.test(s.feeUnits) || s.feeUnits.length > 18) bad();
  return { chainId: s.chainId, height: s.height, tipHash: s.tipHash, feeUnits: BigInt(s.feeUnits) };
}

export async function fetchAccount(fetchFn, address, options) {
  if (!ADDRESS_PATTERN.test(address)) throw new NodeApiError("BAD_ADDRESS", "عنوان المحفظة غير صالح.");
  const a = await request(fetchFn, `/account?address=${encodeURIComponent(address)}`, options);
  if (a.address !== address || typeof a.units !== "string" || !UNITS.test(a.units) || a.units.length > 18 ||
      !isNonNegativeInt(a.nonce) || !isNonNegativeInt(a.pendingNonce) || a.pendingNonce < a.nonce) bad();
  return { address, units: BigInt(a.units), nonce: a.nonce, pendingNonce: a.pendingNonce };
}

export async function fetchHistory(fetchFn, address, options) {
  if (!ADDRESS_PATTERN.test(address)) throw new NodeApiError("BAD_ADDRESS", "عنوان المحفظة غير صالح.");
  const h = await request(fetchFn, `/history?address=${encodeURIComponent(address)}`, options);
  if (h.address !== address || !Array.isArray(h.transactions) || h.transactions.length > 50) bad();
  return h.transactions.map((t) => {
    if (t === null || typeof t !== "object" || typeof t.txId !== "string" || !HASH_HEX.test(t.txId) ||
        !ADDRESS_PATTERN.test(t.from) || !ADDRESS_PATTERN.test(t.to) || (t.from !== address && t.to !== address) ||
        !isNonNegativeInt(t.nonce) || !["pending", "confirmed"].includes(t.status) ||
        (t.status === "confirmed" ? !isNonNegativeInt(t.height) : t.height !== null)) bad();
    let units;
    try { units = parseAmount(t.amount); } catch { bad(); }
    return { txId: t.txId, from: t.from, to: t.to, amount: units, nonce: t.nonce, height: t.height, status: t.status };
  });
}

export async function submitTransfer(fetchFn, tx, options) {
  const r = await request(fetchFn, "/tx", { ...options, method: "POST", body: tx });
  if (typeof r.txId !== "string" || !HASH_HEX.test(r.txId) || !["accepted", "known"].includes(r.status)) bad();
  return { txId: r.txId, status: r.status };
}
