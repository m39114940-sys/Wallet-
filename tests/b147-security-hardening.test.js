import { test } from "node:test";
import assert from "node:assert/strict";
import { MIN_PASSPHRASE_LENGTH, MAX_PASSPHRASE_LENGTH, validatePassphrase, checkPassphrase } from "../js/passphrase-policy.js";
import { createKeystore } from "../js/keystore.js";
import { redact } from "../js/redact.js";
import { WalletNetworkAdapter } from "../node/wallet-network-adapter.js";
import { HybridPeerTransport } from "../node/hybrid-mining-transport.js";
import { PeerReputationLedger } from "../node/peer-reputation.js";

test("B147 passphrase policy bounds", () => {
  assert.equal(MIN_PASSPHRASE_LENGTH, 10);
  assert.equal(MAX_PASSPHRASE_LENGTH, 256);
  assert.equal(validatePassphrase("a".repeat(10)), true);
  assert.equal(validatePassphrase("short"), false);
  assert.throws(() => checkPassphrase("short"), (e) => e.code === "PASSPHRASE_TOO_SHORT");
});

test("B147 keystore rejects short passphrase", async () => {
  await assert.rejects(() => createKeystore("short", 100000), (e) => /passphrase/i.test(e?.message ?? "") || e?.code === "PASSPHRASE_TOO_SHORT");
});

test("B147 redact removes secret", () => {
  const out = redact("error: secret hunter2 leaked", "hunter2");
  assert.ok(!out.includes("hunter2"));
});

const threeNodes = ["http://a.local:8080", "http://b.local:8080", "http://c.local:8080"];
// Each node reports a different chain head, so a multi-node check must see a conflict.
const statusFetch = async (url) => {
  const text = String(url);
  const host = (text.match(/^https?:\/\/([a-c])\./) ?? [])[1] ?? "a";
  return {
    ok: true,
    status: 200,
    json: async () => (text.includes("/status")
      ? { chainId: "c", feeUnits: 1, height: 7, tipHash: `tip-${host}` }
      : { balance: 5 }),
  };
};

test("B147 wallet adapter refuses unverified state when three nodes are configured", async () => {
  const a = new WalletNetworkAdapter({ fetchImpl: statusFetch, nodes: threeNodes });
  await a.connect(threeNodes[0]);
  assert.equal(a.allowSingle, false);
  await assert.rejects(() => a.fetchAccount("addr"), (e) => e.code === "MULTINODE_VERIFICATION_REQUIRED");
});

test("B147 wallet adapter refuses to broadcast unverified state when three nodes are configured", async () => {
  const a = new WalletNetworkAdapter({ fetchImpl: statusFetch, nodes: threeNodes });
  await a.connect(threeNodes[0]);
  await assert.rejects(() => a.broadcast({ from: "addr" }), (e) => e.code === "MULTINODE_VERIFICATION_REQUIRED");
});

test("B147 wallet adapter explicit dev override allows one node", async () => {
  const a = new WalletNetworkAdapter({ fetchImpl: statusFetch, nodes: threeNodes, devMode: true });
  await a.connect(threeNodes[0]);
  assert.equal(a.allowSingle, true);
  const acc = await a.fetchAccount("addr");
  assert.equal(acc.balance, 5);
});

test("B147 wallet adapter keeps single-node use working when only one node is configured", async () => {
  const a = new WalletNetworkAdapter({ fetchImpl: statusFetch });
  await a.connect(threeNodes[0]);
  assert.equal(a.allowSingle, true);
  const acc = await a.fetchAccount("addr");
  assert.equal(acc.balance, 5);
});

test("B147 hybrid transport refuses banned peer at handshake", async () => {
  async function makeKeys() {
    const { x25519 } = await import("@noble/curves/ed25519.js");
    const sk = x25519.utils.randomSecretKey();
    const pk = x25519.getPublicKey(sk);
    const mlkem = await import("../chain/pqc/mlkem768.js");
    const kem = mlkem.keygen();
    return { keys: { x25519PublicKey: pk, mlkemPublicKey: kem.publicKey }, secret: { x25519SecretKey: sk, mlkemSecretKey: kem.secretKey } };
  }
  const keys = await makeKeys();
  const ledger = new PeerReputationLedger({ now: () => 1000 });
  // ban peer by recording many offenses
  for (let i = 0; i < 3; i++) ledger.recordOffense("peer-1", "DOUBLE_SIGNED_VOTE", 1000);
  const t = new HybridPeerTransport({ localKeys: keys.keys, localSecret: keys.secret, peerReputation: ledger, now: () => 1000 });
  const peerKeys = { x25519PublicKey: keys.keys.x25519PublicKey, mlkemPublicKey: keys.keys.mlkemPublicKey };
  assert.throws(() => t.handshake("peer-1", peerKeys), (e) => e.code === "HYBRID_TRANSPORT_PEER_BANNED");
});