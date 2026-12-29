import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode, createHttpServer } from "../../node/chain-node.js";
import { createGenesisConfig } from "../../chain/core.js";
import { DEFAULT_STAKE, generateValidatorKey } from "../../node/tools.js";
import { signText } from "../../chain/crypto.js";
import { ownerConsensusMessage } from "../../node/owner-key-consensus.js";

function cleanup(dir) { try { rmSync(dir, { recursive: true, force: true }); } catch {} }

async function makeNode(ownerKeys, threshold = 2) {
  const dir = mkdtempSync(join(tmpdir(), "snn-owner-http-"));
  const validator = await generateValidatorKey();
  const genesis = createGenesisConfig({
    chainId: "snn-owner-http",
    timestamp: Date.now(),
    allocations: [],
    validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }],
    maxShareBps: 10000,
  });
  const node = new ChainNode({
    dataDir: dir,
    genesis,
    validator,
    ownerKeys,
    ownerThreshold: threshold,
    ownerEnabled: true,
  });
  await node.init();
  return { dir, node };
}

async function post(url, path, body) {
  return fetch(`${url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function json(res) {
  const text = await res.text();
  try { return JSON.parse(text); } catch { return { raw: text }; }
}

test("owner HTTP: no signature is rejected and changes nothing", async () => {
  const keys = [];
  for (let i = 0; i < 3; i++) keys.push({ ...(await generateValidatorKey()), id: null });
  keys.forEach((k) => { k.id = k.publicKey; });
  const ownerKeys = keys.map((k) => ({ id: k.id, publicKey: k.publicKey }));
  const { dir, node } = await makeNode(ownerKeys, 2);
  const server = createHttpServer(node);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const hash = "a".repeat(64);
    const beforeHeight = node.stage5.finality.finalizedHeight;
    const beforeCounter = node.ownerReplayGuard.counter;
    const res = await post(url, "/owner/checkpoint", {
      height: 1, hash, round: 0, power: 1, total: 1,
      certificate: [{ validator: "v", signature: "0".repeat(128) }],
      timestamp: Date.now(),
      chainId: "snn-owner-http",
      ownerSignatures: [],
    });
    const body = await json(res);
    assert.equal(body.code, "OWNER_THRESHOLD_NOT_MET");
    assert.equal(node.stage5.finality.finalizedHeight, beforeHeight);
    assert.equal(node.ownerReplayGuard.counter, beforeCounter);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    node.stop();
    cleanup(dir);
  }
});

test("owner HTTP: one of three signatures is below threshold", async () => {
  const keys = [];
  for (let i = 0; i < 3; i++) keys.push({ ...(await generateValidatorKey()) });
  keys.forEach((k) => { k.id = k.publicKey; });
  const ownerKeys = keys.map((k) => ({ id: k.id, publicKey: k.publicKey }));
  const { dir, node } = await makeNode(ownerKeys, 3);
  const server = createHttpServer(node);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const hash = "b".repeat(64);
    const sigs = [{ keyId: keys[0].id, signerId: keys[0].id, signature: await signText(keys[0].privateKeyDer, ownerConsensusMessage({ operationType: "CHECKPOINT", chainId: "snn-owner-http", height: 2, blockHash: hash })) }];
    const beforeHeight = node.stage5.finality.finalizedHeight;
    const beforeCounter = node.ownerReplayGuard.counter;
    const res = await post(url, "/owner/checkpoint", {
      height: 2, hash, round: 0, power: 1, total: 1,
      certificate: [{ validator: "v", signature: "0".repeat(128) }],
      timestamp: Date.now(),
      chainId: "snn-owner-http",
      ownerSignatures: sigs,
    });
    const body = await json(res);
    assert.equal(body.code, "OWNER_THRESHOLD_NOT_MET");
    assert.equal(node.stage5.finality.finalizedHeight, beforeHeight);
    assert.equal(node.ownerReplayGuard.counter, beforeCounter);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    node.stop();
    cleanup(dir);
  }
});

test("owner HTTP: two valid signatures are accepted", async () => {
  const keys = [];
  for (let i = 0; i < 3; i++) keys.push({ ...(await generateValidatorKey()) });
  keys.forEach((k) => { k.id = k.publicKey; });
  const ownerKeys = keys.map((k) => ({ id: k.id, publicKey: k.publicKey }));
  const { dir, node } = await makeNode(ownerKeys, 2);
  const server = createHttpServer(node);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const hash = "c".repeat(64);
    const sigs = [];
    for (let i = 0; i < 2; i++) {
      sigs.push({ keyId: keys[i].id, signerId: keys[i].id, signature: await signText(keys[i].privateKeyDer, ownerConsensusMessage({ operationType: "CHECKPOINT", chainId: "snn-owner-http", height: 1, blockHash: hash })) });
    }
    const res = await post(url, "/owner/checkpoint", {
      height: 1, hash, round: 0, power: 1, total: 1,
      certificate: [{ validator: "v", signature: "0".repeat(128) }],
      timestamp: Date.now(),
      chainId: "snn-owner-http",
      ownerSignatures: sigs,
    });
    const body = await json(res);
    assert.equal(res.status, 200);
    assert.equal(body.height, 1);
    assert.equal(node.stage5.finality.finalizedHeight, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    node.stop();
    cleanup(dir);
  }
});

test("owner HTTP: replay is rejected and counter unchanged", async () => {
  const keys = [];
  for (let i = 0; i < 2; i++) keys.push({ ...(await generateValidatorKey()) });
  keys.forEach((k) => { k.id = k.publicKey; });
  const ownerKeys = keys.map((k) => ({ id: k.id, publicKey: k.publicKey }));
  const { dir, node } = await makeNode(ownerKeys, 2);
  const server = createHttpServer(node);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const hash = "d".repeat(64);
    const sigs = [];
    for (const k of keys) {
      sigs.push({ keyId: k.id, signerId: k.id, signature: await signText(k.privateKeyDer, ownerConsensusMessage({ operationType: "CONSENSUS_CHANGE", chainId: "snn-owner-http", height: 4, blockHash: hash })) });
    }
    const first = await post(url, "/owner/consensus-change", {
      height: 4, hash, round: 0, power: 1, total: 1,
      certificate: [{ validator: "v", signature: "0".repeat(128) }],
      timestamp: Date.now(),
      chainId: "snn-owner-http",
      ownerOperationType: "CONSENSUS_CHANGE",
      ownerSignatures: sigs,
    });
    assert.equal(first.status, 200);
    const beforeCounter = node.ownerReplayGuard.counter;
    const beforeHeight = node.stage5.finality.finalizedHeight;
    const replay = await post(url, "/owner/consensus-change", {
      height: 4, hash, round: 0, power: 1, total: 1,
      certificate: [{ validator: "v", signature: "0".repeat(128) }],
      timestamp: Date.now(),
      chainId: "snn-owner-http",
      ownerOperationType: "CONSENSUS_CHANGE",
      ownerSignatures: sigs,
    });
    const body = await json(replay);
    assert.equal(body.code, "OWNER_REPLAY_DETECTED");
    assert.equal(node.ownerReplayGuard.counter, beforeCounter);
    assert.equal(node.stage5.finality.finalizedHeight, beforeHeight);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    node.stop();
    cleanup(dir);
  }
});

test("owner HTTP: revoked key is rejected", async () => {
  const keys = [];
  for (let i = 0; i < 2; i++) keys.push({ ...(await generateValidatorKey()) });
  keys.forEach((k) => { k.id = k.publicKey; });
  const ownerKeys = keys.map((k) => ({ id: k.id, publicKey: k.publicKey }));
  const { dir, node } = await makeNode(ownerKeys, 2);
  node.ownerRegistry.revokeKey(keys[0].id);
  const server = createHttpServer(node);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const hash = "e".repeat(64);
    const sigs = [];
    for (const k of keys) {
      sigs.push({ keyId: k.id, signerId: k.id, signature: await signText(k.privateKeyDer, ownerConsensusMessage({ operationType: "CHECKPOINT", chainId: "snn-owner-http", height: 5, blockHash: hash })) });
    }
    const beforeCounter = node.ownerReplayGuard.counter;
    const beforeHeight = node.stage5.finality.finalizedHeight;
    const res = await post(url, "/owner/checkpoint", {
      height: 5, hash, round: 0, power: 1, total: 1,
      certificate: [{ validator: "v", signature: "0".repeat(128) }],
      timestamp: Date.now(),
      chainId: "snn-owner-http",
      ownerSignatures: sigs,
    });
    const body = await json(res);
    assert.equal(body.code, "OWNER_KEY_REVOKED");
    assert.equal(node.ownerReplayGuard.counter, beforeCounter);
    assert.equal(node.stage5.finality.finalizedHeight, beforeHeight);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    node.stop();
    cleanup(dir);
  }
});

test("owner HTTP: expired key is rejected", async () => {
  const keys = [];
  for (let i = 0; i < 2; i++) keys.push({ ...(await generateValidatorKey()) });
  keys.forEach((k) => { k.id = k.publicKey; });
  const ownerKeys = [
    { id: keys[0].id, publicKey: keys[0].publicKey, validUntil: Date.now() - 1000 },
    { id: keys[1].id, publicKey: keys[1].publicKey },
  ];
  const { dir, node } = await makeNode(ownerKeys, 2);
  const server = createHttpServer(node);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const hash = "f".repeat(64);
    const sigs = [];
    for (const k of keys) {
      sigs.push({ keyId: k.id, signerId: k.id, signature: await signText(k.privateKeyDer, ownerConsensusMessage({ operationType: "CHECKPOINT", chainId: "snn-owner-http", height: 7, blockHash: hash })) });
    }
    const beforeCounter = node.ownerReplayGuard.counter;
    const beforeHeight = node.stage5.finality.finalizedHeight;
    const res = await post(url, "/owner/checkpoint", {
      height: 7, hash, round: 0, power: 1, total: 1,
      certificate: [{ validator: "v", signature: "0".repeat(128) }],
      timestamp: Date.now(),
      chainId: "snn-owner-http",
      ownerSignatures: sigs,
    });
    const body = await json(res);
    assert.equal(body.code, "OWNER_KEY_EXPIRED");
    assert.equal(node.ownerReplayGuard.counter, beforeCounter);
    assert.equal(node.stage5.finality.finalizedHeight, beforeHeight);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    node.stop();
    cleanup(dir);
  }
});

test("owner HTTP: wrong domain is rejected", async () => {
  const keys = [];
  for (let i = 0; i < 2; i++) keys.push({ ...(await generateValidatorKey()) });
  keys.forEach((k) => { k.id = k.publicKey; });
  const ownerKeys = keys.map((k) => ({ id: k.id, publicKey: k.publicKey }));
  const { dir, node } = await makeNode(ownerKeys, 2);
  const server = createHttpServer(node);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const hash = "9".repeat(64);
    const sigs = [];
    for (const k of keys) {
      sigs.push({ keyId: k.id, signerId: k.id, signature: await signText(k.privateKeyDer, ownerConsensusMessage({ operationType: "BLOCK", chainId: "snn-owner-http", height: 6, blockHash: hash })) });
    }
    const beforeCounter = node.ownerReplayGuard.counter;
    const beforeHeight = node.stage5.finality.finalizedHeight;
    const res = await post(url, "/owner/checkpoint", {
      height: 6, hash, round: 0, power: 1, total: 1,
      certificate: [{ validator: "v", signature: "0".repeat(128) }],
      timestamp: Date.now(),
      chainId: "snn-owner-http",
      ownerSignatures: sigs,
    });
    const body = await json(res);
    assert.equal(body.code, "OWNER_SIGNATURE_INVALID");
    assert.equal(node.ownerReplayGuard.counter, beforeCounter);
    assert.equal(node.stage5.finality.finalizedHeight, beforeHeight);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    node.stop();
    cleanup(dir);
  }
});

test("owner HTTP: malformed body and bad signature are rejected", async () => {
  const keys = [];
  for (let i = 0; i < 2; i++) keys.push({ ...(await generateValidatorKey()) });
  keys.forEach((k) => { k.id = k.publicKey; });
  const ownerKeys = keys.map((k) => ({ id: k.id, publicKey: k.publicKey }));
  const { dir, node } = await makeNode(ownerKeys, 2);
  const server = createHttpServer(node);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const beforeCounter = node.ownerReplayGuard.counter;
    const beforeHeight = node.stage5.finality.finalizedHeight;
    // invalid JSON
    const raw = await fetch(`${url}/owner/checkpoint`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    const rawBody = await json(raw);
    assert.equal(rawBody.code, "BAD_JSON");
    // missing fields with syntactically valid signature shape
    const hash = "1".repeat(64);
    const missing = await post(url, "/owner/checkpoint", {
      chainId: "snn-owner-http",
      timestamp: Date.now(),
      ownerSignatures: [{ keyId: keys[0].id, signerId: keys[0].id, signature: "0".repeat(128) }],
    });
    const missingBody = await json(missing);
    assert.ok(["OWNER_HEIGHT_INVALID", "OWNER_HASH_INVALID", "OWNER_INPUT_INVALID", "OWNER_SIGNATURE_INVALID"].includes(missingBody.code), missingBody.code);
    // bad base64/hex signature
    const badSig = await post(url, "/owner/checkpoint", {
      height: 8, hash, round: 0, power: 1, total: 1,
      certificate: [{ validator: "v", signature: "0".repeat(128) }],
      timestamp: Date.now(),
      chainId: "snn-owner-http",
      ownerSignatures: [{ keyId: keys[0].id, signerId: keys[0].id, signature: "zz" + "0".repeat(126) }],
    });
    const badSigBody = await json(badSig);
    assert.equal(badSigBody.code, "OWNER_SIGNATURE_INVALID");
    assert.equal(node.ownerReplayGuard.counter, beforeCounter);
    assert.equal(node.stage5.finality.finalizedHeight, beforeHeight);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    node.stop();
    cleanup(dir);
  }
});

test("owner HTTP: commitment and consensus-change endpoints reject no signature", async () => {
  const keys = [];
  for (let i = 0; i < 2; i++) keys.push({ ...(await generateValidatorKey()) });
  keys.forEach((k) => { k.id = k.publicKey; });
  const ownerKeys = keys.map((k) => ({ id: k.id, publicKey: k.publicKey }));
  const { dir, node } = await makeNode(ownerKeys, 2);
  const server = createHttpServer(node);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const path of ["/owner/commitment", "/owner/consensus-change"]) {
      const res = await post(url, path, {
        height: 9, hash: "2".repeat(64), round: 0, power: 1, total: 1,
        certificate: [{ validator: "v", signature: "0".repeat(128) }],
      timestamp: Date.now(),
        chainId: "snn-owner-http",
        ownerSignatures: [],
      });
      const body = await json(res);
      assert.equal(body.code, "OWNER_THRESHOLD_NOT_MET", path);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    node.stop();
    cleanup(dir);
  }
});
