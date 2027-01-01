import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PeerReputationError,
  PEER_OFFENSE_CODES,
  createPeerReputationLedger,
  offenseCodeForViolation,
} from "../node/peer-reputation.js";
import { P2PDDoSGuard } from "../node/p2p-ddos-guard.js";
import { ChainNode, createHttpServer } from "../node/chain-node.js";
import { createGenesisConfig } from "../chain/core.js";
import { DEFAULT_STAKE, generateValidatorKey } from "../node/tools.js";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const PEER_A = "a".repeat(64);
const PEER_B = "b".repeat(64);
const PEER_C = "c".repeat(64);
const PEER_CLEAN = "d".repeat(64);

function cleanup(dir) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } }

function request({ port, path = "/status", localAddress = "127.0.0.1" }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method: "GET", localAddress, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let body = null;
        try { body = text ? JSON.parse(text) : null; } catch { /* keep raw */ }
        resolve({ status: res.statusCode, body });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

test("b130: offences accumulate and decay with the documented half-life", () => {
  const clock = 1_000_000;
  const ledger = createPeerReputationLedger({ now: () => clock });
  assert.equal(PEER_OFFENSE_CODES.INVALID_SIGNATURE, 15);
  assert.equal(ledger.getScore(PEER_A, clock), 0);

  const first = ledger.recordOffense(PEER_A, "INVALID_SIGNATURE", clock);
  assert.equal(first.accepted, true);
  assert.equal(first.score, 15);
  const second = ledger.recordOffense(PEER_A, "INVALID_SIGNATURE", clock);
  assert.equal(second.score, 30);
  assert.equal(ledger.getScore(PEER_A, clock), 30);

  // Default half-life is 24h: after one day the stored score halves.
  assert.equal(ledger.getScore(PEER_A, clock + DAY), 15);
  assert.equal(ledger.getScore(PEER_A, clock + 2 * DAY), 7.5);

  // Bad input never throws and is rejected with stable codes.
  assert.deepEqual(ledger.recordOffense("bad peer id", "INVALID_SIGNATURE", clock), { accepted: false, code: "PEER_ID_INVALID" });
  assert.deepEqual(ledger.recordOffense(PEER_A, "NOT_A_CODE", clock), { accepted: false, code: "PEER_OFFENSE_UNKNOWN" });
  assert.equal(ledger.getScore("bad peer id", clock), 0);
  assert.equal(ledger.isBanned("bad peer id", clock), false);
});

test("b130: warn, temporary ban with expiry, and permanent hard ban thresholds", () => {
  const clock = 2_000_000;
  const ledger = createPeerReputationLedger({ now: () => clock });

  const warned = ledger.recordOffenses(PEER_A, { MALFORMED_MESSAGE: 4 }, clock); // 20 points
  assert.equal(warned.score, 20);
  assert.equal(warned.warned, true);
  assert.equal(warned.banned, false);
  assert.equal(ledger.isBanned(PEER_A, clock), false);

  const temp = ledger.recordOffenses(PEER_B, { INVALID_SIGNATURE: 3, REPLAYED_MESSAGE: 1 }, clock); // 55 points
  assert.equal(temp.score, 55);
  assert.equal(temp.banned, true);
  assert.equal(temp.ban.level, "temporary");
  assert.equal(ledger.isBanned(PEER_B, clock), true);
  const info = ledger.banInfo(PEER_B, clock);
  assert.equal(info.expiresAt, clock + HOUR);
  assert.equal(info.remainingMs, HOUR);
  assert.equal(ledger.isBanned(PEER_B, clock + HOUR - 1), true);
  assert.equal(ledger.isBanned(PEER_B, clock + HOUR), false);
  assert.equal(ledger.banInfo(PEER_B, clock + HOUR), null);

  const hard = ledger.recordOffenses(PEER_C, { DOUBLE_SIGNED_VOTE: 2 }, clock); // 100 points
  assert.equal(hard.score, 100);
  assert.equal(hard.ban.level, "hard");
  assert.equal(hard.ban.permanent, true);
  assert.equal(ledger.isBanned(PEER_C, clock + 1000 * DAY), true);
  assert.equal(ledger.banInfo(PEER_C, clock + 1000 * DAY).bannedUntil, null);
});

test("b130: bounded state evicts the lowest-score oldest entries", () => {
  const ledger = createPeerReputationLedger({ limits: { maxTrackedPeers: 2 } });
  ledger.recordOffense(PEER_A, "RATE_LIMIT_EXCEEDED", 1000); // 2 points, oldest
  ledger.recordOffense(PEER_B, "INVALID_SIGNATURE", 2000); // 15 points, newer
  assert.equal(ledger.stats(2000).tracked, 2);
  ledger.recordOffense(PEER_C, "OVERSIZE_MESSAGE", 3000); // evicts A
  assert.equal(ledger.stats(3000).tracked, 2);
  assert.equal(ledger.getScore(PEER_A, 3000), 0);
  assert.ok(Math.abs(ledger.getScore(PEER_B, 3000) - 15) < 0.001);
  assert.equal(ledger.getScore(PEER_C, 3000), 10);
  assert.equal(ledger.stats(3000).evicted, 1);
});

test("b130: persistence round trip and corrupt store fail closed", () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b130-store-"));
  const storePath = join(dir, "peer-reputation.json");
  const clock = 5_000_000;
  try {
    const first = createPeerReputationLedger({ store: storePath, now: () => clock });
    first.recordOffenses(PEER_A, { INVALID_SIGNATURE: 2, REPLAYED_MESSAGE: 1 }, clock); // 40 points
    first.recordOffenses(PEER_B, { DOUBLE_SIGNED_VOTE: 2 }, clock); // permanent hard ban
    const raw = readFileSync(storePath, "utf8");
    const doc = JSON.parse(raw);
    assert.equal(doc.version, 1);
    assert.equal(doc.schema, "snn-peer-reputation-v1");
    assert.deepEqual(Object.keys(doc.entries[0]).sort(), ["bannedUntil", "offences", "peerId", "permanent", "score", "updatedAt"]);
    assert.equal(raw.includes("message"), false);
    assert.equal(raw.includes("body"), false);

    // Auto-persist wrote the state; a fresh ledger loads the same scores and ban.
    const second = createPeerReputationLedger({ store: storePath, now: () => clock });
    const loaded = second.load();
    assert.equal(loaded.loaded, true);
    assert.equal(loaded.entries, 2);
    assert.equal(second.getScore(PEER_A, clock), 40);
    assert.equal(second.banInfo(PEER_B, clock).level, "hard");

    // Corrupted and wrong-version stores fail closed with a stable error code.
    writeFileSync(storePath, "{not json", "utf8");
    assert.throws(
      () => createPeerReputationLedger({ store: storePath }).load(),
      (err) => err instanceof PeerReputationError && err.code === "PEER_REPUTATION_STORE_CORRUPT",
    );
    writeFileSync(storePath, JSON.stringify({ ...doc, version: 2 }), "utf8");
    assert.throws(
      () => createPeerReputationLedger({ store: storePath }).load(),
      (err) => err instanceof PeerReputationError && err.code === "PEER_REPUTATION_STORE_CORRUPT",
    );
  } finally {
    cleanup(dir);
  }
});

test("b130: P2PDDoSGuard records violations and refuses a banned peer with PEER_BANNED", () => {
  let clock = 6_000_000;
  const ledger = createPeerReputationLedger({ now: () => clock });
  const guard = new P2PDDoSGuard({ maxMessageBytes: 10, ratePerSec: 1, burst: 1, reputation: ledger, now: () => clock });

  assert.equal(guard.allow(PEER_CLEAN, 5), true);
  assert.equal(ledger.getScore(PEER_CLEAN, clock), 0);
  assert.equal(guard.allow(PEER_A, 100), false);
  assert.equal(ledger.getScore(PEER_A, clock), PEER_OFFENSE_CODES.OVERSIZE_MESSAGE);
  assert.equal(guard.allow(PEER_B, 5), true);
  assert.equal(guard.allow(PEER_B, 5), false);
  assert.equal(ledger.getScore(PEER_B, clock), PEER_OFFENSE_CODES.RATE_LIMIT_EXCEEDED);

  // Drive PEER_B to the temporary ban threshold through rate limit rejects.
  for (let i = 0; i < 30 && !ledger.isBanned(PEER_B, clock); i += 1) {
    try { guard.allow(PEER_B, 5); } catch (err) { assert.equal(err.code, "PEER_BANNED"); }
  }
  assert.equal(ledger.isBanned(PEER_B, clock), true);

  // Banned peer is refused before size or rate work, with a clear error code.
  assert.throws(
    () => guard.allow(PEER_B, 10_000),
    (err) => err.name === "P2PDDoSGuardError" && err.code === "PEER_BANNED",
  );
  // A guard without a ledger keeps its existing behaviour.
  const plain = new P2PDDoSGuard({ maxMessageBytes: 10, ratePerSec: 1, burst: 1 });
  assert.equal(plain.allow(PEER_CLEAN, 5), true);
  assert.equal(plain.allow(PEER_CLEAN, 5), false);
  assert.equal(plain.allow(PEER_CLEAN, 100), false);
  assert.equal(offenseCodeForViolation("P2P_MESSAGE_TOO_LARGE"), "OVERSIZE_MESSAGE");
});

test("b130: HTTP ingress refuses a banned peer and exposes no peer address", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-b130-http-"));
  const validator = await generateValidatorKey();
  const genesis = createGenesisConfig({
    chainId: "snn-b130-http",
    timestamp: Date.now(),
    allocations: [],
    validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }],
    maxShareBps: 10_000,
  });
  const node = new ChainNode({ dataDir: dir, genesis, validator });
  let server;
  try {
    await node.init();
    server = createHttpServer(node, null, {});
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;

    const clean = await request({ port });
    assert.equal(clean.status, 200);
    assert.equal(node.peerReputation.stats(Date.now()).totalOffenses, 0);

    const peerId = "peer:127.0.0.1";
    const banned = node.peerReputation.recordOffenses(peerId, { DOUBLE_SIGNED_VOTE: 2 }, Date.now());
    assert.equal(banned.ban.level, "hard");

    const refused = await request({ port });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.code, "PEER_BANNED");
    assert.equal(refused.body.bannedUntil, null);

    const status = node.status();
    assert.equal(status.peerReputation.banned, 1);
    assert.equal(status.peerReputationBans.length, 1);
    assert.match(status.peerReputationBans[0].peerIdHash, /^[0-9a-f]{16}$/);
    assert.equal(JSON.stringify(status).includes("127.0.0.1"), false);

    const unbanned = node.peerReputation.unban(peerId, Date.now());
    assert.equal(unbanned.ok, true);
    assert.equal((await request({ port })).status, 200);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await node.close();
    cleanup(dir);
  }
});
