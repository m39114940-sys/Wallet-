// Wallet network adapter: connect to a node, fetch state, sign+ broadcast txs.
// Exposes connection states: offline | connecting | synced.

export class WalletNetworkAdapter {
  constructor({ fetchImpl = globalThis.fetch, wsFactory = null } = {}) {
    this.fetchImpl = fetchImpl;
    this.wsFactory = wsFactory;
    this.state = "offline";
    this.nodeUrl = null;
    this.sessionId = null;
    this.chainId = null;
    this.account = null;
    this.feeUnits = null;
    this.lastError = null;
    this.demoMode = false;
    this.sessionId = null;
  }

  setDemoMode(on) { this.demoMode = !!on; }

  async connect(nodeUrl) {
    if (!nodeUrl) {
      this.state = "offline";
      this.lastError = "no node reachable";
      return this.state;
    }
    this.nodeUrl = nodeUrl;
    this.sessionId = `session-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    this.state = "connecting";
    try {
      const status = await this._get("/wallet-api/v1/status");
      this.chainId = status.chainId;
      this.feeUnits = status.feeUnits;
      this.state = "synced";
      this.lastError = null;
    } catch (e) {
      this.state = "offline";
      this.lastError = e?.message ?? "connect failed";
    }
    return this.state;
  }

  disconnect() {
    this.state = "offline";
    this.nodeUrl = null;
    this.sessionId = null;
    this.chainId = null;
    this.account = null;
    this.feeUnits = null;
  }

  async fetchAccount(address) {
    if (this.state !== "synced" || !this.nodeUrl) throw new Error("not synced");
    const a = await this._get(`/wallet-api/v1/account?address=${encodeURIComponent(address)}`);
    this.account = a;
    return a;
  }

  async fetchFeeParams() {
    if (this.state !== "synced" || !this.nodeUrl) throw new Error("not synced");
    const s = await this._get("/wallet-api/v1/status");
    this.feeUnits = s.feeUnits;
    this.chainId = s.chainId;
    return { chainId: this.chainId, feeUnits: this.feeUnits };
  }

  async signAndBroadcast(tx, secretKeyHex) {
    if (this.state !== "synced" || !this.nodeUrl) throw new Error("not synced");
    const res = await this._post("/wallet-api/v1/tx", tx);
    return res;
  }

  async broadcast(tx) {
    if (this.state !== "synced" || !this.nodeUrl) throw new Error("not synced");
    return this._post("/wallet-api/v1/tx", tx);
  }

  _url(path) { return this.nodeUrl.replace(/\/$/, "") + path; }

  async _get(path) {
    const r = await this.fetchImpl(this._url(path), {
      headers: {
        "x-session-id": this.sessionId ?? "anonymous",
        "x-request-id": `req-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      },
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  }

  async _post(path, body) {
    const r = await this.fetchImpl(this._url(path), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-session-id": this.sessionId ?? "anonymous",
        "x-request-id": `req-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      },
      body: JSON.stringify(body),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const err = new Error(data?.message ?? `HTTP ${r.status}`);
      err.code = data?.code ?? "NODE_ERROR";
      err.status = r.status;
      throw err;
    }
    return data;
  }
}

export default WalletNetworkAdapter;
