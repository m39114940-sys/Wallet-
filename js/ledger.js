// SNN demo ledger: pure logic with no DOM and no network access.
// Amounts are BigInt micro-SNN (1 SNN = 1,000,000 units), so no floating-point rounding is involved.
//
// Every transfer must carry an Ed25519 signature from the sender's key over the exact amount, recipient and nonce.
// A stored ledger is accepted only if replaying its transactions from scratch reproduces the stored state exactly.
// This is a local simulation of SNN Core behaviour, not the real SNN Protocol.

import { verifyTransferSignature } from "./signing.js";

export const UNITS_PER_SNN = 1_000_000n;
// Default faucet grant. A ledger may be created with another grant (see the faucetUnits option), so the
// legacy Testnet ledger, its snapshots and its genesis hashes keep this value unless a genesis says otherwise.
export const TESTNET_FAUCET_UNITS = 100n * UNITS_PER_SNN;
export const ADDRESS_PATTERN = /^snn1[0-9a-f]{40}$/;

const DIGITS_PATTERN = /^(0|[1-9][0-9]{0,17})$/; // up to 18 digits, so a stored amount can never be absurdly large
const MAX_FAUCET_UNITS = 999_999_999_999_999_999n; // the largest value DIGITS_PATTERN accepts
const PUBLIC_KEY_HEX = /^[0-9a-f]{64}$/;
const SIGNATURE_HEX = /^[0-9a-f]{128}$/;
const RECORD_FIELDS = ["height", "type", "from", "to", "amount", "nonce", "publicKey", "signature", "chainId"];

export class LedgerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "LedgerError";
    this.code = code;
  }
}

export function isValidAddress(address) {
  return typeof address === "string" && ADDRESS_PATTERN.test(address);
}

// Accepts "12", "12.5", "0.000001". Rejects negatives, exponents, and more than 6 decimals.
export function parseAmount(input) {
  const text = String(input ?? "").trim();
  // Bound parsing work and align the accepted whole-number width with the ledger's
  // 18-digit stored micro-unit limit. Network input must not trigger huge BigInt parsing.
  if (text.length > 19) {
    throw new LedgerError("INVALID_AMOUNT", "المبلغ يتجاوز الحد الأقصى المسموح به.");
  }
  const match = /^(\d{1,12})(?:\.(\d{1,6}))?$/.exec(text);
  if (!match) {
    throw new LedgerError("INVALID_AMOUNT", "المبلغ يجب أن يكون رقماً موجباً بحد أقصى 12 رقماً صحيحاً و6 منازل عشرية.");
  }
  const whole = BigInt(match[1]);
  const fraction = BigInt((match[2] ?? "").padEnd(6, "0"));
  const units = whole * UNITS_PER_SNN + fraction;
  if (units <= 0n) {
    throw new LedgerError("INVALID_AMOUNT", "المبلغ يجب أن يكون أكبر من صفر.");
  }
  return units;
}

export function formatAmount(units) {
  const whole = units / UNITS_PER_SNN;
  const fraction = (units % UNITS_PER_SNN).toString().padStart(6, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

const isPlainObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

const corrupt = (detail) => new LedgerError("LEDGER_CORRUPT", `سجل المحفظة تالف أو تم العبث به: ${detail}`);

// Checks one stored record's shape. Every field is type- and length-checked, and unknown fields are rejected.
function assertRecordShape(record, expectedHeight) {
  if (!isPlainObject(record)) throw corrupt("سجل غير صالح.");
  const keys = Object.keys(record).sort();
  // Protocol moves may carry a treasury withdrawal id; no other record type does.
  const allowed = record.type === "protocol" && Object.hasOwn(record, "withdrawalId") ? [...RECORD_FIELDS, "withdrawalId"] : RECORD_FIELDS;
  if (keys.join() !== [...allowed].sort().join()) throw corrupt("حقول السجل غير مطابقة.");
  if (record.height !== expectedHeight) throw corrupt("ترقيم المعاملات غير متسلسل.");
  if (typeof record.chainId !== "string" || record.chainId.length === 0) throw corrupt("معرّف شبكة السجل مفقود أو غير صالح.");
  if (!DIGITS_PATTERN.test(String(record.amount)) || String(record.amount) === "0") {
    throw corrupt("مبلغ المعاملة غير صالح.");
  }
  if (record.type === "genesis") {
    // Initial supply of a new chain. Allowed only before the first transfer or protocol move.
    if (record.from !== null || record.nonce !== null || record.publicKey !== null || record.signature !== null) {
      throw corrupt("سجل التأسيس يحتوي على حقول غير مسموحة.");
    }
    if (!isValidAddress(record.to)) throw corrupt("عنوان التأسيس غير صالح.");
  } else if (record.type === "issue") {
    // Post-emission issuance: new units minted by protocol rules. The cap is enforced by the chain, not here.
    if (record.from !== null || record.nonce !== null || record.publicKey !== null || record.signature !== null) {
      throw corrupt("سجل الإصدار يحتوي على حقول غير مسموحة.");
    }
    if (!isValidAddress(record.to)) throw corrupt("عنوان الإصدار غير صالح.");
  } else if (record.type === "protocol") {
    // Protocol move: fee, reward, issuance or burn. Never signed. `to` null means burned.
    if (!isValidAddress(record.from) || (record.to !== null && !isValidAddress(record.to))) {
      throw corrupt("عنوان حركة البروتوكول غير صالح.");
    }
    if (record.nonce !== null || record.publicKey !== null || record.signature !== null) {
      throw corrupt("حركة البروتوكول تحتوي على حقول غير مسموحة.");
    }
    if (record.withdrawalId !== undefined && (!Number.isSafeInteger(record.withdrawalId) || record.withdrawalId <= 0)) {
      throw corrupt("رقم السحب في حركة البروتوكول غير صالح.");
    }
  } else if (record.type === "faucet") {
    if (record.from !== null || record.nonce !== null || record.publicKey !== null || record.signature !== null) {
      throw corrupt("معاملة الصنبور تحتوي على حقول غير مسموحة.");
    }
    if (!isValidAddress(record.to)) throw corrupt("عنوان المستلم غير صالح.");
    // The amount itself is checked against this ledger's faucet grant when the record is replayed.
  } else if (record.type === "transfer") {
    if (!isValidAddress(record.from) || !isValidAddress(record.to)) throw corrupt("عنوان غير صالح.");
    if (!Number.isSafeInteger(record.nonce) || record.nonce < 0) throw corrupt("رقم المعاملة غير صالح.");
    if (!PUBLIC_KEY_HEX.test(record.publicKey) || !SIGNATURE_HEX.test(record.signature)) {
      throw corrupt("توقيع المعاملة أو مفتاحها العام غير صالح.");
    }
  } else {
    throw corrupt("نوع معاملة غير معروف.");
  }
}

// Stable text form of the whole state, used to compare a stored ledger with its replayed version.
function canonicalState({ chainId, balances, nonces, transactions, faucetUnits = TESTNET_FAUCET_UNITS.toString(), faucetMaxRecipients = null }) {
  const sorted = (obj) =>
    Object.keys(obj)
      .sort()
      .map((key) => [key, String(obj[key])]);
  return JSON.stringify({
    chainId,
    faucetUnits: String(faucetUnits),
    faucetMaxRecipients: faucetMaxRecipients === null ? null : String(faucetMaxRecipients),
    balances: sorted(balances),
    nonces: sorted(nonces),
    transactions: transactions.map((tx) => [
      tx.height,
      tx.chainId,
      tx.type,
      tx.from ?? null,
      tx.to ?? null,
      String(tx.amount),
      tx.nonce ?? null,
      tx.publicKey ?? null,
      tx.signature ?? null,
      tx.withdrawalId ?? null,
    ]),
  });
}

export class Ledger {
  #chainId;
  #balances = new Map();
  #nonces = new Map();
  #transactions = [];
  #faucetRecipients = new Set();
  #withdrawals = new Set(); // treasury withdrawal ids already executed; a repeat is refused
  #log = null; // optional append-only log that mirrors every record
  #logFault = null; // a failed append may have written a partial tail; this ledger becomes read-only
  #sealed = false; // true after the first transfer or protocol move; genesis mints are refused from then on
  #faucetUnits; // grant per address, fixed when the ledger is created
  #faucetMaxRecipients; // most addresses that may ever receive the grant; null means no limit

  // options.faucetUnits: grant per address, in micro-SNN. Defaults to the Testnet grant.
  // options.faucetMaxRecipients: the first N addresses to receive the grant; later claims are refused. Null means no limit.
  constructor(chainId = "snn-testnet", { faucetUnits = TESTNET_FAUCET_UNITS, faucetMaxRecipients = null } = {}) {
    if (typeof chainId !== "string" || chainId.length === 0) throw new LedgerError("INVALID_CHAIN_ID", "معرّف الشبكة غير صالح.");
    if (typeof faucetUnits !== "bigint" || faucetUnits <= 0n || faucetUnits > MAX_FAUCET_UNITS) {
      throw new LedgerError("INVALID_FAUCET_UNITS", "قيمة الصنبور غير صالحة.");
    }
    if (faucetMaxRecipients !== null && (!Number.isSafeInteger(faucetMaxRecipients) || faucetMaxRecipients < 1)) {
      throw new LedgerError("INVALID_FAUCET_LIMIT", "حد عدد مستلمي الصنبور غير صالح.");
    }
    this.#chainId = chainId;
    this.#faucetUnits = faucetUnits;
    this.#faucetMaxRecipients = faucetMaxRecipients;
  }

  get chainId() { return this.#chainId; }
  get faucetUnits() { return this.#faucetUnits; }
  get faucetMaxRecipients() { return this.#faucetMaxRecipients; }

  // Replays records from scratch, verifying each signature, nonce and record shape.
  static async #replay(transactions, chainId, faucetUnits, faucetMaxRecipients) {
    const replayed = new Ledger(chainId, { faucetUnits, faucetMaxRecipients });
    try {
      for (const [index, record] of transactions.entries()) {
        assertRecordShape(record, index + 1);
        if (record.chainId !== replayed.#chainId) throw corrupt("السجل يحتوي على معاملة من شبكة مختلفة.");
        if (record.type === "faucet") {
          replayed.credit(record.to, BigInt(record.amount));
        } else if (record.type === "genesis") {
          replayed.genesisMint(record.to, BigInt(record.amount));
        } else if (record.type === "issue") {
          replayed.issue(record.to, BigInt(record.amount));
        } else if (record.type === "protocol") {
          replayed.protocolMove({
            from: record.from,
            to: record.to,
            amount: BigInt(record.amount),
            ...(record.withdrawalId !== undefined ? { withdrawalId: record.withdrawalId } : {}),
          });
        } else {
          await replayed.transfer({
            from: record.from,
            to: record.to,
            amount: BigInt(record.amount),
            nonce: record.nonce,
            publicKey: record.publicKey,
            signature: record.signature,
            chainId: record.chainId,
          });
        }
      }
    } catch (err) {
      if (err instanceof LedgerError && err.code === "LEDGER_CORRUPT") throw err;
      throw corrupt(err instanceof LedgerError ? err.message : "فشل التحقق من المعاملات.");
    }

    return replayed;
  }

  // Rebuilds the ledger from its append-only log, then keeps appending to that log.
  // A log written with a non-default faucet grant must be reopened with the same faucetUnits.
  static async fromLog(log, chainId = "snn-testnet", { faucetUnits = TESTNET_FAUCET_UNITS, faucetMaxRecipients = null } = {}) {
    // Read and verify the append-only log in one pass. Repeated get() calls reread
    // the containing segment and become quadratic for large ledgers.
    const transactions = log.readAll();
    const replayed = await Ledger.#replay(transactions, chainId, faucetUnits, faucetMaxRecipients);
    replayed.attachLog(log);
    return replayed;
  }

  // Mirrors every new record to the log before the caller returns. A failed write must discard this ledger.
  attachLog(log) {
    if (this.#logFault !== null) throw new LedgerError("LOG_WRITE_FAILED", "تعذر استخدام دفتر فشل حفظ سجله؛ أعد بناءه من سجل صالح.");
    if (this.#log !== null) throw new LedgerError("LOG_ALREADY_ATTACHED", "السجل مرتبط بالفعل بسجل آخر.");
    if (log.length !== this.#transactions.length) {
      throw new LedgerError("LOG_MISMATCH", "طول السجل المحفوظ لا يطابق الدفتر.");
    }
    this.#log = log;
  }

  // Rebuilds the ledger by replaying every transaction, verifying each signature and nonce.
  // Throws LEDGER_CORRUPT if the stored state cannot be reproduced exactly.
  static async fromSnapshot(snapshot, expectedChainId) {
    if (!isPlainObject(snapshot) || !Array.isArray(snapshot.transactions)) {
      throw corrupt("شكل السجل غير صالح.");
    }
    if (typeof snapshot.chainId !== "string" || snapshot.chainId.length === 0) throw corrupt("معرّف شبكة السجل مفقود أو غير صالح.");
    if (expectedChainId !== undefined && snapshot.chainId !== expectedChainId) throw corrupt("السجل تابع لشبكة مختلفة.");
    if (!isPlainObject(snapshot.balances) || !isPlainObject(snapshot.nonces)) {
      throw corrupt("الأرصدة أو الأرقام التسلسلية غير صالحة.");
    }
    for (const [address, units] of Object.entries(snapshot.balances)) {
      if (!isValidAddress(address) || !DIGITS_PATTERN.test(String(units))) throw corrupt("رصيد غير صالح.");
    }
    for (const [address, n] of Object.entries(snapshot.nonces)) {
      if (!isValidAddress(address) || !Number.isSafeInteger(n) || n < 0) throw corrupt("رقم تسلسلي غير صالح.");
    }
    // Absent means the Testnet grant. A stored value must be a non-default, canonical decimal, so it matches toJSON().
    let faucetUnits = TESTNET_FAUCET_UNITS;
    if (snapshot.faucetUnits !== undefined) {
      if (typeof snapshot.faucetUnits !== "string" || !DIGITS_PATTERN.test(snapshot.faucetUnits) || snapshot.faucetUnits === "0") {
        throw corrupt("قيمة الصنبور في السجل غير صالحة.");
      }
      faucetUnits = BigInt(snapshot.faucetUnits);
      // toJSON never writes the default, so an explicit default is not a canonical snapshot.
      if (faucetUnits === TESTNET_FAUCET_UNITS) throw corrupt("قيمة الصنبور الافتراضية لا تُكتب صراحة.");
    }
    // Absent means no recipient limit. A stored limit must be a positive safe integer.
    let faucetMaxRecipients = null;
    if (snapshot.faucetMaxRecipients !== undefined) {
      if (!Number.isSafeInteger(snapshot.faucetMaxRecipients) || snapshot.faucetMaxRecipients < 1) {
        throw corrupt("حد عدد مستلمي الصنبور في السجل غير صالح.");
      }
      faucetMaxRecipients = snapshot.faucetMaxRecipients;
    }

    const replayed = await Ledger.#replay(snapshot.transactions, snapshot.chainId, faucetUnits, faucetMaxRecipients);
    if (canonicalState(replayed.toJSON()) !== canonicalState(snapshot)) {
      throw corrupt("الأرصدة لا تطابق المعاملات المسجلة.");
    }
    return replayed;
  }

  get height() {
    return this.#transactions.length;
  }

  balanceOf(address) {
    return this.#balances.get(address) ?? 0n;
  }

  nextNonce(address) {
    return this.#nonces.get(address) ?? 0;
  }

  // Newest first. Returns copies so callers cannot mutate the ledger.
  transactionsFor(address) {
    return this.#transactions
      .filter((tx) => tx.from === address || tx.to === address)
      .map((tx) => ({ ...tx }))
      .reverse();
  }

  // Testnet faucet only. Creates units from nothing, so it must never be exposed on a real network.
  // Each address can receive it once, and only the fixed testnet amount.
  credit(address, units) {
    if (!isValidAddress(address)) {
      throw new LedgerError("INVALID_RECIPIENT", "عنوان المحفظة غير صالح.");
    }
    if (units !== this.#faucetUnits) {
      throw new LedgerError("INVALID_AMOUNT", "قيمة صنبور الاختبار غير مسموحة.");
    }
    if (this.#faucetRecipients.has(address)) {
      throw new LedgerError("FAUCET_USED", "تم استخدام صنبور الاختبار لهذه المحفظة مسبقاً.");
    }
    // Replay runs these checks in record order, so "the first N" is the same on every node.
    if (this.#faucetMaxRecipients !== null && this.#faucetRecipients.size >= this.#faucetMaxRecipients) {
      throw new LedgerError("FAUCET_EXHAUSTED", "انتهت منح صنبور الاختبار.");
    }
    const entry = this.#record({ type: "faucet", from: null, to: address, amount: units, nonce: null, publicKey: null, signature: null });
    this.#balances.set(address, this.balanceOf(address) + units);
    this.#faucetRecipients.add(address);
    return entry;
  }

  // Order of checks: shape, then signature, then nonce and funds. Signature comes first so that unauthenticated
  // input learns nothing about account state. Nonce and funds are checked after the last await, so the state
  // they read is the state they change.
  async transfer({ chainId, from, to, amount, nonce, publicKey, signature }) {
    if (chainId !== this.#chainId) throw new LedgerError("CHAIN_ID_MISMATCH", "معرّف المعاملة لا يطابق شبكة هذا الدفتر.");
    if (!isValidAddress(from)) {
      throw new LedgerError("INVALID_SENDER", "عنوان المرسل غير صالح.");
    }
    if (!isValidAddress(to)) {
      throw new LedgerError("INVALID_RECIPIENT", "عنوان المستلم غير صالح.");
    }
    if (from === to) {
      throw new LedgerError("SELF_TRANSFER", "لا يمكن الإرسال إلى المحفظة نفسها.");
    }
    const units = typeof amount === "bigint" ? amount : parseAmount(amount);
    if (units <= 0n) {
      throw new LedgerError("INVALID_AMOUNT", "المبلغ يجب أن يكون أكبر من صفر.");
    }
    if (!Number.isSafeInteger(nonce) || nonce < 0) {
      throw new LedgerError("INVALID_NONCE", "رقم المعاملة غير صالح.");
    }
    if (!PUBLIC_KEY_HEX.test(publicKey ?? "") || !SIGNATURE_HEX.test(signature ?? "")) {
      throw new LedgerError("BAD_SIGNATURE", "المعاملة غير موقّعة أو التوقيع بصيغة غير صالحة.");
    }

    const verdict = await verifyTransferSignature({
      chainId,
      from,
      to,
      units: units.toString(),
      nonce,
      publicKey,
      signature,
    });
    if (!verdict.ok) {
      throw new LedgerError(verdict.code, verdict.message);
    }

    const expected = this.nextNonce(from);
    if (nonce !== expected) {
      throw new LedgerError("NONCE_MISMATCH", `رقم المعاملة (nonce) غير صالح. المتوقع: ${expected}.`);
    }
    const senderBalance = this.balanceOf(from);
    if (senderBalance < units) {
      throw new LedgerError("INSUFFICIENT_FUNDS", "الرصيد غير كافٍ لإتمام التحويل.");
    }

    const entry = this.#record({ type: "transfer", from, to, amount: units, nonce: expected, publicKey, signature });
    this.#balances.set(from, senderBalance - units);
    this.#balances.set(to, this.balanceOf(to) + units);
    this.#nonces.set(from, expected + 1);
    this.#sealed = true;
    return entry;
  }

  // Initial supply of a new chain, minted once before any transfer or protocol move. Not available afterwards.
  genesisMint(address, units) {
    if (!isValidAddress(address)) throw new LedgerError("INVALID_RECIPIENT", "عنوان التأسيس غير صالح.");
    if (typeof units !== "bigint" || units <= 0n) throw new LedgerError("INVALID_AMOUNT", "مبلغ التأسيس غير صالح.");
    if (this.#sealed) throw new LedgerError("LEDGER_SEALED", "لا يمكن إنشاء وحدات بعد بدء الحركة على السلسلة.");
    const entry = this.#record({ type: "genesis", from: null, to: address, amount: units, nonce: null, publicKey: null, signature: null });
    this.#balances.set(address, this.balanceOf(address) + units);
    return entry;
  }

  // Protocol move between accounts without a signature: fee, reward, issuance, or burn (to === null).
  // Checks funds exactly like a transfer. Never creates units.
  // Post-emission issuance. Only the chain calls this, after checking the cap and the target. Never exposed to users.
  issue(address, units) {
    if (!isValidAddress(address)) throw new LedgerError("INVALID_RECIPIENT", "عنوان الإصدار غير صالح.");
    if (typeof units !== "bigint" || units <= 0n) throw new LedgerError("INVALID_AMOUNT", "مبلغ الإصدار يجب أن يكون أكبر من صفر.");
    const entry = this.#record({ type: "issue", from: null, to: address, amount: units, nonce: null, publicKey: null, signature: null });
    this.#balances.set(address, this.balanceOf(address) + units);
    this.#sealed = true;
    return entry;
  }

  // Sum of balances, leaving out the listed accounts. Used for the circulating base of the issuance cap.
  totalBalance(exclude = []) {
    const skip = new Set(exclude);
    let sum = 0n;
    for (const [address, units] of this.#balances) {
      if (!skip.has(address)) sum += units;
    }
    return sum;
  }

  protocolMove({ from, to, amount, withdrawalId }) {
    if (!isValidAddress(from)) throw new LedgerError("INVALID_SENDER", "عنوان الحركة غير صالح.");
    if (withdrawalId !== undefined) {
      if (!Number.isSafeInteger(withdrawalId) || withdrawalId <= 0) throw new LedgerError("INVALID_WITHDRAWAL", "رقم السحب غير صالح.");
      if (this.#withdrawals.has(withdrawalId)) throw new LedgerError("WITHDRAWAL_REPLAY", "هذا السحب نُفّذ بالفعل.");
    }
    if (to !== null && !isValidAddress(to)) throw new LedgerError("INVALID_RECIPIENT", "عنوان الحركة غير صالح.");
    if (typeof amount !== "bigint" || amount <= 0n) throw new LedgerError("INVALID_AMOUNT", "مبلغ الحركة يجب أن يكون أكبر من صفر.");
    const balance = this.balanceOf(from);
    if (balance < amount) throw new LedgerError("INSUFFICIENT_FUNDS", "الرصيد غير كافٍ لحركة البروتوكول.");
    const entry = this.#record({
      type: "protocol",
      from,
      to,
      amount,
      nonce: null,
      publicKey: null,
      signature: null,
      ...(withdrawalId !== undefined ? { withdrawalId } : {}),
    });
    this.#balances.set(from, balance - amount);
    if (to !== null) this.#balances.set(to, this.balanceOf(to) + amount);
    this.#sealed = true;
    if (withdrawalId !== undefined) this.#withdrawals.add(withdrawalId);
    return entry;
  }

  hasWithdrawal(withdrawalId) {
    return this.#withdrawals.has(withdrawalId);
  }

  #record(tx) {
    const entry = { height: this.#transactions.length + 1, chainId: this.#chainId, ...tx };
    // Persist first: if append fails (including after a partial write), no in-memory state is changed.
    // The ledger is then poisoned because the durable outcome of that append may be uncertain.
    if (this.#log !== null) {
      if (this.#logFault !== null) throw new LedgerError("LOG_WRITE_FAILED", "سجل الدفتر في حالة خطأ؛ أعد بناء الدفتر من السجل قبل متابعة التغييرات.");
      try {
        this.#log.append({ ...entry, amount: String(entry.amount) });
      } catch {
        this.#logFault = true;
        throw new LedgerError("LOG_WRITE_FAILED", "فشل حفظ سجل الدفتر؛ أوقفنا التغييرات حتى إعادة بنائه من السجل.");
      }
    }
    this.#transactions.push(entry);
    return { ...entry };
  }

  toJSON() {
    return {
      chainId: this.#chainId,
      balances: Object.fromEntries([...this.#balances].map(([address, units]) => [address, units.toString()])),
      nonces: Object.fromEntries(this.#nonces),
      transactions: this.#transactions.map((tx) => ({ ...tx, amount: tx.amount.toString() })),
      // Written only for a non-default grant, so every existing Testnet snapshot keeps its exact shape.
      ...(this.#faucetUnits === TESTNET_FAUCET_UNITS ? {} : { faucetUnits: this.#faucetUnits.toString() }),
      ...(this.#faucetMaxRecipients === null ? {} : { faucetMaxRecipients: this.#faucetMaxRecipients }),
    };
  }
}
