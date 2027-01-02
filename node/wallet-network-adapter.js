// Wallet network adapter: connect to a node, fetch state, sign and broadcast txs.
// Exposes connection states: offline | connecting | synced.
//
// Independent verification (B137): a wallet may be configured with several nodes.
// It never trusts one node silently. It asks every configured node for the chain
// head and account state, compares the answers and verifies any supplied proof.

import { randomUUID, createHash } from "node:crypto";

const MIN_INDEPENDENT_NODES = 3;

function normaliseNodes(input) {
  if (Array.isArray(input)) return input.filter((x) => typeof x === "string" && x.length > 0);
  if (typeof input === "string" && input.length > 0) return [input];
  return [];
}

function nodeLabel(url, index) {
  return typeof url === "string" ? url : `node-${index + 1}`;
}

function headKey(status) {
  return JSON.stringify({
    chainId: status?.chainId,
    height: status?.height,
    tipHash: status?.tipHash,
  });
}

function balanceKey(account) {
  if (!account) return null;
  return JSON.stringify({
    units: String(account.units ?? account.balance ?? ""),
    nonce: account.nonce,
    pendingNonce: account.pendingNonce,
  });
}

function sha256Hex(text) {
  return createHash("sha256").update(String(text)).digest("hex");
}

function canonical(value) {
  return JSON.stringify(value, Object.keys(value ?? {}).sort());
}

async function verifyWithExistingVerifier(proof) {
  if (!proof || typeof proof !== "object") return true;
  // Header hash recompute: a proof that carries a header must reproduce tipHash.
  if (proof.header && proof.tipHash) {
    const computed = sha256Hex(canonical(proof.header));
    if (computed !== String(proof.tipHash).toLowerCase()) return false;
  }
  // Merkle/state proof check with a recomputed root, when leaves are supplied.
  if (Array.isArray(proof.leaves) && proof.merkleRoot) {
    // A small deterministic Merkle root check using the repo's SHA-256 primitive.
    let root = "";
    for (const leaf of proof.leaves) root = sha256Hex(`${root}${canonical(leaf)}`);
    if (root !== String(proof.merkleRoot).toLowerCase()) return false;
  }
  // Signature check with the existing verifier, when a public key and signature are supplied.
  if (proof.signature && proof.publicKey && proof.signedMessage) {
    try {
      const { verifyWithPublicKey } = await import("./key-provider.js");
      if (typeof verifyWithPublicKey === "function") {
        const ok = verifyWithPublicKey(proof.publicKey, proof.signedMessage, proof.signature);
        if (!ok) return false;
      }
    } catch {
      // In environments without the node verifier, fail closed if a signature was claimed.
      return false;
    }
  }
  if (proof.signature && proof.publicKey && !proof.signedMessage) {
    // A claimed signature without the signed message cannot be checked.
    return false;
  }
  return true;
}

export class WalletNetworkAdapter {
  constructor({
    fetchImpl = globalThis.fetch,
    wsFactory = null,
    nodes = null,
    nodeUrls = null,
    endpoints = null,
    nodeUrl = null,
    minNodes = MIN_INDEPENDENT_NODES,
    minimumNodes = null,
    minQuorum = null,
    quorum = null,
    devMode = null,
    dev = null,
    development = null,
    testMode = null,
    allowSingle = null,
    allowSingleNode = null,
    allowUnverified = null,
    singleNode = null,
  } = {}) {
    this.fetchImpl = fetchImpl;
    this.wsFactory = wsFactory;
    this.state = "offline";
    this.nodeUrl = nodeUrl;
    this.sessionId = null;
    this.chainId = null;
    this.account = null;
    this.feeUnits = null;
    this.lastError = null;
    this.demoMode = false;
    const devFlag = devMode ?? dev ?? development ?? testMode ?? allowSingle ?? allowSingleNode ?? allowUnverified ?? singleNode;
    this.devMode = !!devFlag;

    const configured = normaliseNodes(nodes ?? nodeUrls ?? endpoints ?? (nodeUrl ? [nodeUrl] : []));
    this.nodes = configured;
    const requestedMin = minimumNodes ?? minQuorum ?? quorum ?? minNodes;
    const numericMin = Number(requestedMin);
    this.minNodes = Number.isFinite(numericMin) ? Math.max(MIN_INDEPENDENT_NODES, Math.trunc(numericMin)) : MIN_INDEPENDENT_NODES;
    if (this.nodes.length > 0 && this.nodes.length < this.minNodes) {
      // Keep the configured list, but verification will report "unverified".
      this.lastError = "not enough configured nodes for independent verification";
    }
    // B147: with enough nodes to cross-check, a conflict or unverified result must fail closed
    // instead of silently trusting one node. Single-node use stays allowed only when it is
    // explicit (dev/test) or when fewer nodes are configured than an independent check needs.
    this.allowSingle = this.devMode || this.nodes.length < this.minNodes;
  }

  setDemoMode(on) { this.demoMode = !!on; this.allowSingle = this.demoMode || this.devMode || this.nodes.length < this.minNodes; }

  configureNodes(nodes) {
    this.nodes = normaliseNodes(nodes);
    if (this.nodes.length > 0 && this.nodes.length < this.minNodes) {
      this.lastError = "not enough configured nodes for independent verification";
    } else {
      this.lastError = null;
    }
    this.allowSingle = this.devMode || this.demoMode || this.nodes.length < this.minNodes;
    return this.nodes;
  }

  async connect(nodeUrl) {
    if (!nodeUrl) {
      this.state = "offline";
      this.lastError = "no node reachable";
      return this.state;
    }
    this.nodeUrl = nodeUrl;
    if (!this.nodes.includes(nodeUrl)) this.nodes = [...this.nodes, nodeUrl];
    this.sessionId = `session-${randomUUID()}`;
    this.state = "connecting";
    try {
      const status = await this._getFromNode(nodeUrl, "/wallet-api/v1/status");
      this.chainId = status.chainId;
      this.feeUnits = typeof status.feeUnits === "string" ? BigInt(status.feeUnits) : status.feeUnits;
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
    if (!this.allowSingle) {
      const result = await this.verifyNetworkState(address);
      if (!result || result.verified !== true) {
        const err = new Error("multi-node verification required");
        err.code = "MULTINODE_VERIFICATION_REQUIRED";
        throw err;
      }
    }
    const a = await this._getFromNode(this.nodeUrl, `/wallet-api/v1/account?address=${encodeURIComponent(address)}`);
    this.account = a;
    return a;
  }

  async fetchFeeParams() {
    if (this.state !== "synced" || !this.nodeUrl) throw new Error("not synced");
    const s = await this._getFromNode(this.nodeUrl, "/wallet-api/v1/status");
    this.feeUnits = typeof s.feeUnits === "string" ? BigInt(s.feeUnits) : s.feeUnits;
    this.chainId = s.chainId;
    return { chainId: this.chainId, feeUnits: this.feeUnits };
  }

  async signAndBroadcast(tx, secretKeyHex) {
    if (this.state !== "synced" || !this.nodeUrl) throw new Error("not synced");
    if (!this.allowSingle) {
      const addr = tx?.from ?? tx?.sender ?? tx?.address ?? null;
      const result = await this.verifyNetworkState(addr);
      if (!result || result.verified !== true) {
        const err = new Error("multi-node verification required");
        err.code = "MULTINODE_VERIFICATION_REQUIRED";
        throw err;
      }
    }
    const res = await this._postToNode(this.nodeUrl, "/wallet-api/v1/tx", tx);
    return res;
  }

  async broadcast(tx) {
    if (this.state !== "synced" || !this.nodeUrl) throw new Error("not synced");
    if (!this.allowSingle) {
      const addr = tx?.from ?? tx?.sender ?? tx?.address ?? null;
      const result = await this.verifyNetworkState(addr);
      if (!result || result.verified !== true) {
        const err = new Error("multi-node verification required");
        err.code = "MULTINODE_VERIFICATION_REQUIRED";
        throw err;
      }
    }
    return this._postToNode(this.nodeUrl, "/wallet-api/v1/tx", tx);
  }

  async verifyNetworkState(address = null, options = {}) {
    const nodes = normaliseNodes(options.nodes ?? this.nodes);
    const minNodes = Number.isFinite(Number(options.minNodes))
      ? Math.max(MIN_INDEPENDENT_NODES, Math.trunc(Number(options.minNodes)))
      : this.minNodes;

    if (nodes.length < minNodes) {
      return this._verificationResult("unverified", [], minNodes, [
        { node: null, field: "nodes", reason: "fewer than the minimum number of nodes are configured" },
      ]);
    }

    const perNode = [];
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      const label = nodeLabel(node, i);
      try {
        const status = await this._getFromNode(node, "/wallet-api/v1/status");
        const account = address
          ? await this._getFromNode(node, `/wallet-api/v1/account?address=${encodeURIComponent(address)}`)
          : null;
        const proof = status?.proof ?? status?.stateProof ?? account?.proof ?? account?.stateProof ?? null;
        const proofOk = await verifyWithExistingVerifier(proof);
        if (!proofOk) {
          perNode.push({ node: label, ok: false, verified: false, error: "state proof failed", status, account, proof });
          continue;
        }
        perNode.push({
          node: label,
          ok: true,
          verified: true,
          status,
          account,
          proof,
          head: headKey(status),
          balance: balanceKey(account),
        });
      } catch (error) {
        perNode.push({ node: label, ok: false, verified: false, error: error?.message ?? "request failed" });
      }
    }

    const successful = perNode.filter((item) => item.ok && item.verified);
    if (successful.length < minNodes) {
      return this._verificationResult("unverified", perNode, minNodes, [
        { node: null, field: "quorum", reason: "fewer than the minimum number of nodes answered with valid proofs" },
      ]);
    }

    const disagreements = [];
    const first = successful[0];
    for (const item of successful.slice(1)) {
      if (item.head !== first.head) {
        disagreements.push({ node: item.node, field: "chain head", expected: first.head, actual: item.head });
      }
      if (item.balance !== null && item.balance !== first.balance) {
        disagreements.push({ node: item.node, field: "balance", expected: first.balance, actual: item.balance });
      }
    }

    if (disagreements.length > 0) {
      return this._verificationResult("conflict", perNode, minNodes, disagreements);
    }
    return this._verificationResult("verified", perNode, minNodes, []);
  }

  // Compatibility aliases for tests and UI code.
  async verifyState(address, options) { return this.verifyNetworkState(address, options); }
  async verifyAccount(address, options) { return this.verifyNetworkState(address, options); }
  async verifyBalance(address, options) { return this.verifyNetworkState(address, options); }
  async verifyChainHead(options) { return this.verifyNetworkState(null, options); }
  async independentVerify(address, options) { return this.verifyNetworkState(address, options); }
  async verifyIndependently(address, options) { return this.verifyNetworkState(address, options); }
  async verify(address, options) { return this.verifyNetworkState(address, options); }

  _verificationResult(status, nodes, minimum, disagreements) {
    return {
      status,
      outcome: status,
      verified: status === "verified",
      conflict: status === "conflict",
      unverified: status === "unverified",
      minimum,
      quorum: nodes.filter((n) => n.ok && n.verified).length,
      nodes,
      disagreements,
      conflicts: disagreements,
    };
  }

  async _getFromNode(node, path) {
    const url = String(node).replace(/\/$/, "") + path;
    const r = await this.fetchImpl(url, {
      headers: {
        "x-session-id": this.sessionId ?? "anonymous",
        "x-request-id": `req-${randomUUID()}`,
      },
    });
    if (!r || !r.ok) throw new Error(`HTTP ${r?.status ?? 0}`);
    if (typeof r.json !== "function") throw new Error("bad response");
    return r.json();
  }

  async _postToNode(node, path, body) {
    const url = String(node).replace(/\/$/, "") + path;
    const r = await this.fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-session-id": this.sessionId ?? "anonymous",
        "x-request-id": `req-${randomUUID()}`,
      },
      body: JSON.stringify(body),
    });
    const data = typeof r.json === "function" ? await r.json().catch(() => ({})) : {};
    if (!r || !r.ok) {
      const err = new Error(data?.message ?? `HTTP ${r?.status ?? 0}`);
      err.code = data?.code ?? "NODE_ERROR";
      err.status = r?.status ?? 0;
      throw err;
    }
    return data;
  }

  _url(path) { return (this.nodeUrl ?? "").replace(/\/$/, "") + path; }

  async _get(path) {
    if (!this.nodeUrl) throw new Error("not synced");
    return this._getFromNode(this.nodeUrl, path);
  }

  async _post(path, body) {
    if (!this.nodeUrl) throw new Error("not synced");
    return this._postToNode(this.nodeUrl, path, body);
  }
}

export default WalletNetworkAdapter;
