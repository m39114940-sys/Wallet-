import { Ledger, LedgerError, TESTNET_FAUCET_UNITS, formatAmount, parseAmount, isValidAddress } from "./ledger.js";
import { createKeystore, unlockKeystore, parseKeystoreFile, changeKeystorePassphrase, MAX_PASSPHRASE_LENGTH } from "./keystore.js";
import { assertEd25519Support, toHex } from "./signing.js";
import { buildTransferSummary } from "./txsummary.js";
import { deriveLedgerKey, SEALED_LEDGER_FORMAT } from "./ledger-seal.js";
import { fetchNodeStatus, fetchAccount, fetchHistory, submitTransfer, NodeApiError } from "./node-client.js";
import { demoFaucetEnabled } from "./faucet-policy.js";
import { redact } from "./redact.js";
import { WalletSession } from "./wallet-session.js";
import { ACTIVITY_EVENTS, DEFAULT_IDLE_LOCK_MS, lockedView } from "./session-policy.js";

const LEDGER_KEY = "snn.demo.ledger.v2";
const LEDGER_SEALED_FLAG = "snn.demo.ledger.sealed.v1"; // once set, a plaintext ledger is never accepted again
const KEYSTORE_KEY = "snn.demo.keystore.v2";
const MIN_PASSPHRASE_LENGTH = 10;
const TESTNET_CHAIN_ID = "snn-testnet";

const $ = (selector) => document.querySelector(selector);

const views = {
  onboarding: $("#view-onboarding"),
  unlock: $("#view-unlock"),
  dashboard: $("#view-dashboard"),
};

// The ledger is the testnet state kept in localStorage. Private keys live only in memory for the session.
let ledger = new Ledger(TESTNET_CHAIN_ID);
// Owns the unlocked session, its in-memory key material, lock-state events and idle timer.
// performance.now() is monotonic, so a system clock change does not extend a session.
const walletSession = new WalletSession({ now: () => performance.now() });
let pendingSend = null; // { to, amount } waiting for user confirmation

// Network mode: set when the page's origin serves the node wallet API (node/wallet-api.js).
// Balances, nonces and history then come from the node, and transfers are submitted to it.
// Without a node the wallet keeps its local demo ledger, exactly as before.
let network = null; // { chainId, height, feeUnits }
let networkError = null;
let nodeAccount = null; // { units, nonce, pendingNonce }
let nodeHistory = [];
let refreshTimer = null;
const NODE_REFRESH_MS = 10_000;
const nodeFetch = (...args) => window.fetch(...args);
// Started at load. Create, restore and unlock wait for it, so a session never mixes the two modes.
let detection = null;

// ---------- Storage helpers (storage can be disabled in private mode) ----------

function readStorage(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key, value) {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function removeStorage(key) {
  try {
    localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

// Loads and fully verifies the stored ledger. A tampered ledger throws and is never silently replaced.
// The stored ledger is sealed with the session's ledger key. A plaintext ledger is accepted only before
// the first seal (legacy data), and never after the sealed flag is set.
async function loadLedger(address) {
  const raw = readStorage(LEDGER_KEY);
  if (!raw) return new Ledger(TESTNET_CHAIN_ID);
  let stored;
  try {
    stored = JSON.parse(raw);
  } catch {
    throw new LedgerError("LEDGER_CORRUPT", "سجل المحفظة تالف.");
  }
  if (stored?.format === SEALED_LEDGER_FORMAT) {
    let json;
    try {
      json = await walletSession.openLedgerEnvelope(stored, { chainId: TESTNET_CHAIN_ID, address });
    } catch (err) {
      if (err?.code === "SESSION_LOCKED") throw err;
      throw new LedgerError("LEDGER_CORRUPT", "سجل المحفظة تالف أو تم تعديله، أو كلمة المرور غير صحيحة.");
    }
    return Ledger.fromSnapshot(JSON.parse(json), TESTNET_CHAIN_ID);
  }
  if (readStorage(LEDGER_SEALED_FLAG)) {
    throw new LedgerError("LEDGER_CORRUPT", "سجل المحفظة تالف أو تم تعديله.");
  }
  return Ledger.fromSnapshot(stored, TESTNET_CHAIN_ID);
}

// Seals the ledger with a fresh IV and stores it. Returns false if the browser refuses storage.
async function saveLedger(address) {
  const envelope = await walletSession.sealLedgerSnapshot(JSON.stringify(ledger), { chainId: TESTNET_CHAIN_ID, address });
  if (!writeStorage(LEDGER_KEY, JSON.stringify(envelope))) return false;
  writeStorage(LEDGER_SEALED_FLAG, "1");
  return true;
}

// ---------- UI helpers ----------

function showView(name) {
  for (const [key, el] of Object.entries(views)) {
    el.hidden = key !== name;
  }
}

let toastTimer;
function toast(message, kind = "ok") {
  const el = $("#toast");
  el.textContent = message;
  el.className = `toast ${kind}`;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 3200);
}

function setMessage(form, message = "", kind = "error") {
  const el = form.querySelector(".form-msg");
  el.textContent = message;
  el.className = message ? `form-msg ${kind}` : "form-msg";
}

function setBusy(form, busy) {
  for (const control of form.querySelectorAll("button, input")) {
    control.disabled = busy;
  }
}

function shortAddress(address) {
  return `${address.slice(0, 10)}…${address.slice(-6)}`;
}

function historyItem(tx, address) {
  const isFaucet = tx.type === "faucet";
  const incoming = isFaucet || tx.to === address;
  const kind = isFaucet ? "faucet" : incoming ? "in" : "out";

  const li = document.createElement("li");
  li.className = `tx ${kind}`;

  const icon = document.createElement("span");
  icon.className = "tx-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.textContent = isFaucet ? "★" : incoming ? "↓" : "↑";

  const body = document.createElement("div");
  const title = document.createElement("div");
  title.className = "tx-title";
  title.textContent = isFaucet ? "صنبور الاختبار" : incoming ? "استلام" : "إرسال";

  const meta = document.createElement("div");
  meta.className = "tx-meta";
  const counterparty = isFaucet ? "testnet" : shortAddress(incoming ? tx.from : tx.to);
  const where = tx.status === "pending" ? "قيد الانتظار" : `#${tx.height}`;
  meta.textContent = `${where} · ${counterparty}${tx.nonce !== null ? ` · nonce ${tx.nonce}` : ""}`;
  body.append(title, meta);

  const amount = document.createElement("div");
  amount.className = "tx-amount";
  amount.textContent = `${incoming ? "+" : "−"}${formatAmount(tx.amount)} SNN`;

  li.append(icon, body, amount);
  return li;
}

function renderNetworkBadge() {
  const badge = $("#network-badge");
  badge.textContent = network ? `متصل بالعقدة · ${network.chainId}` : "Testnet · تجريبي محلي";
  badge.title = network
    ? "الرصيد والسجل من عقدة الشبكة، والتحويلات تُرسل إليها."
    :     networkError
      ? `تعذّر الاتصال بالعقدة (${networkError})؛ المحفظة تعمل بسجل محلي داخل المتصفح (محلي وغير موثّق).`
      : "لا توجد عقدة على هذا العنوان؛ المحفظة تعمل بسجل محلي داخل المتصفح (محلي وغير موثّق).";
}

function renderDashboard() {
  const state = walletSession.state;
  if (state.locked) return;
  const { address } = state;
  const txs = network ? nodeHistory : ledger.transactionsFor(address);
  const balance = network ? (nodeAccount?.units ?? null) : ledger.balanceOf(address);
  const height = network ? network.height : ledger.height;

  $("#balance").textContent = balance === null ? "…" : formatAmount(balance);
  $("#address").textContent = address;
  $("#receive-address").textContent = address;
  $("#height").textContent = `ارتفاع السلسلة: ${height}`;
  $("#history").replaceChildren(...txs.map((tx) => historyItem(tx, address)));
  $("#history-empty").hidden = txs.length > 0;
}

function showDashboard() {
  showView("dashboard");
  renderDashboard();
  if (network) {
    refreshFromNode();
    clearInterval(refreshTimer);
    refreshTimer = setInterval(() => {
      if (!walletSession.locked && !document.hidden) refreshFromNode();
    }, NODE_REFRESH_MS);
  }
}

function stopRefresh() {
  clearInterval(refreshTimer);
  refreshTimer = null;
}

// Looks for the node wallet API on the page origin. A configured node URL may be
// supplied with ?node=... or localStorage snn.nodeUrl; the same origin is the
// sane default. Any failure keeps the local demo mode and is shown, never hidden.
async function detectNode() {
  try {
    const status = await fetchNodeStatus(nodeFetch, { timeoutMs: 4000 });
    network = { chainId: status.chainId, height: status.height, feeUnits: status.feeUnits };
    networkError = null;
  } catch (err) {
    network = null;
    networkError = err?.message || "node unreachable";
    console.warn("node detection failed:", networkError, "(configured URL:", baseUrl, ")");
  }
  renderNetworkBadge();
  if (networkError) toast("تعذّر الاتصال بالعقدة؛ المحفظة في وضع عدم اتصال.", "error");
}

// Reloads status, balance and history from the node. Errors are shown once, the last good view stays.
let lastRefreshFailed = false;
async function refreshFromNode() {
  if (!network || walletSession.locked) return;
  const address = walletSession.state.address;
  try {
    const [status, account, history] = await Promise.all([
      fetchNodeStatus(nodeFetch),
      fetchAccount(nodeFetch, address),
      fetchHistory(nodeFetch, address),
    ]);
    if (walletSession.locked || walletSession.state.address !== address) return;
    if (status.chainId !== network.chainId) {
      throw new NodeApiError("CHAIN_CHANGED", "تغيّر معرّف الشبكة على العقدة. أعد تحميل الصفحة.");
    }
    network = { ...network, height: status.height, feeUnits: status.feeUnits };
    nodeAccount = account;
    nodeHistory = history;
    lastRefreshFailed = false;
    renderDashboard();
  } catch (err) {
    if (!lastRefreshFailed) toast(err.message || "تعذّر تحديث البيانات من العقدة.", "error");
    lastRefreshFailed = true;
  }
}

// Removes the displayed backup text, so it does not stay on screen after the wallet is locked.
function hideBackup() {
  $("#backup").hidden = true;
  $("#backup-text").value = "";
}

// Explicit lock, idle timeout, hidden tab and reset all pass here through a lock-state event.
const LOCK_MESSAGES = {
  manual: "تم قفل المحفظة",
  idle: "تم قفل المحفظة تلقائياً لعدم النشاط.",
  hidden: "تم قفل المحفظة لأن التبويب أصبح مخفياً.",
};

function onSessionLocked(state) {
  stopRefresh();
  nodeAccount = null;
  nodeHistory = [];
  cancelPendingSend();
  hideBackup();
  $("#unlock-form").reset();
  setMessage($("#unlock-form"));
  showView("unlock");
  const message = LOCK_MESSAGES[state.reason];
  if (message) toast(message, "ok");
}

function onSessionUnlocked() {
  showDashboard();
}

walletSession.onLockStateChange((state) => {
  if (state.locked) onSessionLocked(state);
  else onSessionUnlocked(state);
});

function start() {
  // Reload and reopen start from an empty, locked session; only the encrypted keystore is stored.
  walletSession.lock("reset");
  stopRefresh();
  cancelPendingSend();
  hideBackup();
  nodeAccount = null;
  nodeHistory = [];
  const hasWallet = Boolean(readStorage(KEYSTORE_KEY));
  showView(lockedView(hasWallet));
}

function resetWallet() {
  if (!window.confirm("سيتم حذف المحفظة وكل سجلها من هذا المتصفح. هل أنت متأكد؟")) return;
  removeStorage(KEYSTORE_KEY);
  removeStorage(LEDGER_KEY);
  removeStorage(LEDGER_SEALED_FLAG);
  ledger = new Ledger(TESTNET_CHAIN_ID);
  start();
  toast("تم حذف المحفظة من هذا المتصفح", "ok");
}

// ---------- Send confirmation ----------

function cancelPendingSend() {
  pendingSend = null;
  $("#send-confirm").hidden = true;
  $("#send-submit").hidden = false;
}

// Validates against the verified ledger before asking for confirmation, so an impossible transfer is never confirmed.
async function reviewSend(form) {
  const state = walletSession.state;
  if (state.locked) return setMessage(form, "المحفظة مقفلة. افتح المحفظة للمتابعة.");
  const to = form.to.value.trim();
  const amountText = form.amount.value.trim();

  if (!isValidAddress(to)) return setMessage(form, "عنوان المستلم غير صالح.");
  if (to === state.address) return setMessage(form, "لا يمكن الإرسال إلى المحفظة نفسها.");

  let units;
  try {
    units = parseAmount(amountText);
  } catch (err) {
    return setMessage(form, err.message);
  }

  let balance;
  let fee = 0n;
  let networkName = `Testnet (${TESTNET_CHAIN_ID})`;
  if (network) {
    try {
      nodeAccount = await fetchAccount(nodeFetch, state.address);
      const status = await fetchNodeStatus(nodeFetch);
      if (status.chainId !== network.chainId) return setMessage(form, "تغيّر معرّف الشبكة على العقدة. أعد تحميل الصفحة.");
      network = { ...network, height: status.height, feeUnits: status.feeUnits };
    } catch (err) {
      return setMessage(form, err.message);
    }
    balance = nodeAccount.units;
    fee = network.feeUnits;
    networkName = `${network.chainId} (عقدة الشبكة)`;
  } else {
    try {
      ledger = await loadLedger(state.address);
    } catch (err) {
      return setMessage(form, err.message);
    }
    balance = ledger.balanceOf(state.address);
  }
  if (balance < units + fee) {
    return setMessage(form, fee > 0n ? "الرصيد غير كافٍ لتغطية المبلغ ورسوم الشبكة." : "الرصيد غير كافٍ لإتمام التحويل.");
  }
  if (walletSession.locked) return setMessage(form, "المحفظة مقفلة. افتح المحفظة للمتابعة.");

  pendingSend = { to, amount: amountText };
  setMessage(form);
  const summary = buildTransferSummary({ from: state.address, to, units, balance, networkName, fee });
  $("#send-confirm-text").textContent = `${summary.text}\n\nلا يمكن التراجع عن التحويل بعد تأكيده.`;
  $("#send-confirm").hidden = false;
  $("#send-submit").hidden = true;
}

// Signs in the browser with the session key, then the ledger verifies the signature, nonce and balance.
async function executeSend(form) {
  if (walletSession.locked || !pendingSend) return;
  const state = walletSession.state;
  const address = state.address;
  const { to, amount } = pendingSend;
  const confirmButton = $("#send-yes");
  confirmButton.disabled = true;

  if (network) {
    try {
      const units = parseAmount(amount);
      // pendingNonce counts this wallet's transfers already waiting in the node's mempool.
      const account = await fetchAccount(nodeFetch, address);
      const nonce = account.pendingNonce;
      const signature = await walletSession.signTransfer({
        chainId: network.chainId,
        from: address,
        to,
        units: units.toString(),
        nonce,
      });
      const result = await submitTransfer(nodeFetch, {
        chainId: network.chainId,
        from: address,
        to,
        amount: formatAmount(units),
        nonce,
        publicKey: state.publicKey,
        signature,
      });
      cancelPendingSend();
      form.reset();
      setMessage(form);
      toast(`أُرسل التحويل إلى العقدة (${formatAmount(units)} SNN) وهو بانتظار التأكيد · ${result.txId.slice(0, 10)}…`, "ok");
      await refreshFromNode();
    } catch (err) {
      cancelPendingSend();
      const expected = err instanceof NodeApiError || err instanceof LedgerError || err?.code === "SESSION_LOCKED";
      setMessage(form, expected ? err.message : "حدث خطأ غير متوقع أثناء الإرسال.");
      if (!expected) console.error(redact(err));
    } finally {
      confirmButton.disabled = false;
    }
    return;
  }

  try {
    ledger = await loadLedger(address);
    const units = parseAmount(amount);
    const nonce = ledger.nextNonce(address);
    const signature = await walletSession.signTransfer({
      chainId: TESTNET_CHAIN_ID,
      from: address,
      to,
      units: units.toString(),
      nonce,
    });
    const tx = await ledger.transfer({
      chainId: TESTNET_CHAIN_ID,
      from: address,
      to,
      amount: units,
      nonce,
      publicKey: state.publicKey,
      signature,
    });
    const saved = await saveLedger(address);
    cancelPendingSend();
    form.reset();
    setMessage(form);
    renderDashboard();
    toast(
      saved
        ? `تم إرسال ${formatAmount(tx.amount)} SNN (المعاملة #${tx.height})`
        : "تم التحويل في هذه الجلسة، لكن تعذّر حفظه في المتصفح",
      saved ? "ok" : "error",
    );
  } catch (err) {
    cancelPendingSend();
    if (err instanceof LedgerError || err?.code === "SESSION_LOCKED") {
      setMessage(form, err.message);
    } else {
      console.error(redact(err));
      setMessage(form, "حدث خطأ غير متوقع أثناء الإرسال.");
    }
  } finally {
    confirmButton.disabled = false;
  }
}

// ---------- Handlers ----------

$("#create-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  await detection;
  const passphrase = form.passphrase.value;
  const repeat = form.confirm.value;

  if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
    setMessage(form, `كلمة المرور يجب ألا تقل عن ${MIN_PASSPHRASE_LENGTH} أحرف.`);
    return;
  }
  if (passphrase.length > MAX_PASSPHRASE_LENGTH) {
    setMessage(form, "كلمة المرور طويلة جداً.");
    return;
  }
  if (passphrase !== repeat) {
    setMessage(form, "كلمتا المرور غير متطابقتين.");
    return;
  }

  setBusy(form, true);
  try {
    await assertEd25519Support();
    const { keystore, signingKey } = await createKeystore(passphrase);
    const ledgerKey = await deriveLedgerKey(passphrase, keystore.kdf.salt, keystore.kdf.iterations);

    if (!writeStorage(KEYSTORE_KEY, JSON.stringify(keystore))) {
      throw new Error("storage");
    }
    // The unsigned faucet is disabled by default. It can be enabled only for local development
    // with ?demoFaucet=1, and never when a node is connected.
    const demoFaucet = demoFaucetEnabled({ nodeConnected: Boolean(network), search: window.location.search });
    if (!network) {
      // An existing ledger that cannot be opened is reported, never overwritten.
      ledger = await loadLedger(keystore.address);
      if (demoFaucet) ledger.credit(keystore.address, TESTNET_FAUCET_UNITS);
      await saveLedger(keystore.address);
    }

    walletSession.unlock({ address: keystore.address, signingKey, publicKey: keystore.publicKey, ledgerKey });
    form.reset();
    setMessage(form);
    toast(
      network
        ? "تم إنشاء المحفظة. شارك عنوانك لاستلام SNN على الشبكة."
        : demoFaucet
          ? "تم إنشاء المحفظة وإيداع 100 SNN تجريبية"
          : "تم إنشاء المحفظة. لا تمنح المحفظة المحلية أي وحدات تلقائياً.",
      "ok",
    );
  } catch (err) {
    console.error(redact(err));
    setMessage(
      form,
      err.message && err.message.includes("Ed25519")
        ? err.message
        : "تعذّر إنشاء المحفظة في هذا المتصفح. تأكد من السماح بالتخزين المحلي وحاول مرة أخرى.",
    );
  } finally {
    setBusy(form, false);
  }
});

$("#restore-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  await detection;
  const file = form.file.files[0];
  const passphrase = form.passphrase.value;
  if (!file) {
    setMessage(form, "اختر ملف المحفظة أولاً.");
    return;
  }

  setBusy(form, true);
  try {
    await assertEd25519Support();
    const keystore = parseKeystoreFile(await file.text());
    const unlocked = await unlockKeystore(keystore, passphrase);
    const ledgerKey = await deriveLedgerKey(passphrase, keystore.kdf.salt, keystore.kdf.iterations);
    if (!network) ledger = await loadLedger(unlocked.address);
    if (!writeStorage(KEYSTORE_KEY, JSON.stringify(keystore))) {
      throw new Error("storage");
    }
    walletSession.unlock({
      address: unlocked.address,
      signingKey: unlocked.signingKey,
      publicKey: toHex(unlocked.publicKey),
      ledgerKey,
    });
    form.reset();
    setMessage(form);
    toast("تمت استعادة المحفظة", "ok");
  } catch (err) {
    walletSession.lock("failed");
    setMessage(form, err.message || "تعذّر استعادة المحفظة.");
  } finally {
    setBusy(form, false);
  }
});

$("#unlock-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  await detection;
  const passphrase = form.passphrase.value;

  setBusy(form, true);
  try {
    await assertEd25519Support();
    const keystore = parseKeystoreFile(readStorage(KEYSTORE_KEY) ?? "");
    const unlocked = await unlockKeystore(keystore, passphrase);
    const ledgerKey = await deriveLedgerKey(passphrase, keystore.kdf.salt, keystore.kdf.iterations);
    if (!network) ledger = await loadLedger(unlocked.address);
    walletSession.unlock({
      address: unlocked.address,
      signingKey: unlocked.signingKey,
      publicKey: toHex(unlocked.publicKey),
      ledgerKey,
    });
    form.reset();
    setMessage(form);
  } catch (err) {
    walletSession.lock("failed");
    setMessage(form, err.message || "تعذّر فتح المحفظة.");
  } finally {
    setBusy(form, false);
  }
});

$("#rekey-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  if (walletSession.locked) return setMessage(form, "المحفظة مقفلة. افتح المحفظة للمتابعة.");
  await detection;
  const oldPassphrase = form.old.value;
  const newPassphrase = form.new.value;
  const confirm = form.confirm.value;
  if (newPassphrase !== confirm) {
    setMessage(form, "كلمتا المرور الجديدتان غير متطابقتين.");
    return;
  }
  if (oldPassphrase === newPassphrase) {
    setMessage(form, "كلمة المرور الجديدة يجب أن تختلف عن القديمة.");
    return;
  }
  if (newPassphrase.length < MIN_PASSPHRASE_LENGTH || newPassphrase.length > MAX_PASSPHRASE_LENGTH) {
    setMessage(form, `كلمة المرور يجب أن تكون بين ${MIN_PASSPHRASE_LENGTH} و ${MAX_PASSPHRASE_LENGTH} حرفاً.`);
    return;
  }

  setBusy(form, true);
  try {
    await assertEd25519Support();
    const keystore = parseKeystoreFile(readStorage(KEYSTORE_KEY) ?? "");
    const newKeystore = await changeKeystorePassphrase(keystore, oldPassphrase, newPassphrase);
    const newLedgerKey = await deriveLedgerKey(newPassphrase, newKeystore.kdf.salt, newKeystore.kdf.iterations);
    if (!writeStorage(KEYSTORE_KEY, JSON.stringify(newKeystore))) throw new Error("storage");
    if (walletSession.state) walletSession.state.ledgerKey = newLedgerKey;
    form.reset();
    setMessage(form, "تم تبديل كلمة المرور بنجاح.");
    toast("تم تبديل كلمة المرور", "ok");
  } catch (err) {
    console.error(redact(err));
    setMessage(form, err.message || "تعذّر تبديل كلمة المرور.");
  } finally {
    setBusy(form, false);
  }
});

const sendForm = $("#send-form");

sendForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (walletSession.locked) return;
  await reviewSend(sendForm);
});

// Editing the fields after a review invalidates that review.
sendForm.addEventListener("input", () => {
  if (pendingSend) cancelPendingSend();
});

$("#send-yes").addEventListener("click", () => executeSend(sendForm));
$("#send-no").addEventListener("click", () => {
  cancelPendingSend();
  setMessage(sendForm);
});

$("#copy-address").addEventListener("click", async () => {
  if (walletSession.locked) return;
  try {
    await navigator.clipboard.writeText(walletSession.state.address);
    toast("تم نسخ العنوان", "ok");
  } catch {
    toast("تعذّر النسخ. انسخ العنوان يدوياً.", "error");
  }
});

$("#lock").addEventListener("click", () => walletSession.lock("manual"));

// Any of these user actions counts as activity while the wallet is unlocked.
for (const eventName of ACTIVITY_EVENTS) {
  window.addEventListener(eventName, () => walletSession.touch(), { passive: true });
}
// A hidden tab locks at once; a visible tab re-checks the idle time after throttled timers.
document.addEventListener("visibilitychange", () => walletSession.handleVisibilityChange(document.hidden));

// Shows the already-encrypted keystore as text. The private key is never exported.
// Text is used instead of a file download, because published pages cannot trigger downloads.
$("#export").addEventListener("click", () => {
  try {
    walletSession.requireUnlocked("export");
  } catch {
    toast("لا يوجد ملف محفظة لعرضه.", "error");
    return;
  }
  const raw = readStorage(KEYSTORE_KEY);
  if (!raw) {
    toast("لا يوجد ملف محفظة لعرضه.", "error");
    return;
  }
  const text = $("#backup-text");
  try {
    text.value = JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    toast("ملف المحفظة تالف.", "error");
    return;
  }
  $("#backup").hidden = false;
  text.focus();
  text.select();
});

$("#copy-backup").addEventListener("click", async () => {
  const text = $("#backup-text");
  try {
    await navigator.clipboard.writeText(text.value);
    toast("تم نسخ النسخة الاحتياطية", "ok");
  } catch {
    text.focus();
    text.select();
    toast("انسخ النص يدوياً من الخانة", "error");
  }
});

$("#reset").addEventListener("click", resetWallet);
$("#reset-locked").addEventListener("click", resetWallet);

// Keeps other open tabs in sync. Each change is re-verified before it is shown.
window.addEventListener("storage", async (event) => {
  if (event.key === LEDGER_KEY && !walletSession.locked && !network) {
    try {
      ledger = await loadLedger(walletSession.state.address);
      renderDashboard();
    } catch (err) {
      toast(err.message, "error");
    }
  } else if (event.key === KEYSTORE_KEY && !event.newValue) {
    const wasUnlocked = !walletSession.locked;
    start();
    if (wasUnlocked) toast("تم حذف المحفظة من تبويب آخر", "error");
  }
});

$("#idle-lock-note").textContent = `تُقفل المحفظة تلقائياً بعد ${Math.round(DEFAULT_IDLE_LOCK_MS / 60_000)} دقائق من عدم النشاط، أو عند إخفاء التبويب.`;
renderNetworkBadge();
detection = detectNode();
start();
