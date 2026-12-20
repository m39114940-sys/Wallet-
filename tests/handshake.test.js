import { test } from "node:test";
import assert from "node:assert/strict";
import { Handshake } from "../node/handshake.js";
import { createHttpServer } from "../node/node.js";
import { createTlsIdentity, peerRequest } from "../node/tls.js";
import { createNodeIdentity, signHello } from "../node/identity.js";

const CHAIN = "snn-handshake-test";

test("challenge storage is bounded and refuses capacity exhaustion without evicting live nonces", () => {
  let now = 10_000;
  let n = 0;
  const handshake = new Handshake({
    chainId: CHAIN,
    verifierId: "v".repeat(64),
    ttlMs: 100,
    maxPending: 2,
    now: () => now,
    random: () => (++n).toString(16).padStart(64, "0"),
  });
  const a = handshake.challenge().nonce;
  const b = handshake.challenge().nonce;
  assert.equal(handshake.pending.size, 2);
  assert.throws(() => handshake.challenge(), { code: "CHALLENGE_LIMIT" });
  assert.ok(handshake.pending.has(a));
  assert.ok(handshake.pending.has(b));
  now += 101;
  const c = handshake.challenge().nonce;
  assert.equal(handshake.pending.size, 1);
  assert.ok(handshake.pending.has(c));
});

test("expired challenges are pruned from the oldest prefix even after wall-clock rollback", () => {
  let now = 1000;
  let n = 0;
  const handshake = new Handshake({
    chainId: CHAIN,
    verifierId: "v".repeat(64),
    ttlMs: 50,
    maxPending: 2,
    now: () => now,
    random: () => (++n).toString(16).padStart(64, "0"),
  });
  const first = handshake.challenge().nonce;
  now = 900; // rollback must not make later expiries appear before earlier ones
  const second = handshake.challenge().nonce;
  assert.equal(handshake.pending.size, 2);
  now = 1051;
  handshake.prune();
  assert.equal(handshake.pending.size, 0);
  assert.equal(handshake.pending.has(first), false);
  assert.equal(handshake.pending.has(second), false);
});

test("challenge nonce collisions cannot overwrite an outstanding challenge", () => {
  const nonce = "a".repeat(64);
  const handshake = new Handshake({
    chainId: CHAIN,
    verifierId: "v".repeat(64),
    random: () => nonce,
  });
  handshake.challenge();
  assert.throws(() => handshake.challenge(), { code: "BAD_NONCE_GENERATOR" });
  assert.equal(handshake.pending.size, 1);
});

test("invalid challenge capacity and lifetime are rejected at construction", () => {
  assert.throws(() => new Handshake({ chainId: CHAIN, verifierId: "v", maxPending: 0 }), TypeError);
  assert.throws(() => new Handshake({ chainId: CHAIN, verifierId: "v", ttlMs: -1 }), TypeError);
});

test("a valid challenge proof authenticates and consumes the nonce exactly once", async () => {
  const verifier = new Handshake({ chainId: CHAIN, verifierId: "v".repeat(64) });
  const identity = await createNodeIdentity();
  const { nonce } = verifier.challenge();
  const signature = await signHello(identity, { chainId: CHAIN, verifierId: "v".repeat(64), nonce });
  const proof = { nodeId: identity.nodeId, publicKey: identity.publicKey, nonce, signature };
  assert.deepEqual(await verifier.verify(proof), { nodeId: identity.nodeId, publicKey: identity.publicKey });
  await assert.rejects(verifier.verify(proof), { code: "NONCE_UNKNOWN" });
});

test("a full authenticated-peer table rejects new identities without evicting existing peers", async () => {
  const verifierId = "v".repeat(64);
  const identity = await createNodeIdentity();
  const handshake = new Handshake({ chainId: CHAIN, verifierId });
  const peers = new Map(Array.from({ length: 1000 }, (_, i) => [`peer-${i}`, { publicKey: "p".repeat(64), at: i }]));
  const node = {
    nodeIdentity: { nodeId: verifierId },
    handshake,
    authenticatedPeers: peers,
  };
  const server = createHttpServer(node);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { nonce } = handshake.challenge();
    const signature = await signHello(identity, { chainId: CHAIN, verifierId, nonce });
    const response = await fetch(`http://127.0.0.1:${server.address().port}/hello`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nodeId: identity.nodeId, publicKey: identity.publicKey, nonce, signature }),
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, "AUTHENTICATED_PEER_LIMIT");
    assert.equal(peers.size, 1000);
    assert.ok(peers.has("peer-0"), "the oldest authenticated peer remains registered");
    assert.equal(peers.has(identity.nodeId), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("one pinned TLS certificate cannot register multiple node identities", async () => {
  const verifierId = "w".repeat(64);
  const serverTls = createTlsIdentity("snn-hello-server");
  const clientTls = createTlsIdentity("snn-hello-client");
  const node = {
    nodeIdentity: { nodeId: verifierId },
    handshake: new Handshake({ chainId: CHAIN, verifierId }),
    authenticatedPeers: new Map(),
    authenticatedPeerCertificates: new Map(),
    pins: new Set([clientTls.fingerprint]),
  };
  const server = createHttpServer(node, { key: serverTls.key, cert: serverTls.cert });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `https://127.0.0.1:${server.address().port}`;
  const serverPins = new Set([serverTls.fingerprint]);
  const hello = async (identity) => {
    const challenge = await peerRequest({ url, path: "/challenge", pins: serverPins, identity: clientTls });
    const signature = await signHello(identity, { chainId: CHAIN, verifierId, nonce: challenge.body.nonce });
    return peerRequest({
      url, method: "POST", path: "/hello",
      body: { nodeId: identity.nodeId, publicKey: identity.publicKey, nonce: challenge.body.nonce, signature },
      pins: serverPins, identity: clientTls,
    });
  };
  try {
    const first = await createNodeIdentity();
    const accepted = await hello(first);
    assert.equal(accepted.status, 200);
    const second = await createNodeIdentity();
    const rejected = await hello(second);
    assert.equal(rejected.status, 400);
    assert.equal(rejected.body.code, "PEER_IDENTITY_CONFLICT");
    assert.equal(node.authenticatedPeers.size, 1);
    assert.ok(node.authenticatedPeers.has(first.nodeId));
    assert.equal(node.authenticatedPeers.has(second.nodeId), false);
    assert.equal(node.authenticatedPeerCertificates.get(clientTls.fingerprint), first.nodeId);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("reverse proof endpoint refuses callers not previously authenticated over the same pinned TLS identity", async () => {
  const serverId = await createNodeIdentity();
  const serverTls = createTlsIdentity("snn-reverse-proof-server");
  const clientTls = createTlsIdentity("snn-reverse-proof-client");
  const node = {
    genesis: { chainId: CHAIN },
    nodeIdentity: serverId,
    handshake: new Handshake({ chainId: CHAIN, verifierId: serverId.nodeId }),
    authenticatedPeers: new Map(),
    authenticatedPeerCertificates: new Map(),
    pins: new Set([clientTls.fingerprint]),
  };
  const server = createHttpServer(node, { key: serverTls.key, cert: serverTls.cert });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const response = await peerRequest({
      url: `https://127.0.0.1:${server.address().port}`,
      method: "POST",
      path: "/prove",
      body: { verifierId: "ab".repeat(32), nonce: "cd".repeat(32) },
      pins: new Set([serverTls.fingerprint]),
      identity: clientTls,
    });
    assert.equal(response.status, 400);
    assert.equal(response.body.code, "PEER_NOT_AUTHENTICATED");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
