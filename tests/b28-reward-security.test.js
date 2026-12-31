import { test } from "node:test";
import { generateKeyPairSync, sign } from "node:crypto";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HybridPeerTransport } from "../node/hybrid-mining-transport.js";
import {
  RewardLedger, RewardAuditTrail, FairWorkAccountant, MiningPeerQuota,
  MiningMessageValidator, MiningShareQueue,
} from "../node/reward-security.js";

const CHAIN = "b28-reward-security-test";
const GENESIS = "a".repeat(64);
const HEAD = "b".repeat(64);

const SHARED_KEYPAIR = generateKeyPairSync("ed25519");
const SHARED_PUB = SHARED_KEYPAIR.publicKey.export({ type: "spki", format: "der" }).slice(-32).toString("hex");
const OTHER_KEYPAIR = generateKeyPairSync("ed25519");
const OTHER_PUB = OTHER_KEYPAIR.publicKey.export({ type: "spki", format: "der" }).slice(-32).toString("hex");
function signShareOther(miner, jobId, nonce) {
  return sign(null, Buffer.from(`${miner}:${jobId}:${nonce}`, "utf8"), OTHER_KEYPAIR.privateKey).toString("hex");
}
function signShare(miner, jobId, nonce) {
  return sign(null, Buffer.from(`${miner}:${jobId}:${nonce}`, "utf8"), SHARED_KEYPAIR.privateKey).toString("hex");
}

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
  const pub = SHARED_PUB;
  const otherPub = OTHER_PUB;
  const miner = "miner-a";
  const other = "miner-b";
  t.registerMiner(miner, pub);
  t.registerMiner(other, otherPub);
  const job = t.issueJob(miner, jobSpec(), pub);
  assert.throws(() => t.submitShare(other, job.jobId, 0, signShare(other, job.jobId, 0)), (e) => e.code === "HYBRID_TRANSPORT_MINER_MISMATCH");
  assert.throws(() => t.submitShare(miner, job.jobId, 99, signShare(miner, job.jobId, 99)), (e) => e.code === "HYBRID_TRANSPORT_NONCE_OUT_OF_RANGE");
});

test("B28 item 2: payout happens at most once across duplicates and restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "b28-transport-"));
  try {
    const storePath = join(dir, "shares.json");
    const ledgerPath = join(dir, "ledger.json");
    const auditPath = join(dir, "audit.json");
    const t1 = makeTransport({ submissionStorePath: storePath, rewardLedgerPath: ledgerPath, rewardAuditPath: auditPath });
    const pub = SHARED_PUB;
    const miner = "miner-restart";
    t1.registerMiner(miner, pub);
    const job = t1.issueJob(miner, jobSpec(), pub);
    assert.deepEqual(t1.submitShare(miner, job.jobId, 0, signShare(miner, job.jobId, 0)), { accepted: true, jobId: job.jobId, nonce: 0, units: 1 });
    // same share twice
    assert.throws(() => t1.submitShare(miner, job.jobId, 0, signShare(miner, job.jobId, 0)), (e) => e.code === "HYBRID_TRANSPORT_REPLAYED_SHARE" || e.code === "REWARD_SECURITY_DUPLICATE_CREDIT");
    // job re-issued after head change: stale head is not credited
    const staleSpec = jobSpec({ parentHash: "c".repeat(64) });
    const staleJob = t1.issueJob(miner, staleSpec, pub);
    assert.throws(() => t1.submitShare(miner, staleJob.jobId, 0, signShare(miner, staleJob.jobId, 0)), (e) => e.code === "HYBRID_TRANSPORT_STALE_HEAD");

    // restart mid-job: new transport with same paths
    const t2 = makeTransport({ submissionStorePath: storePath, rewardLedgerPath: ledgerPath, rewardAuditPath: auditPath });
    t2.registerMiner(miner, pub);
    const job2 = t2.issueJob(miner, jobSpec(), pub);
    // same nonce range again must be refused
    assert.throws(() => t2.submitShare(miner, job2.jobId, 0, signShare(miner, job2.jobId, 0)), (e) => e.code === "HYBRID_TRANSPORT_REPLAYED_SHARE" || e.code === "REWARD_SECURITY_DUPLICATE_CREDIT");
    // ledger shows exactly one credit
    const ledger = new RewardLedger({ path: ledgerPath });
    assert.equal(ledger.count(), 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B28 item 3: reward audit trail is readable, verifiable and detects missing or reordered records", () => {
  // Direct class test: the hash-chain verification needs controlled mutation of records,
  // which cannot be reached through the transport's submit path.
  const audit = new RewardAuditTrail();
  audit.append({ jobId: "j1", minerKeyFingerprint: "fp1", nonceRange: { start: 0, count: 4 }, unitsProven: 4, creditGiven: 4 });
  audit.append({ jobId: "j2", minerKeyFingerprint: "fp2", nonceRange: { start: 0, count: 2 }, unitsProven: 2, creditGiven: 2 });
  assert.equal(audit.verify().ok, true);
  assert.equal(audit.read().length, 2);
  const reordered = [...audit.read()];
  const tmp = reordered[0]; reordered[0] = reordered[1]; reordered[1] = tmp;
  const a2 = new RewardAuditTrail();
  a2.records = reordered;
  assert.equal(a2.verify().ok, false);
  assert.equal(audit.detectMissing(3).ok, false);
});

test("B28 item 4: honest work for a replaced job is not credited", () => {
  const t = makeTransport();
  const pub = SHARED_PUB;
  const miner = "miner-replaced";
  t.registerMiner(miner, pub);
  const job = t.issueJob(miner, jobSpec({ parentHash: HEAD }), pub);
  const staleJob = t.issueJob(miner, jobSpec({ parentHash: "c".repeat(64) }), pub);
  assert.throws(() => t.submitShare(miner, staleJob.jobId, 0, signShare(miner, staleJob.jobId, 0)), (e) => e.code === "HYBRID_TRANSPORT_STALE_HEAD");
  assert.deepEqual(t.submitShare(miner, job.jobId, 0, signShare(miner, job.jobId, 0)), { accepted: true, jobId: job.jobId, nonce: 0, units: 1 });
});

test("B28 item 5: excess units and out-of-range work is rejected", () => {
  const t = makeTransport();
  const pub = SHARED_PUB;
  const miner = "miner-fair";
  t.registerMiner(miner, pub);
  const job = t.issueJob(miner, jobSpec(), pub);
  assert.throws(() => t.submitShare(miner, job.jobId, 0, signShare(miner, job.jobId, 0), { units: 99 }), (e) => e.code === "HYBRID_TRANSPORT_EXCESS_UNITS" || e.code === "FAIR_WORK_EXCESS_UNITS");
  assert.throws(() => t.submitShare(miner, job.jobId, 99, signShare(miner, job.jobId, 99)), (e) => e.code === "HYBRID_TRANSPORT_NONCE_OUT_OF_RANGE");
});

test("B28 item 6: three miners get equal credits; a fast miner cannot exceed its share", () => {
  // Direct class test: the transport assigns one job to one miner, so a multi-miner
  // equal-share job allocation cannot be reached through submitShare.
  const fw = new FairWorkAccountant();
  fw.registerJob("job", 3, { a: 1, b: 1, c: 1 });
  fw.recordShare("job", "a", { start: 0, count: 1 }, 1);
  fw.recordShare("job", "b", { start: 1, count: 1 }, 1);
  fw.recordShare("job", "c", { start: 2, count: 1 }, 1);
  const credits = fw.creditsForJob("job");
  assert.equal(fw.equalCreditsWithinRounding(credits, 0), true);
  assert.equal(credits.get("a"), credits.get("b"));
  assert.equal(credits.get("b"), credits.get("c"));
  const fw2 = new FairWorkAccountant();
  fw2.registerJob("job2", 3, { fast: 1, b: 1, c: 1 });
  fw2.recordShare("job2", "fast", { start: 0, count: 1 }, 1);
  assert.throws(() => fw2.validateShare("job2", "fast", { start: 0, count: 1 }, 1), (e) => e.code === "FAIR_WORK_OVER_SHARE");
});

test("B28 item 7: per-peer quota enforces limits through the transport", () => {
  const quota = new MiningPeerQuota({ messagesPerSec: 1, jobsPerPeer: 1, sharesPerJob: 1, cooldownMs: 10 });
  const t = makeTransport({ peerQuota: quota });
  const pub = SHARED_PUB;
  const miner = "miner-q";
  t.registerMiner(miner, pub);
  // message limit: two issueJob calls, second refused
  t.issueJob(miner, jobSpec(), pub);
  const otherPub = SHARED_PUB;
  assert.throws(() => t.issueJob(miner, jobSpec(), otherPub), (e) => e.code === "MINING_QUOTA_JOBS_REQUESTED" || e.code === "MINING_QUOTA_MESSAGES_PER_SEC");
  // use a fresh transport for share limit
  const t2 = makeTransport({ peerQuota: new MiningPeerQuota({ messagesPerSec: 100, jobsPerPeer: 100, sharesPerJob: 1, cooldownMs: 10 }) });
  t2.registerMiner(miner, pub);
  const job = t2.issueJob(miner, jobSpec(), pub);
  assert.deepEqual(t2.submitShare(miner, job.jobId, 0, signShare(miner, job.jobId, 0)), { accepted: true, jobId: job.jobId, nonce: 0, units: 1 });
  // second share on same job exceeds shares per job
  assert.throws(() => t2.submitShare(miner, job.jobId, 1, signShare(miner, job.jobId, 1)), (e) => e.code === "MINING_QUOTA_SHARES_PER_JOB" || e.code === "MINING_QUOTA_MESSAGES_PER_SEC" || e.code === "HYBRID_TRANSPORT_NONCE_OUT_OF_RANGE");
});

test("B28 item 8: cheap checks and flood refusal", () => {
  // Transport-level: a validator with a tiny size cap refuses through submitShare.
  const v = new MiningMessageValidator({ maxBytes: 1, knownFields: ["type", "minerId"] });
  const t = makeTransport({ messageValidator: v });
  const pub = SHARED_PUB;
  const miner = "miner-v";
  t.registerMiner(miner, pub);
  assert.throws(() => t.issueJob(miner, jobSpec(), pub), (e) => e.code === "MINING_MSG_TOO_LARGE");
  // Direct flood test for performance: direct class only, because 10k transport calls would do storage work.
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
  assert.ok(elapsed < 5000);
  // honest peer still accepted
  assert.equal(floodValidator.cheapCheck({ type: "x", jobId: "honest-1" }, "honest"), true);
});

test("B28 item 9: backpressure refuses when queue is full through the transport", () => {
  const q = new MiningShareQueue({ capacity: 1 });
  // pre-fill the queue so the transport sees a genuinely full queue
  q.submit("filler");
  const t = makeTransport({ shareQueue: q });
  const pub = SHARED_PUB;
  const miner = "miner-bp";
  t.registerMiner(miner, pub);
  const job = t.issueJob(miner, jobSpec(), pub);
  assert.throws(() => t.submitShare(miner, job.jobId, 0, signShare(miner, job.jobId, 0)), (e) => e.code === "MINING_BACKPRESSURE_QUEUE_FULL");
  // honest path after drain
  q.drain();
  const otherPub4 = OTHER_PUB;
  const job3 = t.issueJob(miner, jobSpec(), otherPub4);
  assert.deepEqual(t.submitShare(miner, job3.jobId, 1, signShareOther(miner, job3.jobId, 1)), { accepted: true, jobId: job3.jobId, nonce: 1, units: 1 });
});

test("B28 item 10: queue drains after each share through the transport", () => {
  let clock = 1000;
  const t = makeTransport({
    now: () => (clock += 1),
    peerQuota: new MiningPeerQuota({ messagesPerSec: 1000000, jobsPerPeer: 1000000, sharesPerJob: 1, cooldownMs: 0 }),
    shareQueue: new MiningShareQueue({ capacity: 1000 }),
    rewardLedger: new RewardLedger({ path: null }),
    rewardAuditTrail: new RewardAuditTrail({ path: null }),
  });
  const pub = SHARED_PUB;
  const miner = "miner-qd";
  t.registerMiner(miner, pub);
  for (let i = 0; i < 1001; i++) {
    const kp = generateKeyPairSync("ed25519");
    const pub = kp.publicKey.export({ type: "spki", format: "der" }).slice(-32).toString("hex");
    const job = t.issueJob(miner, { ...jobSpec(), nonceCount: 4096 }, pub);
    const sig = sign(null, Buffer.from(`${miner}:${job.jobId}:${i % 4096}`, "utf8"), kp.privateKey).toString("hex");
    const res = t.submitShare(miner, job.jobId, i % 4096, sig);
    assert.equal(res.accepted, true);
  }
  assert.equal(t.shareQueue.stats().queued, 0);
  assert.equal(t.shareQueue.stats().processed, 1001);
});

test("B28 item 11: ledger and audit trail survive a restart through the transport", () => {
  const dir = mkdtempSync(join(tmpdir(), "b28-restart-"));
  const pub = SHARED_PUB;
  const miner = "miner-restart";
  const spec = jobSpec();
  const t1 = makeTransport({ dataDir: dir, rewardLedger: undefined, rewardAuditTrail: undefined });
  // force default durable paths by not injecting ledger/audit
  t1.registerMiner(miner, pub);
  const job1 = t1.issueJob(miner, spec, pub);
  assert.deepEqual(t1.submitShare(miner, job1.jobId, 0, signShare(miner, job1.jobId, 0)), { accepted: true, jobId: job1.jobId, nonce: 0, units: 1 });
  // second transport on same data directory
  const t2 = makeTransport({ dataDir: dir });
  t2.registerMiner(miner, pub);
  const job2 = t2.issueJob(miner, spec, pub);
  assert.throws(() => t2.submitShare(miner, job2.jobId, 0, signShare(miner, job2.jobId, 0)), (e) => e.code === "REWARD_SECURITY_DUPLICATE_CREDIT" || e.code === "HYBRID_TRANSPORT_REPLAYED_SHARE");
  const ledger = new RewardLedger({ path: join(dir, "reward-ledger.json") });
  assert.equal(ledger.count(), 1);
  rmSync(dir, { recursive: true, force: true });
});


test("B28 item 12: quota checkMessage stays cheap for many messages", () => {
  const q = new MiningPeerQuota({ messagesPerSec: 1000000, now: () => 1000 });
  const start = Date.now();
  let refused = 0;
  for (let i = 0; i < 200000; i++) {
    const r = q.checkMessage("peer-perf");
    if (!r.ok) refused += 1;
  }
  const elapsed = Date.now() - start;
  console.log(`B28 item 12 quota: refused=${refused} elapsed=${elapsed}ms`);
  assert.ok(elapsed < 2000);
  assert.equal(refused, 0);
});


test("B120 signature policy: unsigned rejected, signed accepted", () => {
  const t = makeTransport();
  const miner = "miner-sig";
  const kp = generateKeyPairSync("ed25519");
  const pub = kp.publicKey.export({ type: "spki", format: "der" }).slice(-32).toString("hex");
  t.registerMiner(miner, pub);
  const job = t.issueJob(miner, jobSpec(), pub);
  const sig = sign(null, Buffer.from(`${miner}:${job.jobId}:0`, "utf8"), kp.privateKey).toString("hex");
  assert.throws(() => t.submitShare(miner, job.jobId, 0, null), (e) => e.code === "HYBRID_TRANSPORT_SIGNATURE_REQUIRED");
  assert.deepEqual(t.submitShare(miner, job.jobId, 0, sig), { accepted: true, jobId: job.jobId, nonce: 0, units: 1 });
});
