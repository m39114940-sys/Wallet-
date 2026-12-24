import { test } from "node:test";
import assert from "node:assert/strict";
import { verifyWithdrawalBundle, TREASURY_TIMELOCK_BLOCKS } from "../econ/treasury.js";
import { makeAccount } from "./helpers.js";

test("TREASURY_TIMELOCK_BLOCKS is 1008", () => {
  assert.equal(TREASURY_TIMELOCK_BLOCKS, 1008);
});

test("treasury release before timelock is rejected", async () => {
  const set = [];
  const { generateValidatorKey } = await import("../node/tools.js");
  // build 5 signers
  const keys = [];
  for (let i = 0; i < 5; i++) keys.push(await generateValidatorKey());
  const signers = keys.map(k => k.publicKey);
  const config = { signers, threshold: 3, timelockBlocks: TREASURY_TIMELOCK_BLOCKS };
  const chainId = "c";
  const id = 1; const to = "snn1" + "a".repeat(40); const units = 10n; const proposedAt = 10; const executeAfter = proposedAt + TREASURY_TIMELOCK_BLOCKS;
  // approvals
  const { signText } = await import("../chain/crypto.js");
  const msg = new TextEncoder().encode(JSON.stringify({ domain: "snn-treasury-v1", chainId, id, to, units: String(units), executeAfter }));
  // use treasury module helpers via proposalMessage? Instead use verifyWithdrawalBundle with height < executeAfter
  await assert.rejects(verifyWithdrawalBundle({ chainId, config, id, to, units, proposedAt, executeAfter, height: proposedAt + 1, approvals: [] }), (e) => e.code === "TIMELOCKED");
});