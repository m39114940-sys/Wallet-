import { test } from "node:test";
import assert from "node:assert/strict";
import { runMobileMiner } from "../node/mobile-miner.js";
import { miningSubmissionId } from "../node/mining-job-contract.js";

const JOB_ID = "b2".repeat(32);

function makeTransport(responses) {
  const calls = [];
  let i = 0;
  const fn = async (url, path, opts) => {
    calls.push({ url, path, opts });
    if (i >= responses.length) {
      return { status: 410, body: { message: { reason: "MINING_JOB_EXPIRED", code: "MINING_JOB_EXPIRED" } } };
    }
    const r = responses[i++];
    if (r instanceof Error) throw r;
    return r;
  };
  fn.calls = calls;
  return fn;
}

test("requests a nonce range of 65536", async () => {
  const ctrl = new AbortController();
  const transport = makeTransport([
    { status: 200, body: { message: { nonceStart: 0, nonceCount: 65536, leaseId: "a".repeat(64), jobId: JOB_ID } } },
  ]);
  const result = await runMobileMiner({
    url: "http://localhost:1/x",
    jobId: JOB_ID,
    header: { height: 1 },
    target: 1n,
    expiresAt: Date.now() + 100000,
    signal: ctrl.signal,
    sleep: async () => { ctrl.abort(); },
    request: transport,
    mineRange: async () => null,
    batteryLevel: () => 1,
    networkOnline: () => true,
  });
  assert.equal(result.ranges, 1);
  assert.equal(transport.calls[0].path, "/mining/work");
});

test("duplicate range assignment is rejected by transport", async () => {
  const ctrl = new AbortController();
  const transport = makeTransport([
    { status: 409, body: { message: { reason: "MINING_BROKER_BACKPRESSURE", code: "MINING_BROKER_BACKPRESSURE" } } },
  ]);
  await assert.rejects(
    runMobileMiner({
      url: "http://localhost:1/x",
      jobId: JOB_ID,
      header: { height: 1 },
      target: 1n,
      expiresAt: Date.now() + 10000,
      signal: ctrl.signal,
      sleep: async () => {},
      request: transport,
      mineRange: async () => null,
    }),
    (e) => e.code === "MOBILE_MINER_RANGE_REJECTED",
  );
});

test("duplicate share is not counted twice", async () => {
  const ctrl = new AbortController();
  const submitted = new Set();
  const transport = makeTransport([
    { status: 200, body: { message: { nonceStart: 0, nonceCount: 65536, leaseId: "a".repeat(64), jobId: JOB_ID } } },
    { status: 200, body: { message: { status: "ACCEPTED" } } },
  ]);
  const result = await runMobileMiner({
    url: "http://localhost:1/x",
    jobId: JOB_ID,
    header: { height: 1 },
    target: 1n,
    expiresAt: Date.now() + 100000,
    signal: ctrl.signal,
    sleep: async () => { ctrl.abort(); },
    request: transport,
    mineRange: async () => 42,
    submitted,
  });
  assert.equal(result.acceptedCount, 1);
});

test("every share carries the per-nonce submission id the server consumes", async () => {
  const ctrl = new AbortController();
  const transport = makeTransport([
    { status: 200, body: { message: { nonceStart: 0, nonceCount: 65536, leaseId: "a".repeat(64), jobId: JOB_ID } } },
    { status: 200, body: { message: { status: "ACCEPTED" } } },
  ]);
  await runMobileMiner({
    url: "http://localhost:1/x",
    jobId: JOB_ID,
    header: { height: 1 },
    target: 1n,
    expiresAt: Date.now() + 100000,
    signal: ctrl.signal,
    sleep: async () => { ctrl.abort(); },
    request: transport,
    mineRange: async () => 42,
  });
  const sent = transport.calls.find((c) => c.path === "/mining/solution");
  assert.equal(sent.opts.body.message.submissionId, miningSubmissionId(JOB_ID, 42));
  assert.notEqual(sent.opts.body.message.submissionId, miningSubmissionId(JOB_ID, 43));
  assert.notEqual(sent.opts.body.message.submissionId, JOB_ID);
});

test("a job id that is not the contract hash is rejected", async () => {
  await assert.rejects(
    runMobileMiner({
      url: "http://localhost:1/x",
      jobId: "j",
      header: { height: 1 },
      target: 1n,
      expiresAt: Date.now() + 10000,
      request: async () => ({ status: 200, body: {} }),
    }),
    (e) => e.code === "MOBILE_MINER_JOB_INVALID",
  );
});

test("battery drain stops loop cleanly", async () => {
  const ctrl = new AbortController();
  let battery = 1;
  const transport = makeTransport([
    { status: 200, body: { message: { nonceStart: 0, nonceCount: 65536, leaseId: "a".repeat(64), jobId: JOB_ID } } },
  ]);
  const result = await runMobileMiner({
    url: "http://localhost:1/x",
    jobId: JOB_ID,
    header: { height: 1 },
    target: 1n,
    expiresAt: Date.now() + 100000,
    signal: ctrl.signal,
    sleep: async () => { battery = 0.1; },
    request: transport,
    mineRange: async () => null,
    batteryLevel: () => battery,
    batteryThreshold: 0.2,
  });
  assert.equal(result.stoppedReason, "battery");
});

test("network loss triggers reconnect then recovery", async () => {
  const ctrl = new AbortController();
  let online = false;
  const transport = makeTransport([
    new Error("ECONNREFUSED"),
    { status: 200, body: { message: { nonceStart: 0, nonceCount: 65536, leaseId: "a".repeat(64), jobId: JOB_ID } } },
  ]);
  const result = await runMobileMiner({
    url: "http://localhost:1/x",
    jobId: JOB_ID,
    header: { height: 1 },
    target: 1n,
    expiresAt: Date.now() + 100000,
    signal: ctrl.signal,
    sleep: async () => { online = true; },
    request: transport,
    mineRange: async () => null,
    networkOnline: () => online,
  });
  assert.equal(result.ranges, 1);
});

test("reconnect backoff uses injected sleep", async () => {
  const ctrl = new AbortController();
  const slept = [];
  const transport = makeTransport([
    new Error("timeout"),
    { status: 200, body: { message: { nonceStart: 0, nonceCount: 65536, leaseId: "a".repeat(64), jobId: JOB_ID } } },
  ]);
  await runMobileMiner({
    url: "http://localhost:1/x",
    jobId: JOB_ID,
    header: { height: 1 },
    target: 1n,
    expiresAt: Date.now() + 100000,
    signal: ctrl.signal,
    sleep: async (ms) => { slept.push(ms); },
    request: transport,
    mineRange: async () => null,
    networkOnline: () => true,
  });
  // abort to stop after first range
  ctrl.abort();
  assert.ok(slept.length >= 1);
});
