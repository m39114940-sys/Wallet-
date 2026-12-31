// Real HTTPS miner route: the proposing node announces work over pinned mutual TLS to a
// peer node, which answers with a solution for the exact header. This covers the live
// route (peer identity from the client certificate), not just the service in isolation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildBlock } from "../chain/core.js";
import { MiningJobRegistry } from "../node/mining-job-contract.js";
import { MiningP2PService } from "../node/mining-p2p-service.js";
import { createHttpServer } from "../node/chain-node.js";
import { createTlsIdentity, peerRequest } from "../node/tls.js";
import { createNodeIdentity } from "../node/identity.js";
import { signWorkMessage } from "../node/p2p-mining-messages.js";

const chainId = "snn-mining-https-test";
const genesisHash = "ab".repeat(32);
const target = 1n << 250n;
const config = { chainId, powTarget: target.toString(16), powRetargetWindow: 0 };
const parent = buildBlock({ height: 7, timestamp: 1_700_000_000_000, prevHash: "11".repeat(32), txs: [], evidence: [] });
const block = buildBlock({ height: parent.height + 1, timestamp: parent.timestamp + 1_000, prevHash: parent.hash, txs: [], evidence: [] });

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function makeNode({ authenticatedPeerCertificates, authenticatedPeers = new Map(), pins, selfNodeId = "proposer-node" }) {
  const peer = new MiningP2PService({
    registry: new MiningJobRegistry(),
    chainId,
    genesisHash,
    selfNodeId,
  });
  return {
    guard: null,
    pins,
    genesis: config,
    tip: parent,
    blocks: [parent, block],
    miningP2PService: peer,
    miningAbortController: new AbortController(),
    authenticatedPeerCertificates,
    authenticatedPeers,
    run: (fn) => fn(),
  };
}

test("a peer node solves announced work over pinned mutual TLS", async () => {
  const serverTls = createTlsIdentity("snn-mining-https-server");
  const clientTls = createTlsIdentity("snn-mining-https-client");
  const authenticatedPeerCertificates = new Map([[clientTls.fingerprint, "proposer-node"]]);
  const proposerIdentity = await createNodeIdentity();
  const authenticatedPeers = new Map([["proposer-node", { publicKey: proposerIdentity.publicKey, at: Date.now() }]]);
  const node = makeNode({ authenticatedPeerCertificates, authenticatedPeers, pins: new Set([clientTls.fingerprint]) });
  const server = createHttpServer(node, { key: serverTls.key, cert: serverTls.cert });
  const port = await listen(server);
  try {
    const pins = new Set([serverTls.fingerprint]);
    const proposer = new MiningP2PService({
      registry: new MiningJobRegistry(),
      chainId,
      genesisHash,
      selfNodeId: "proposer-node",
      signMessage: (message) => signWorkMessage(message, proposerIdentity.privateKeyDer),
      send: async (url, path, body) => {
        const response = await peerRequest({
          url,
          method: "POST",
          path,
          body,
          pins,
          identity: clientTls,
          timeoutMs: 3_000,
        });
        assert.equal(response.status, 200);
        return response.body;
      },
    });
    const completed = await proposer.mineWithPeers({
      config,
      parent,
      block,
      chain: [parent, block],
      peers: [{ peerId: "proposer-node", url: `https://127.0.0.1:${port}` }],
      timeoutMs: 3_000,
    });
    assert.equal(typeof completed.work.nonce, "number");
    assert.equal(completed.work.target, target.toString(16));
    assert.equal(completed.merkleRoot, block.merkleRoot);
    proposer.close();
  } finally {
    await close(server);
  }
});

test("a client without a bound certificate is refused before any work is solved", async () => {
  const serverTls = createTlsIdentity("snn-mining-https-server2");
  const stranger = createTlsIdentity("snn-mining-https-stranger");
  const node = makeNode({ authenticatedPeerCertificates: new Map(), pins: new Set([stranger.fingerprint]) });
  const server = createHttpServer(node, { key: serverTls.key, cert: serverTls.cert });
  const port = await listen(server);
  try {
    const response = await peerRequest({
      url: `https://127.0.0.1:${port}`,
      method: "POST",
      path: "/mining/work",
      body: { message: null },
      pins: new Set([serverTls.fingerprint]),
      identity: stranger,
      timeoutMs: 3_000,
    });
    assert.equal(response.status, 403);
    assert.equal(response.body.code, "MINING_PEER_UNKNOWN");
  } finally {
    await close(server);
  }
});

test("mining routes are absent when peer mining is off", async () => {
  const serverTls = createTlsIdentity("snn-mining-https-server3");
  const clientTls = createTlsIdentity("snn-mining-https-client3");
  const node = makeNode({ authenticatedPeerCertificates: new Map(), pins: new Set([clientTls.fingerprint]) });
  node.miningP2PService = null;
  const server = createHttpServer(node, { key: serverTls.key, cert: serverTls.cert });
  const port = await listen(server);
  try {
    const response = await peerRequest({
      url: `https://127.0.0.1:${port}`,
      method: "GET",
      path: "/mining/status",
      pins: new Set([serverTls.fingerprint]),
      identity: clientTls,
      timeoutMs: 3_000,
    });
    assert.equal(response.status, 404);
    assert.equal(response.body.code, "MINING_OFF");
  } finally {
    await close(server);
  }
});
