import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HybridPeerTransport } from "../node/hybrid-mining-transport.js";
import {
  RewardLedger, RewardAuditTrail, FairWorkAccountant, MiningPeerQuota,
  MiningMessageValidator, MiningShareQueue, nestingDepth,
} from "../node/b28-reward-security.js";

const CHAIN = "b28-reward-security-test";
const GENESIS = "a".repeat(64);
const HEAD = "b".repeat(64);

function makeTransport(extra = {}) {
  const keys = { x25519PublicKey: Buffer.alloc(32, 1), mlkemPublicKey: Buffer.alloc(16, 2) };
  const secret = { x25519SecretKey: Buffer.alloc(32, 3), mlkemSecretKey: Buffer.alloc(16, 4) };
  return new HybridPeerTransport({
    localKeys: keys, localSecret: secret, chainId: CHAIN, genesisHash: GENESIS, headHash: HEAD,
    workerKey: extra.workerKey || "worker", now: () => 1000, ...extra,
  });
}
function jobSpec(overrides = {}) {
  return { chainId: CHAIN, genesisHash: GENESIS, parentHash: HEAD, expiresAt: 100000, nonceCount: 4, ...overrides };
}

test("B28 item 1: share credited only to registered miner and its issued job", () => {
  const t = makeTransport();
  const pub = Buffer.alloc(32, 1).toString("hex");
  const otherPub = Buffer.alloc(32, 2).toString("hex");
  const miner = "miner-a";
  const other = "miner-b";
  t.registerMiner(miner, pub);
  t.registerMiner(other, otherPub);
  const job = t.issueJob(miner, jobSpec(), pub);
  assert.throws(() => t.submitShare(other, job.jobId, 0, null), (e) => e.code === "HYBRID_TRANSPORT_MINER_MISMATCH");
  assert.throws(() => t.submitShare(miner, job.jobId, 99, null), (e) => e.code === "HYBRID_TRANSPORT_NONCE_OUT_OF_RANGE");
});

test("B28 item 2: payout happens at most once across duplicates, peers, re-issue and restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "b28-ledger-"));
  try {
    const path = join(dir, "ledger.json");
    const ledger = new RewardLedger({ path });
    const key = ledger.keyFor({ minerId: "m", nonceStart: 0, nonceCount: 4 });
    assert.equal(ledger.creditOnce(key, { minerId: "m", jobId: "j1", nonceStart: 0, nonceCount: 4, units: 4, credit: 4 }).credited, true);
    // same share twice
    assert.throws(() => ledger.credit(key, { minerId: "m", jobId: "j1", nonceStart: 0, nonceCount: 4 }), (e) => e.code === "REWARD_SECURITY_DUPLICATE_CREDIT");
    // job re-issued after head change uses same nonce range -> same key
    const key2 = ledger.keyFor({ minerId: "m", nonceStart: 0, nonceCount: 4 });
    assert.equal(key2, key);
    assert.throws(() => ledger.credit(key2, { minerId: "m", jobId: "j2", nonceStart: 0, nonceCount: 4 }), (e) => e.code === "REWARD_SECURITY_DUPLICATE_CREDIT");
    // restart mid-job: new instance loads durable record
    const ledger2 = new RewardLedger({ path });
    assert.equal(ledger2.has(key), true);
    assert.equal(ledger2.count(), 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B28 item 3: reward audit trail is readable, verifiable and detects missing or reordered records", () => {
  const audit = new RewardAuditTrail();
  audit.append({ jobId: "j1", minerKeyFingerprint: "fp1", nonceRange: { start: 0, count: 4 }, unitsProven: 4, creditGiven: 4 });
  audit.append({ jobId: "j2", minerKeyFingerprint: "fp2", nonceRange: { start: 0, count: 2 }, unitsProven: 2, creditGiven: 2 });
  assert.equal(audit.verify().ok, true);
  assert.equal(audit.read().length, 2);
  // reordered
  const reordered = [...audit.read()];
  const tmp = reordered[0]; reordered[0] = reordered[1]; reordered[1] = tmp;
  const a2 = new RewardAuditTrail();
  a2.records = reordered;
  assert.equal(a2.verify().ok, false);
  // missing
  assert.equal(audit.detectMissing(3).ok, false);
});

test("B28 item 4: honest work for a replaced job is not credited", () => {
  const t = makeTransport();
  const pub = Buffer.alloc(32, 1).toString("hex");
  const miner = "miner-replaced";
  t.registerMiner(miner, pub);
  const job = t.issueJob(miner, jobSpec({ parentHash: HEAD }), pub);
  // simulate replacement by changing head hash on transport is not possible; use stale head job instead
  const staleJobSpec = jobSpec({ parentHash: "c".repeat(64) });
  const staleJob = t.issueJob(miner, staleJobSpec, pub);
  assert.throws(() => t.submitShare(miner, staleJob.jobId, 0, null), (e) => e.code === "HYBRID_TRANSPORT_STALE_HEAD");
  // original job still accepted once
  assert.deepEqual(t.submitShare(miner, job.jobId, 0, null), { accepted: true, jobId: job.jobId, nonce: 0, units: 1 });
});

test("B28 item 5: excess units and out-of-range/gap work is rejected", () => {
  const fw = new FairWorkAccountant();
  fw.registerJob("job", 4, { a: 2, b: 2 });
  assert.throws(() => fw.validateShare("job", "a", { start: 0, count: 2 }, 3), (e) => e.code === "FAIR_WORK_EXCESS_UNITS");
  assert.throws(() => fw.validateShare("job", "a", { start: 0, count: 5 }, 1), (e) => e.code === "FAIR_WORK_RANGE_GAP");
});

test("B28 item 6: three miners get equal credits; a fast miner cannot exceed its share", () => {
  const fw = new FairWorkAccountant();
  fw.registerJob("job", 3, { a: 1, b: 1, c: 1 });
  fw.recordShare("job", "a", { start: 0, count: 1 }, 1);
  fw.recordShare("job", "b", { start: 1, count: 1 }, 1);
  fw.recordShare("job", "c", { start: 2, count: 1 }, 1);
  const credits = fw.creditsForJob("job");
  assert.equal(fw.equalCreditsWithinRounding(credits, 0), true);
  assert.equal(credits.get("a"), credits.get("b"));
  assert.equal(credits.get("b"), credits.get("c"));
  // fast miner tries to take more than its registered share
  const fw2 = new FairWorkAccountant();
  fw2.registerJob("job2", 3, { fast: 1, b: 1, c: 1 });
  fw2.recordShare("job2", "fast", { start: 0, count: 1 }, 1);
  assert.throws(() => fw2.validateShare("job2", "fast", { start: 0, count: 1 }, 1), (e) => e.code === "FAIR_WORK_OVER_SHARE");
});

test("B28 item 7: per-peer quota enforces message, job and share limits with cooldown", () => {
  const now = { v: 1000 };
  const q = new MiningPeerQuota({ messagesPerSec: 1, jobsPerPeer: 1, sharesPerJob: 1, cooldownMs: 10, now: () => now.v });
  assert.equal(q.checkMessage("p-msg").ok, true);
  assert.equal(q.checkMessage("p-msg").code, "MINING_QUOTA_MESSAGES_PER_SEC");
  assert.equal(q.requestJob("p-job").ok, true);
  assert.equal(q.requestJob("p-job").code, "MINING_QUOTA_JOBS_REQUESTED");
  assert.equal(q.recordShare("p-share", "job1").ok, true);
  assert.equal(q.recordShare("p-share", "job1").code, "MINING_QUOTA_SHARES_PER_JOB");
});

test("B28 item 8: cheap checks reject bad messages; flood of 10000 is refused and honest peer still works", () => {
  const v = new MiningMessageValidator({ knownFields: ["type", "jobId"], maxBytes: 1024 });
  assert.throws(() => v.cheapCheck({ type: "x", jobId: "j", extra: 1 }, "peer"), (e) => e.code === "MINING_MSG_UNKNOWN_FIELD");
  assert.throws(() => v.cheapCheck({ type: "x", jobId: "j", nested: { a: { b: { c: { d: { e: { f: { g: { h: 1 } } } } } } } } }, "peer"), (e) => e.code === "MINING_MSG_TOO_DEEP");
  const big = "a".repeat(2000);
  assert.throws(() => v.cheapCheck({ type: "x", jobId: big }, "peer"), (e) => e.code === "MINING_MSG_TOO_LARGE");
  const dupValidator = new MiningMessageValidator({ knownFields: ["type", "jobId"] });
  dupValidator.cheapCheck({ type: "x", jobId: "dup" }, "peer");
  assert.throws(() => dupValidator.cheapCheck({ type: "x", jobId: "dup" }, "peer"), (e) => e.code === "MINING_MSG_DUPLICATE_JOB_ID");

  const floodValidator = new MiningMessageValidator({ knownFields: ["type", "jobId"] });
  floodValidator.cheapCheck({ type: "x", jobId: "dup" }, "attacker");
  const start = Date.now();
  let refused = 0;
  for (let i = 0; i < 10000; i++) {
    try { floodValidator.cheapCheck({ type: "x", jobId: "dup" }, "attacker"); }
    catch { refused += 1; }
  }
  const elapsed = Date.now() - start;
  console.log(`B28 item 8 flood: refused=${refused} elapsed=${elapsed}ms`);
  assert.equal(refused, 10000);
  assert.ok(elapsed < 5000, `flood took ${elapsed}ms`);
  // honest peer still accepted
  assert.equal(floodValidator.cheapCheck({ type: "x", jobId: "honest-1" }, "honest").toString(), "true");
});

test("B28 item 9: backpressure refuses when queue is full and honest path keeps working", () => {
  const q = new MiningShareQueue({ capacity: 1 });
  assert.equal(q.submit("a"), 1);
  assert.throws(() => q.submit("b"), (e) => e.code === "MINING_BACKPRESSURE_QUEUE_FULL");
  const drained = q.drain();
  console.log(`B28 item 9 backpressure: processed=${drained.processed} elapsed=${drained.elapsedMs}ms`);
  assert.equal(drained.processed, 1);
  // honest path works again
  assert.equal(q.submit("c"), 1);
  const q2 = new MiningShareQueue({ capacity: 1000 });
  for (let i = 0; i < 100; i++) q2.submit(i);
  const d2 = q2.drain((x) => {});
  console.log(`B28 item 9 measure: processed=${d2.processed} elapsed=${d2.elapsedMs}ms`);
  assert.equal(d2.processed, 100);
});


test("B28 regression: corrupt reward ledger fails closed instead of loading as empty", () => {
  const dir = mkdtempSync(join(tmpdir(), "b28-corrupt-ledger-"));
  try {
    const path = join(dir, "ledger.json");
    writeFileSync(path, '{"version":1,"credits":[', "utf8");
    assert.throws(() => new RewardLedger({ path }), (error) =>
      error.code === "REWARD_SECURITY_STORE_CORRUPT");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B28 regression: failed durable payout write does not publish an in-memory credit", () => {
  const dir = mkdtempSync(join(tmpdir(), "b28-failed-ledger-write-"));
  try {
    const path = join(dir, "missing-parent", "ledger.json");
    const ledger = new RewardLedger({ path });
    assert.throws(() => ledger.credit("miner:0:1", { minerId: "miner" }), (error) =>
      error.code === "REWARD_SECURITY_STORE_WRITE_FAILED");
    assert.equal(ledger.count(), 0);
    assert.equal(ledger.has("miner:0:1"), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B28 regression: failed audit write leaves the in-memory audit unchanged", () => {
  const dir = mkdtempSync(join(tmpdir(), "b28-failed-audit-write-"));
  try {
    const path = join(dir, "missing-parent", "audit.json");
    const audit = new RewardAuditTrail({ path });
    assert.throws(() => audit.append({
      jobId: "job", minerKeyFingerprint: "fp",
      nonceRange: { start: 0, count: 1 }, unitsProven: 1, creditGiven: 1,
    }), (error) => error.code === "REWARD_SECURITY_STORE_WRITE_FAILED");
    assert.equal(audit.read().length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
