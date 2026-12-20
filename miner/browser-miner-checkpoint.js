const DB_NAME = "smartnode-browser-miner";
const STORE_NAME = "checkpoints";
const DB_VERSION = 1;

function openDatabase() {
  if (!globalThis.indexedDB) {
    return Promise.reject(Object.assign(new Error("IndexedDB is unavailable."), { code: "MINER_CHECKPOINT_UNAVAILABLE" }));
  }
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME, { keyPath: "jobId" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(Object.assign(new Error("Could not open mining checkpoint storage."), { code: "MINER_CHECKPOINT_STORAGE_FAILED" }));
    request.onblocked = () => reject(Object.assign(new Error("Mining checkpoint storage is blocked."), { code: "MINER_CHECKPOINT_STORAGE_BLOCKED" }));
  });
}

async function transact(mode, operation) {
  const db = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, mode);
      const store = tx.objectStore(STORE_NAME);
      let result;
      try { result = operation(store); } catch (error) { reject(error); return; }
      tx.oncomplete = () => resolve(result?.result);
      tx.onerror = () => reject(Object.assign(new Error("Mining checkpoint transaction failed."), { code: "MINER_CHECKPOINT_STORAGE_FAILED" }));
      tx.onabort = () => reject(Object.assign(new Error("Mining checkpoint transaction was aborted."), { code: "MINER_CHECKPOINT_STORAGE_FAILED" }));
    });
  } finally {
    db.close();
  }
}

export async function loadMiningCheckpoint(jobId, now = Date.now()) {
  const db = await openDatabase();
  try {
    const value = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const request = tx.objectStore(STORE_NAME).get(jobId);
      request.onsuccess = () => resolve(request.result ?? null);
      request.onerror = () => reject(Object.assign(new Error("Could not read mining checkpoint."), { code: "MINER_CHECKPOINT_STORAGE_FAILED" }));
    });
    if (!value || value.expiresAt <= now || !Number.isSafeInteger(value.nextNonce) || value.nextNonce < 0) {
      if (value) await deleteMiningCheckpoint(jobId);
      return null;
    }
    return value;
  } finally {
    db.close();
  }
}

export async function saveMiningCheckpoint({ jobId, nextNonce, expiresAt, pendingProof = null, minerId = null, leaseId = null, nonceStart = null, nonceCount = null }) {
  if (typeof jobId !== "string" || !Number.isSafeInteger(nextNonce) || nextNonce < 0 ||
      !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) {
    throw Object.assign(new Error("Mining checkpoint fields are invalid."), { code: "MINER_CHECKPOINT_INVALID" });
  }
  if (pendingProof !== null && (!Number.isSafeInteger(pendingProof.nonce) || pendingProof.nonce < 0 || typeof pendingProof.hash !== "string" || !/^[0-9a-f]{64}$/.test(pendingProof.hash))) {
    throw Object.assign(new Error("Pending mining proof is invalid."), { code: "MINER_CHECKPOINT_INVALID" });
  }
  const hasLease = leaseId !== null || nonceStart !== null || nonceCount !== null || minerId !== null;
  if (hasLease && (typeof minerId !== "string" || !/^[0-9a-f]{32}$/.test(minerId) ||
      typeof leaseId !== "string" || !/^[0-9a-f]{32}$/.test(leaseId) ||
      !Number.isSafeInteger(nonceStart) || nonceStart < 0 ||
      !Number.isSafeInteger(nonceCount) || nonceCount < 1 ||
      nonceCount > Number.MAX_SAFE_INTEGER - nonceStart)) {
    throw Object.assign(new Error("Mining nonce lease checkpoint is invalid."), { code: "MINER_CHECKPOINT_INVALID" });
  }
  return transact("readwrite", (store) => store.put({
    jobId, nextNonce, expiresAt, ...(pendingProof ? { pendingProof } : {}),
    ...(hasLease ? { minerId, leaseId, nonceStart, nonceCount } : {}), updatedAt: Date.now(),
  }));
}

export async function deleteMiningCheckpoint(jobId) {
  if (typeof jobId !== "string") return;
  return transact("readwrite", (store) => store.delete(jobId));
}

export async function listPendingMiningCheckpoints(now = Date.now()) {
  const db = await openDatabase();
  try {
    const values = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const request = tx.objectStore(STORE_NAME).getAll();
      request.onsuccess = () => resolve(request.result ?? []);
      request.onerror = () => reject(Object.assign(new Error("Could not list pending mining checkpoints."), { code: "MINER_CHECKPOINT_STORAGE_FAILED" }));
    });
    return values.filter((value) =>
      value && typeof value.jobId === "string" &&
      Number.isSafeInteger(value.expiresAt) &&
      value.pendingProof && Number.isSafeInteger(value.pendingProof.nonce) &&
      typeof value.pendingProof.hash === "string" && /^[0-9a-f]{64}$/.test(value.pendingProof.hash));
  } finally {
    db.close();
  }
}

export async function getOrCreateMinerId() {
  try {
    const tabId = sessionStorage.getItem("smartnode-miner-id");
    if (typeof tabId === "string" && /^[0-9a-f]{32}$/.test(tabId)) return tabId;
  } catch {}
  const random = new Uint8Array(16);
  crypto.getRandomValues(random);
  const generated = Array.from(random, (byte) => byte.toString(16).padStart(2, "0")).join("");
  try {
    sessionStorage.setItem("smartnode-miner-id", generated);
    return generated;
  } catch {}
  const db = await openDatabase();
  try {
    const existing = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const request = tx.objectStore(STORE_NAME).get("__miner_identity__");
      request.onsuccess = () => resolve(request.result?.minerId ?? null);
      request.onerror = () => reject(Object.assign(new Error("Could not read miner identity."), { code: "MINER_CHECKPOINT_STORAGE_FAILED" }));
    });
    if (typeof existing === "string" && /^[0-9a-f]{32}$/.test(existing)) return existing;
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put({ jobId: "__miner_identity__", minerId: generated, updatedAt: Date.now() });
      tx.oncomplete = resolve;
      tx.onerror = () => reject(Object.assign(new Error("Could not persist miner identity."), { code: "MINER_CHECKPOINT_STORAGE_FAILED" }));
      tx.onabort = () => reject(Object.assign(new Error("Miner identity transaction aborted."), { code: "MINER_CHECKPOINT_STORAGE_FAILED" }));
    });
    return generated;
  } finally {
    db.close();
  }
}
