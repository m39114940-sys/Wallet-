import { test } from "node:test";
import assert from "node:assert/strict";
import { Handshake } from "../node/handshake.js";
import { createHttpServer } from "../node/node.js";
import { createTlsIdentity, peerRequest } from "../node/tls.js";
import { createNodeIdentity, signHello } from "../node/identity.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { StorageLock } from "../node/storage-lock.js";
import { DurableAdmissionReplayLedger } from "../node/durable-admission-replay-ledger.js";
import { encodeAdmissionJsonPayload } from "../node/p2p-admission-payload.js";
import { solveAdmissionChallenge } from "../node/p2p-admission-solver.js";

const CHAIN = "snn-handshake-test";

function admissionStorage() {
  const dir = mkdtempSync(join(tmpdir(), "snn-handshake-admission-"));
  const storageLock = new StorageLock(dir);
  storageLock.acquire();
  const ledger = new DurableAdmissionReplayLedger(join(dir, "replay.log"), { storageLock });
  return {
    secret: randomBytes(32),
    ledger,
    close() {
      ledger.close();
      storageLock.release();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function submitAdmittedHello({ url, pins, tlsIdentity, identity, verifierId, chainId = CHAIN }) {
  const challenge = await peerRequest({ url, path: "/challenge", pins, identity: tlsIdentity });
  const signature = await signHello(identity, { chainId, verifierId, nonce: challenge.body.nonce });
  const payload = encodeAdmissionJsonPayload({
    nodeId: identity.nodeId, publicKey: identity.publicKey,
    nonce: challenge.body.nonce, signature,
  });
  const issued = await peerRequest({
    url, method: "POST", path: "/admission/challenge",
    body: { purpose: "p2p-hello-v1", payloadDigest: payload.payloadDigest },
    pins, identity: tlsIdentity,
  });
  if (issued.status !== 200) return issued;
  const proof = await solveAdmissionChallenge(issued.body);
  return peerRequest({
    url, method: "POST", path: "/hello", rawBody: payload.bodyText,
    headers: {
      "x-snn-admission-challenge": Buffer.from(JSON.stringify(issued.body), "utf8").toString("base64url"),
      "x-snn-admission-solution": proof.solutionNonce,
    },
    pins, identity: tlsIdentity,
  });
}



test("HTTP hello admission rejects reuse of the same durable challenge proof", async () => {
  const verifier = await createNodeIdentity();
  const client = await createNodeIdentity();
  const admission = admissionStorage();
  const node = {
    nodeIdentity: verifier,
    genesis: { chainId: CHAIN },
    initialized: true,
    admissionSecret: admission.secret,
    admissionReplayLedger: admission.ledger,
    handshake: new Handshake({ chainId: CHAIN, verifierId: verifier.nodeId }),
    authenticatedPeers: new Map(),
    authenticatedPeerCertificates: new Map(),
  };
  const server = createHttpServer(node);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const identityChallenge = node.handshake.challenge();
    const signature = await signHello(client, {
      chainId: CHAIN, verifierId: verifier.nodeId, nonce: identityChallenge.nonce,
    });
    const payload = encodeAdmissionJsonPayload({
      nodeId: client.nodeId, publicKey: client.publicKey,
      nonce: identityChallenge.nonce, signature,
    });
    const issuedResponse = await fetch(`${url}/admission/challenge`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ purpose: "p2p-hello-v1", payloadDigest: payload.payloadDigest }),
    });
    assert.equal(issuedResponse.status, 200);
    const issued = await issuedResponse.json();
    const proof = await solveAdmissionChallenge(issued);
    const headers = {
      "content-type": "application/json",
      "x-snn-admission-challenge": Buffer.from(JSON.stringify(issued), "utf8").toString("base64url"),
      "x-snn-admission-solution": proof.solutionNonce,
    };
    const first = await fetch(`${url}/hello`, { method: "POST", headers, body: payload.bodyText });
    assert.equal(first.status, 200);
    const replay = await fetch(`${url}/hello`, { method: "POST", headers, body: payload.bodyText });
    assert.equal(replay.status, 400);
    assert.equal((await replay.json()).code, "ADMISSION_REPLAY_DETECTED");
    assert.equal(admission.ledger.size, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    admission.close();
  }
});

test("concurrent hello submissions cannot consume one admission proof more than once", async () => {
  const verifier = await createNodeIdentity();
  const client = await createNodeIdentity();
  const admission = admissionStorage();
  const node = {
    nodeIdentity: verifier,
    genesis: { chainId: CHAIN },
    initialized: true,
    admissionSecret: admission.secret,
    admissionReplayLedger: admission.ledger,
    handshake: new Handshake({ chainId: CHAIN, verifierId: verifier.nodeId }),
    authenticatedPeers: new Map(),
    authenticatedPeerCertificates: new Map(),
  };
  const server = createHttpServer(node);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const identityChallenge = node.handshake.challenge();
    const signature = await signHello(client, {
      chainId: CHAIN, verifierId: verifier.nodeId, nonce: identityChallenge.nonce,
    });
    const payload = encodeAdmissionJsonPayload({
      nodeId: client.nodeId, publicKey: client.publicKey,
      nonce: identityChallenge.nonce, signature,
    });
    const issuedResponse = await fetch(`${url}/admission/challenge`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ purpose: "p2p-hello-v1", payloadDigest: payload.payloadDigest }),
    });
    assert.equal(issuedResponse.status, 200);
    const issued = await issuedResponse.json();
    const proof = await solveAdmissionChallenge(issued);
    const headers = {
      "content-type": "application/json",
      "x-snn-admission-challenge": Buffer.from(JSON.stringify(issued), "utf8").toString("base64url"),
      "x-snn-admission-solution": proof.solutionNonce,
    };
    const responses = await Promise.all([
      fetch(`${url}/hello`, { method: "POST", headers, body: payload.bodyText }),
      fetch(`${url}/hello`, { method: "POST", headers, body: payload.bodyText }),
    ]);
    const statuses = responses.map((response) => response.status).sort();
    assert.deepEqual(statuses, [200, 400]);
    const rejected = responses.find((response) => response.status === 400);
    assert.equal((await rejected.json()).code, "ADMISSION_REPLAY_DETECTED");
    assert.equal(admission.ledger.size, 1);
    assert.equal(node.authenticatedPeers.size, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    admission.close();
  }
});

test("hello verifies and consumes admission proof before parsing JSON", async () => {
  const verifier = await createNodeIdentity();
  const admission = admissionStorage();
  const node = {
    nodeIdentity: verifier,
    genesis: { chainId: CHAIN },
    initialized: true,
    admissionSecret: admission.secret,
    admissionReplayLedger: admission.ledger,
    handshake: new Handshake({ chainId: CHAIN, verifierId: verifier.nodeId }),
    authenticatedPeers: new Map(),
    authenticatedPeerCertificates: new Map(),
  };
  const server = createHttpServer(node);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const malformedRawBody = "{not-json";
    const payloadDigest = createHash("sha256").update(malformedRawBody, "utf8").digest("hex");
    const issuedResponse = await fetch(`${url}/admission/challenge`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ purpose: "p2p-hello-v1", payloadDigest }),
    });
    assert.equal(issuedResponse.status, 200);
    const issued = await issuedResponse.json();
    const proof = await solveAdmissionChallenge(issued);
    const response = await fetch(`${url}/hello`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-snn-admission-challenge": Buffer.from(JSON.stringify(issued), "utf8").toString("base64url"),
        "x-snn-admission-solution": proof.solutionNonce,
      },
      body: malformedRawBody,
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, "BAD_JSON");
    assert.equal(admission.ledger.size, 1,
      "the valid scoped proof is durably consumed before malformed JSON reaches the parser");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    admission.close();
  }
});

test("identity endpoint advertises the mandatory P2P admission protocol version", async () => {
  const identity = await createNodeIdentity();
  const node = { nodeIdentity: identity, genesis: { chainId: CHAIN } };
  const server = createHttpServer(node);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/identity`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body.admission, {
      version: 1, required: true, purpose: "p2p-hello-v1",
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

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
  const admission = admissionStorage();
  const node = {
    nodeIdentity: { nodeId: verifierId },
    handshake,
    authenticatedPeers: peers,
    admissionSecret: admission.secret,
    admissionReplayLedger: admission.ledger,
    genesis: { chainId: CHAIN },
    initialized: true,
  };
  const server = createHttpServer(node);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}`;
    const { nonce } = handshake.challenge();
    const signature = await signHello(identity, { chainId: CHAIN, verifierId, nonce });
    const payload = encodeAdmissionJsonPayload({ nodeId: identity.nodeId, publicKey: identity.publicKey, nonce, signature });
    const issuedResponse = await fetch(`${url}/admission/challenge`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ purpose: "p2p-hello-v1", payloadDigest: payload.payloadDigest }),
    });
    const issued = await issuedResponse.json();
    const proof = await solveAdmissionChallenge(issued);
    const response = await fetch(`${url}/hello`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-snn-admission-challenge": Buffer.from(JSON.stringify(issued), "utf8").toString("base64url"),
        "x-snn-admission-solution": proof.solutionNonce,
      },
      body: payload.bodyText,
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, "AUTHENTICATED_PEER_LIMIT");
    assert.equal(peers.size, 1000);
    assert.ok(peers.has("peer-0"), "the oldest authenticated peer remains registered");
    assert.equal(peers.has(identity.nodeId), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    admission.close();
  }
});

test("one pinned TLS certificate cannot register multiple node identities", async () => {
  const serverTls = createTlsIdentity("snn-hello-server");
  const clientTls = createTlsIdentity("snn-hello-client");
  const admission = admissionStorage();
  const nodeIdentity = await createNodeIdentity();
  const node = {
    nodeIdentity,
    genesis: { chainId: CHAIN },
    initialized: true,
    admissionSecret: admission.secret,
    admissionReplayLedger: admission.ledger,
    handshake: new Handshake({ chainId: CHAIN, verifierId: nodeIdentity.nodeId }),
    authenticatedPeers: new Map(),
    authenticatedPeerCertificates: new Map(),
    pins: new Set([clientTls.fingerprint]),
  };
  const server = createHttpServer(node, { key: serverTls.key, cert: serverTls.cert });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `https://127.0.0.1:${server.address().port}`;
  const serverPins = new Set([serverTls.fingerprint]);
  const verifierId = nodeIdentity.nodeId;
  const hello = (identity) => submitAdmittedHello({ url, pins: serverPins, tlsIdentity: clientTls, identity, verifierId });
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
    admission.close();
  }
});
