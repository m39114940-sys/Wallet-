import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RewardClaimStore } from "../node/reward-claim-store.js";

test("B47 durable: claim survives restart", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-"));
  const file = path.join(dir, "claims.jsonl");
  const s1 = new RewardClaimStore({ filePath: file, hybrid: false });
  s1.recordClaim({ identity: "m", height: 1, blockHash: "h" });
  const s2 = new RewardClaimStore({ filePath: file, hybrid: false });
  assert.throws(() => s2.recordClaim({ identity: "m", height: 1, blockHash: "h" }), (e) => e.code === "REWARD_SECURITY_DUPLICATE_CREDIT");
});

test("B47 durable: truncated final line ignored", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-"));
  const file = path.join(dir, "claims.jsonl");
  const s1 = new RewardClaimStore({ filePath: file, hybrid: false });
  s1.recordClaim({ identity: "m", height: 2, blockHash: "h2" });
  fs.appendFileSync(file, '{"type":"claim","identity":"m"'); // truncated
  const s2 = new RewardClaimStore({ filePath: file, hybrid: false });
  assert.equal(s2.claims.size, 1);
});

test("B47 durable: file fsync append", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-"));
  const file = path.join(dir, "claims.jsonl");
  const s = new RewardClaimStore({ filePath: file, hybrid: false });
  s.recordClaim({ identity: "m", height: 3, blockHash: "h3" });
  const raw = fs.readFileSync(file, "utf8");
  assert.ok(raw.includes('"type":"claim"'));
});
