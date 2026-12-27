import { test } from "node:test";
import assert from "node:assert/strict";
import { workHash as powWorkHash, headerPreimage as powPreimage } from "../chain/pow.js";
import { workHash as browserWorkHash, headerPreimage as browserPreimage } from "../mining/browser-sha256.js";

test("browser sha256 preimage matches chain/pow.js", () => {
  const header = {
    chainId: "snn-demo",
    height: 7,
    parentHash: "11".repeat(32),
    merkleRoot: "22".repeat(32),
    timestamp: 1_700_000_000,
    target: 1n << 240n,
    nonce: 42,
  };
  assert.equal(browserPreimage(header).toString("hex"), powPreimage(header).toString("hex"));
  assert.equal(browserWorkHash(header), powWorkHash(header));
});
