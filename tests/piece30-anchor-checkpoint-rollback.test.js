import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as signEd25519 } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AnchorQuorumStore,
  anchorCheckpointSigningBytes,
} from "../node/anchor-quorum-store.js";

const CHAIN = "snn-piece30-anchor-rollback";
const GENESIS = "11".repeat(32);
const ROOT_A = "aa".repeat(32);
const ROOT_B = "bb".repeat(32);
const BLOCK_A = "cc".repeat(32);
const BLOCK_B = "dd".repeat(32);

function publicKeyHex(publicKey) {
  return publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
}

function makeAnchors(count = 4) {
  return Array.from({ length: count }, (_, index) => {
    const pair = generateKeyPairSync("ed25519");
    return {
      anchorId: `anchor-${index + 1}`,
      operatorId: `operator-${index + 1}`,
      publicKey: publicKeyHex(pair.publicKey),
      privateKey: pair.privateKey,
    };
  });
}

function makePolicy(anchors, threshold = 3, version = 1) {
  return {
    version,
    threshold,
    anchors: anchors.map(({ anchorId, operatorId, publicKey }) => ({ anchorId, operatorId, publicKey })),
  };
}

function makePayload(overrides = {}) {
  return {
    protocol: "SNN-ANCHOR-CHECKPOINT-V1",
    anchorSetVersion: 1,
    chainId: CHAIN,
    genesisHash: GENESIS,
    counter: 1,
    height: 100,
    blockHash: BLOCK_A,
    stateRoot: ROOT_A,
    previousCheckpointHash: null,
    ...overrides,
  };
}

function signCheckpoint(payload, anchors, indices = [0, 1, 2]) {
  const bytes = anchorCheckpointSigningBytes(payload);
  return {
    payload,
    signatures: indices.map((index) => {
      const anchor = anchors[index];
      return {
        anchorId: anchor.anchorId,
        signature: signEd25519(null, bytes, anchor.privateKey).toString("hex"),
      };
    }),
  };
}

function openStore(path, policy) {
  return new AnchorQuorumStore(path, { policy, chainId: CHAIN, genesisHash: GENESIS });
}

function tempLedger() {
  const dir = mkdtempSync(join(tmpdir(), "piece30-anchor-rollback-"));
  return { dir, path: join(dir, "anchor-checkpoints.jsonl") };
}

test("P30 anchor store: restoring an older checkpoint ledger behind its newer sidecar is refused with ANCHOR_STORE_ROLLBACK and appends nothing", { skip: process.platform === "win32" }, () => {
  const { dir, path } = tempLedger();
  const sidecar = `${path}.highwater.json`;
  const anchors = makeAnchors();
  const policy = makePolicy(anchors);
  try {
    let store = openStore(path, policy);
    const first = store.accept(signCheckpoint(makePayload(), anchors), { stateRoot: ROOT_A });
    const oldLedger = readFileSync(path, "utf8");
    const secondEnvelope = signCheckpoint(makePayload({
      counter: 2,
      height: 101,
      blockHash: BLOCK_B,
      stateRoot: ROOT_B,
      previousCheckpointHash: first.hash,
    }), anchors);
    store.accept(secondEnvelope, { stateRoot: ROOT_B });
    store.close();
    const newSidecar = readFileSync(sidecar, "utf8");

    writeFileSync(path, oldLedger, { mode: 0o600 });
    assert.throws(
      () => openStore(path, policy),
      (error) => error.code === "ANCHOR_STORE_ROLLBACK",
    );
    assert.equal(readFileSync(path, "utf8"), oldLedger);
    assert.equal(readFileSync(sidecar, "utf8"), newSidecar);
    assert.equal(existsSync(`${path}.lock`), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P30 anchor store: corrupt and mismatched sidecars fail closed with stable codes, and a legacy ledger adopts a sidecar", { skip: process.platform === "win32" }, () => {
  const { dir, path } = tempLedger();
  const sidecar = `${path}.highwater.json`;
  const anchors = makeAnchors();
  const policy = makePolicy(anchors);
  try {
    let store = openStore(path, policy);
    store.accept(signCheckpoint(makePayload(), anchors), { stateRoot: ROOT_A });
    store.close();
    const ledgerText = readFileSync(path, "utf8");
    const sidecarText = readFileSync(sidecar, "utf8");

    // Existing anchor floors predate the sidecar: a valid legacy ledger is
    // adopted on open and gets a fresh sidecar at its current sequence.
    const missingSidecarPath = join(dir, "missing-sidecar.jsonl");
    writeFileSync(missingSidecarPath, ledgerText, { mode: 0o600 });
    const adopted = openStore(missingSidecarPath, policy);
    assert.equal(adopted.size, 1);
    adopted.close();
    assert.equal(JSON.parse(readFileSync(`${missingSidecarPath}.highwater.json`, "utf8")).sequence, 1);

    const corruptSidecarPath = join(dir, "corrupt-sidecar.jsonl");
    writeFileSync(corruptSidecarPath, ledgerText, { mode: 0o600 });
    writeFileSync(`${corruptSidecarPath}.highwater.json`, "{broken", { mode: 0o600 });
    assert.throws(
      () => openStore(corruptSidecarPath, policy),
      (error) => error.code === "ANCHOR_STORE_SIDECAR_CORRUPT",
    );

    // A different valid ledger at the same sequence but different checkpoint bytes
    // must not open under the original sidecar's state hash.
    const otherPath = join(dir, "other-ledger.jsonl");
    const other = openStore(otherPath, policy);
    other.accept(signCheckpoint(makePayload({ height: 200, blockHash: BLOCK_B }), anchors), { stateRoot: ROOT_A });
    other.close();
    copyFileSync(sidecar, `${otherPath}.highwater.json`);
    assert.throws(
      () => openStore(otherPath, policy),
      (error) => error.code === "ANCHOR_STORE_STATE_HASH_MISMATCH",
    );

    // The original ledger and sidecar remain valid.
    store = openStore(path, policy);
    assert.equal(store.highest.payload.counter, 1);
    assert.equal(store.size, 1);
    store.close();
    assert.equal(readFileSync(sidecar, "utf8"), sidecarText);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P30 anchor store: one checkpoint ahead of the sidecar is the crash window, is accepted and repairs the sidecar", { skip: process.platform === "win32" }, () => {
  const { dir, path } = tempLedger();
  const sidecar = `${path}.highwater.json`;
  const anchors = makeAnchors();
  const policy = makePolicy(anchors);
  try {
    let store = openStore(path, policy);
    const first = store.accept(signCheckpoint(makePayload(), anchors), { stateRoot: ROOT_A });
    const sidecarAfterFirst = readFileSync(sidecar, "utf8");
    const second = signCheckpoint(makePayload({
      counter: 2,
      height: 101,
      blockHash: BLOCK_B,
      stateRoot: ROOT_B,
      previousCheckpointHash: first.hash,
    }), anchors);
    store.accept(second, { stateRoot: ROOT_B });
    store.close();

    // Simulate a crash after the ledger append but before the sidecar rename.
    writeFileSync(sidecar, sidecarAfterFirst, { mode: 0o600 });
    store = openStore(path, policy);
    assert.equal(store.size, 2);
    assert.equal(store.highest.payload.counter, 2);
    store.close();
    assert.equal(JSON.parse(readFileSync(sidecar, "utf8")).sequence, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
