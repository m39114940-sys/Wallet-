// Browser-side client for the opt-in HTTPS wallet API.
// It never receives, exports, or transmits private signing keys.
export class ClientApiError extends Error {
  constructor(message, code = "CLIENT_API_ERROR", status = 0) {
    super(message);
    this.name = "ClientApiError";
    this.code = code;
    this.status = status;
  }
}

function normalizeEndpoint(value) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ClientApiError("أدخل عنوان HTTPS للعقدة.", "BAD_ENDPOINT");
  }
  let url;
  try { url = new URL(value.trim()); }
  catch { throw new ClientApiError("عنوان العقدة غير صالح.", "BAD_ENDPOINT"); }
  if (url.protocol !== "https:" || url.username || url.password ||
      (url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) {
    throw new ClientApiError("يجب إدخال أصل HTTPS فقط، دون مسار أو بيانات دخول.", "BAD_ENDPOINT");
  }
  return url.origin;
}

export class ClientApiClient {
  constructor(endpoint, fetchImpl = globalThis.fetch) {
    this.endpoint = normalizeEndpoint(endpoint);
    if (typeof fetchImpl !== "function") throw new ClientApiError("هذا المتصفح لا يدعم الاتصال الآمن بالخادم.", "FETCH_UNAVAILABLE");
    this.fetchImpl = fetchImpl;
  }

  async request(path, options = {}) {
    let response;
    try {
      response = await this.fetchImpl(`${this.endpoint}${path}`, {
        ...options,
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
        headers: { accept: "application/json", ...(options.headers ?? {}) },
      });
    } catch {
      throw new ClientApiError("تعذّر الاتصال بالعقدة. تحقق من الإنترنت وعنوان HTTPS وشهادة الخادم.", "NETWORK_ERROR");
    }
    let body;
    try { body = await response.json(); }
    catch { throw new ClientApiError("استجابة العقدة ليست JSON صالحاً.", "BAD_RESPONSE", response.status); }
    if (!response.ok) {
      throw new ClientApiError(
        typeof body?.error === "string" ? body.error : "رفضت العقدة الطلب.",
        typeof body?.code === "string" ? body.code : "REQUEST_REJECTED",
        response.status,
      );
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      throw new ClientApiError("صيغة استجابة العقدة غير صالحة.", "BAD_RESPONSE", response.status);
    }
    return body;
  }

  async connect(expectedChainId) {
    const capabilities = await this.request("/client/v1/capabilities");
    if (capabilities.api !== "snn-wallet-client" || capabilities.version !== 1 ||
        capabilities.chainId !== expectedChainId ||
        !Array.isArray(capabilities.capabilities) ||
        !capabilities.capabilities.includes("snn-balance") ||
        !capabilities.capabilities.includes("signed-snn-transaction-submit")) {
      throw new ClientApiError("العقدة لا تطابق شبكة المحفظة أو لا تدعم واجهة SNN المطلوبة.", "NETWORK_MISMATCH");
    }
    const status = await this.request("/client/v1/status");
    if (status.chainId !== expectedChainId || !Number.isSafeInteger(status.height) || status.height < 0) {
      throw new ClientApiError("بيانات الشبكة التي أعادتها العقدة غير متطابقة.", "BAD_STATUS");
    }
    return { capabilities, status };
  }

  async getBalance(address) {
    const result = await this.request(`/client/v1/balance?address=${encodeURIComponent(address)}`);
    const pendingUnits = result.pendingUnits ?? result.units;
    const pendingNonce = result.pendingNonce ?? result.nonce;
    if (result.address !== address || typeof result.units !== "string" ||
        !/^(0|[1-9][0-9]*)$/.test(result.units) ||
        !Number.isSafeInteger(result.nonce) || result.nonce < 0 ||
        typeof pendingUnits !== "string" || !/^(0|[1-9][0-9]*)$/.test(pendingUnits) ||
        !Number.isSafeInteger(pendingNonce) || pendingNonce < result.nonce) {
      throw new ClientApiError("بيانات الرصيد أو رقم المعاملة غير صالحة.", "BAD_BALANCE");
    }
    return { ...result, pendingUnits, pendingNonce };
  }

  async getTransactionStatus(id) {
    if (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id)) {
      throw new ClientApiError("معرّف المعاملة غير صالح.", "BAD_TRANSACTION_ID");
    }
    const result = await this.request(`/client/v1/transactions/${id}`);
    if (result.txId !== id || !["pending", "confirmed", "unknown"].includes(result.status)) {
      throw new ClientApiError("حالة المعاملة التي أعادتها العقدة غير صالحة.", "BAD_TRANSACTION_STATUS");
    }
    if (result.status === "confirmed" && (!Number.isSafeInteger(result.height) || result.height < 0 ||
        typeof result.blockHash !== "string" || !/^[0-9a-f]{64}$/.test(result.blockHash))) {
      throw new ClientApiError("إثبات الكتلة المعروض من العقدة غير صالح.", "BAD_TRANSACTION_STATUS");
    }
    return result;
  }

  async submitTransaction(transaction) {
    if (!transaction || typeof transaction !== "object" || Array.isArray(transaction)) {
      throw new ClientApiError("المعاملة الموقّعة غير صالحة.", "BAD_TRANSACTION");
    }
    const result = await this.request("/client/v1/transactions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ transaction }),
    });
    if (typeof result.txId !== "string" || !["accepted", "known"].includes(result.status) ||
        result.finality !== "pending; acceptance is not block confirmation") {
      throw new ClientApiError("لم تتلق المحفظة تأكيد قبول صالحاً من العقدة.", "BAD_SUBMISSION_RESPONSE");
    }
    return result;
  }
}
