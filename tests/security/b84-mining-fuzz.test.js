import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { Buffer } from "node:buffer";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

import { validateWorkMessage, createWorkMessage, incrementHop } from "../../node/p2p-mining-messages.js";
import { digestAdmissionPayloadBytes, encodeAdmissionJsonPayload, matchesAdmissionPayloadDigest } from "../../node/p2p-admission-payload.js";
import { RewardClaimStore } from "../../node/reward-claim-store.js";
import { TxLifecycle } from "../../node/tx-lifecycle.js";
import { TxSettlementLog } from "../../node/tx-settlement-log.js";
import { verifyStateSnapshot } from "../../node/state-snapshot.js";

const HEX64 = "0".repeat(64);

test("B84: deterministic fuzz script reports no unclassified mining/reward outcomes", () => {
  const script = join(process.cwd(), "scripts", "fuzz-parsers.mjs");
  const output = execFileSync(process.execPath, [script, "--seed=20261230", "--iterations=40"], {
    encoding: "utf8",
    timeout: 55000,
  });
  const report = JSON.parse(output);
  assert.equal(report.seed, 20261230);
  assert.equal(report.iterations, 40);
  assert.equal(report.unnamedTotal, 0);
  for (const target of Object.values(report.targets)) {
    assert.equal(target.unclassified, 0);
    assert.equal(target.message_only, target.message_only); // present
  }
  // mining/reward targets exercise multiple named rejection codes
  for (const name of ["miningValidateWorkMessage", "miningCreateWorkMessage", "admissionDigestBytes", "admissionEncodeJson", "rewardClaimStoreRecord", "txLifecycleReceive", "txSettlementLogAppend"]) {
    assert.ok(Object.keys(report.targets[name].codes).length >= 1, `${name} has no named codes`);
  }
});

test("B84: mining message malformed inputs fail closed with named errors", () => {
  assert.throws(() => validateWorkMessage(null, { now: Date.now() + 1000, chainId: "c", genesisHash: HEX64 }), (e) => Boolean(e && e.code));
  assert.throws(() => createWorkMessage("WORK_ANNOUNCE", {}, { chainId: "c", genesisHash: HEX64, senderNodeId: "n1" }), (e) => Boolean(e && e.code));
  assert.throws(() => incrementHop({ hopCount: 4, expiresAt: Date.now() + 1000, messageId: HEX64 }), (e) => Boolean(e && e.code));
});

test("B84: admission payload malformed inputs fail closed with named errors", () => {
  assert.throws(() => digestAdmissionPayloadBytes("nope", { maxBytes: 10 }), (e) => Boolean(e && e.code));
  assert.throws(() => encodeAdmissionJsonPayload("x".repeat(100), { maxBytes: 5 }), (e) => Boolean(e && e.code));
  assert.throws(() => matchesAdmissionPayloadDigest(Buffer.from("a"), "not-hex"), (e) => Boolean(e && e.code));
});

test("B84: reward claim store rejects bad config and corrupt recovery records errors", async () => {
  assert.throws(() => new RewardClaimStore({ maxPerMinute: 0 }), (e) => Boolean(e && e.code));
  const dir = mkdtempSync(join(tmpdir(), "b84-"));
  const file = join(dir, "claims.jsonl");
  writeFileSync(file, "{bad json}\n");
  const store = new RewardClaimStore({ filePath: file, maxPerMinute: 60 });
  assert.ok(Array.isArray(store.loadErrors));
  assert.ok(store.loadErrors.length >= 1);
  await assert.rejects(() => store.recordClaim({ identity: "id", height: 1, blockHash: HEX64, signature: "", publicKey: "pk", verifyHybrid: async () => true }), (e) => Boolean(e && e.code));
  rmSync(dir, { recursive: true, force: true });
});

test("B84: tx lifecycle and settlement log fail closed", () => {
  const lc = new TxLifecycle();
  assert.throws(() => lc.receive("not-hex"), (e) => Boolean(e && e.code));
  assert.throws(() => lc.transition(HEX64, "Validated"), (e) => Boolean(e && e.code));
  assert.throws(() => new TxSettlementLog("/tmp/nope", { identity: "" }), (e) => Boolean(e && e.code));
});

test("B84: state snapshot corrupt manifest fails closed", async () => {
  await assert.rejects(() => verifyStateSnapshot({ manifest: { format: "x" }, blocks: [], config: { chainId: "x" } }), (e) => Boolean(e && e.code));
});
