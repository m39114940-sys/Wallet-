import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RewardClaimStore, identityFromPublicKey } from "../node/reward-claim-store.js";
const PUB="p";
const IDENT=identityFromPublicKey(PUB);
const VERIFY=(pk,msg,sig)=>pk===PUB && sig===`sig:${msg}`;
function claimArgs(h,b){const msg=`:${h}:${b}:reward-claim`;return {identity:IDENT,height:h,blockHash:b,publicKey:PUB,signature:`sig:${msg}`,chainId:null,verifyHybrid:VERIFY};}

test("B47 durable: claim survives restart", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-"));
  const file = path.join(dir, "claims.jsonl");
  const s1 = new RewardClaimStore({ filePath: file });
  await s1.recordClaim(claimArgs(1,"h"));
  const s2 = new RewardClaimStore({ filePath: file });
  assert.rejects(async () => await s2.recordClaim(claimArgs(1,"h")), (e) => e.code === "REWARD_SECURITY_DUPLICATE_CREDIT");
});

test("B47 durable: truncated final line ignored", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-"));
  const file = path.join(dir, "claims.jsonl");
  const s1 = new RewardClaimStore({ filePath: file });
  await s1.recordClaim(claimArgs(2,"h2"));
  fs.appendFileSync(file, '{"type":"claim","identity":"m"'); // truncated
  const s2 = new RewardClaimStore({ filePath: file });
  assert.equal(s2.claims.size, 1);
});

test("B47 durable: file fsync append", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-"));
  const file = path.join(dir, "claims.jsonl");
  const s = new RewardClaimStore({ filePath: file });
  await s.recordClaim(claimArgs(3,"h3"));
  const raw = fs.readFileSync(file, "utf8");
  assert.ok(raw.includes('"type":"claim"'));
});
