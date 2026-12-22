import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode, readJsonWithRawBody } from "../node/node.js";
import { initNetwork } from "../node/tools.js";

test("HTTP JSON reader returns the exact original UTF-8 bytes alongside the parsed value", async () => {
  const raw = Buffer.from('{ "note":"é", "amount": 7 }', "utf8");
  const request = {
    async *[Symbol.asyncIterator]() {
      yield raw.subarray(0, 9);
      yield raw.subarray(9);
    },
  };
  const result = await readJsonWithRawBody(request);
  assert.deepEqual(result.body, { note: "é", amount: 7 });
  assert.deepEqual(result.rawBody, raw, "raw bytes must remain available unchanged for admission digest verification");
});

test("HTTP JSON reader rejects invalid UTF-8 instead of normalizing bytes", async () => {
  const request = {
    async *[Symbol.asyncIterator]() {
      yield Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0x22, 0xc3, 0x28, 0x22, 0x7d]);
    },
  };
  await assert.rejects(readJsonWithRawBody(request), { code: "BAD_JSON" });
});

test("HTTP JSON reader enforces the request byte limit before parsing", async () => {
  const request = {
    async *[Symbol.asyncIterator]() {
      yield Buffer.alloc(1_000_001, 0x20);
    },
  };
  await assert.rejects(readJsonWithRawBody(request), { code: "TOO_LARGE" });
});

test("node startup loads durable admission secret and reopens the replay ledger across restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-admission-startup-"));
  let node;
  let restarted;
  try {
    const { genesis } = await initNetwork(join(dir, "network"), "snn-admission-startup-test", [], { count: 1 });
    const dataDir = join(dir, "data");
    node = new ChainNode({ dataDir, genesis, validator: null, tlsIdentity: null, storage: "json" });
    await node.init();
    const secretBeforeRestart = Buffer.from(node.admissionSecret);
    assert.equal(secretBeforeRestart.length, 32, "node startup must load a 256-bit admission verifier secret");
    assert.equal(node.admissionReplayLedger.size, 0, "node startup must open the durable admission replay ledger under its storage lock");
    await node.close();
    node = null;
    restarted = new ChainNode({ dataDir, genesis, validator: null, tlsIdentity: null, storage: "json" });
    await restarted.init();
    assert.equal(restarted.admissionReplayLedger.size, 0, "restart must reopen and validate the durable admission replay ledger");
    assert.deepEqual(restarted.admissionSecret, secretBeforeRestart,
      "node restart must reload the same verifier secret rather than silently rotating it");
  } finally {
    if (node) await node.close();
    if (restarted) await restarted.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
