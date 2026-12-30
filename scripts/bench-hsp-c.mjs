#!/usr/bin/env node
import { HspC, ConsumedSessionStore } from "../node/hsp/hsp-c.js";
import crypto from "node:crypto";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";

const sessions = Number(process.argv[2]) || 100;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hsp-c-bench-"));
const store = new ConsumedSessionStore({ filePath: path.join(tmp, "consumed.jsonl") });
const hsp = new HspC({ consumedStore: store });
const start = process.hrtime.bigint();
for (let i = 0; i < sessions; i++) {
  const sid = `s-${i}`;
  hsp.registerSession({ sessionId: sid, sessionKey: crypto.randomBytes(32), peerId: "peer", context: "ctx" });
  hsp.issueChallenge({ sessionId: sid, chainId: "chain", height: i + 1, round: 1, peerId: "peer" });
}
const elapsed = Number(process.hrtime.bigint() - start) / 1e6;
console.log(JSON.stringify({ sessions, issueMs: elapsed.toFixed(2), rssBytes: process.memoryUsage().rss }, null, 2));
process.exit(0);