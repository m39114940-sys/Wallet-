import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as M from "../node/p2p-replay-ledger.js";

test("memory replay detects duplicate nonce", () => {
  const l = M.createP2PReplayLedger();
  assert.equal(l.consume({ nonce: "abc" }).accepted, true);
  assert.throws(() => l.consume({ nonce: "abc" }), (e) => e.code === "P2P_REPLAY_DETECTED");
});

test("memory replay detects duplicate sequence", () => {
  const l = M.createP2PReplayLedger();
  l.consume({ nonce: "a", sequence: 1 });
  assert.throws(() => l.consume({ nonce: "b", sequence: 1 }), (e) => e.code === "P2P_REPLAY_DETECTED");
});

test("file replay persists across restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "p2p-replay-"));
  const p = join(dir, "replay.log");
  const l1 = new M.FileP2PReplayLedger(p);
  l1.consume({ nonce: "n1" });
  l1.close();
  const l2 = new M.FileP2PReplayLedger(p);
  assert.throws(() => l2.consume({ nonce: "n1" }), (e) => e.code === "P2P_REPLAY_DETECTED");
  rmSync(dir, { recursive: true, force: true });
});

test("invalid input rejected", () => {
  const l = M.createP2PReplayLedger();
  assert.throws(() => l.consume({}), (e) => e.code === "P2P_REPLAY_INPUT_INVALID");
});
