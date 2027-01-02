import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RewardClaimStore, identityFromPublicKey } from "../node/reward-claim-store.js";

const PUB = "piece30-reward-pub";
const IDENT = identityFromPublicKey(PUB);
const VERIFY = (pk, msg, sig) => pk === PUB && sig === `sig:${msg}`;

function claimArgs(height, { idempotencyKey } = {}) {
  const blockHash = `h${height}`;
  const msg = `:${height}:${blockHash}:reward-claim`;
  return {
    identity: IDENT,
    height,
    blockHash,
    publicKey: PUB,
    signature: `sig:${msg}`,
    chainId: null,
    verifyHybrid: VERIFY,
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
  };
}

function tempStoreFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "piece30-reward-rollback-"));
  return { dir, file: path.join(dir, "reward-claims.jsonl") };
}

test("P30 reward claim: restoring an older claim file behind its newer high-water sidecar is refused with REWARD_CLAIM_ROLLBACK and changes no files", async () => {
  const { dir, file } = tempStoreFile();
  const sidecar = `${file}.highwater.json`;
  try {
    const store = new RewardClaimStore({ filePath: file, now: () => 1_000 });
    await store.recordClaim(claimArgs(1, { idempotencyKey: "piece30-claim-1" }));
    const oldText = fs.readFileSync(file, "utf8");
    await store.recordClaim(claimArgs(2, { idempotencyKey: "piece30-claim-2" }));
    const newText = fs.readFileSync(file, "utf8");
    const newSidecar = fs.readFileSync(sidecar, "utf8");
    assert.notEqual(oldText, newText);

    // Attacker restores the old claim file but cannot replace the survivor sidecar.
    fs.writeFileSync(file, oldText, { mode: 0o600 });
    assert.throws(
      () => new RewardClaimStore({ filePath: file }),
      (error) => error.code === "REWARD_CLAIM_ROLLBACK",
    );
    assert.equal(fs.readFileSync(file, "utf8"), oldText);
    assert.equal(fs.readFileSync(sidecar, "utf8"), newSidecar);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P30 reward claim: missing sidecar, corrupt sidecar, missing state and edited state fail closed with stable codes", async () => {
  const { dir, file } = tempStoreFile();
  const sidecar = `${file}.highwater.json`;
  try {
    const store = new RewardClaimStore({ filePath: file, now: () => 2_000 });
    await store.recordClaim(claimArgs(3, { idempotencyKey: "piece30-claim-3" }));
    const text = fs.readFileSync(file, "utf8");
    const sidecarText = fs.readFileSync(sidecar, "utf8");

    const missingSidecar = path.join(dir, "missing.jsonl");
    fs.writeFileSync(missingSidecar, text, { mode: 0o600 });
    assert.throws(
      () => new RewardClaimStore({ filePath: missingSidecar }),
      (error) => error.code === "REWARD_CLAIM_SIDECAR_MISSING",
    );

    const corruptSidecar = path.join(dir, "corrupt.jsonl");
    fs.writeFileSync(corruptSidecar, text, { mode: 0o600 });
    fs.writeFileSync(`${corruptSidecar}.highwater.json`, "{broken", { mode: 0o600 });
    assert.throws(
      () => new RewardClaimStore({ filePath: corruptSidecar }),
      (error) => error.code === "REWARD_CLAIM_SIDECAR_CORRUPT",
    );

    const editedState = path.join(dir, "edited.jsonl");
    fs.writeFileSync(editedState, text.replace('"blockHash":"h3"', '"blockHash":"hX"'), { mode: 0o600 });
    fs.writeFileSync(`${editedState}.highwater.json`, sidecarText, { mode: 0o600 });
    assert.throws(
      () => new RewardClaimStore({ filePath: editedState }),
      (error) => error.code === "REWARD_CLAIM_STATE_HASH_MISMATCH",
    );

    const missingState = path.join(dir, "gone.jsonl");
    fs.writeFileSync(`${missingState}.highwater.json`, sidecarText, { mode: 0o600 });
    assert.throws(
      () => new RewardClaimStore({ filePath: missingState }),
      (error) => error.code === "REWARD_CLAIM_ROLLBACK",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P30 reward claim: one record ahead of the sidecar is the crash window, is accepted and repairs the sidecar", async () => {
  const { dir, file } = tempStoreFile();
  const sidecar = `${file}.highwater.json`;
  try {
    const store = new RewardClaimStore({ filePath: file, now: () => 3_000 });
    await store.recordClaim(claimArgs(4, { idempotencyKey: "piece30-claim-4" }));
    const before = store.sequence;
    const crashSig = crypto.createHash("sha256").update("piece30-crash-signature").digest("hex");
    fs.appendFileSync(file, `${JSON.stringify({ type: "sig", value: crashSig })}\n${JSON.stringify({ type: "meta", version: 1, sequence: before + 1 })}\n`);

    const reopened = new RewardClaimStore({ filePath: file });
    assert.equal(reopened.sequence, before + 1);
    assert.equal(reopened.claims.size, 1);
    assert.equal(JSON.parse(fs.readFileSync(sidecar, "utf8")).sequence, before + 1);

    const again = new RewardClaimStore({ filePath: file });
    assert.equal(again.sequence, before + 1);
    assert.equal(again.claims.size, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
