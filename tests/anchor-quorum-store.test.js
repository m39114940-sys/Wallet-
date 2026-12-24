import { test } from "node:test";
import assert from "node:assert/strict";
import {
  generateKeyPairSync,
  sign as signEd25519,
} from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AnchorQuorumStore,
  anchorCheckpointHash,
  anchorCheckpointSigningBytes,
  anchorRevocationSigningBytes,
  validateAnchorPolicy,
  verifyAnchorCheckpoint,
} from "../node/anchor-quorum-store.js";

const CHAIN = "snn-anchor-quorum-test";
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

function signCheckpoint(payload, anchors, indices = [0, 1, 2], signatureOverrides = {}) {
  const bytes = anchorCheckpointSigningBytes(payload);
  return {
    payload,
    signatures: indices.map((index) => {
      const anchor = anchors[index];
      const signature = signatureOverrides[index] ??
        signEd25519(null, bytes, anchor.privateKey).toString("hex");
      return { anchorId: anchor.anchorId, signature };
    }),
  };
}

function tempLedger() {
  const dir = mkdtempSync(join(tmpdir(), "snn-anchor-quorum-"));
  return { dir, path: join(dir, "anchor-checkpoints.jsonl") };
}

function openStore(path, policy, extra = {}) {
  return new AnchorQuorumStore(path, {
    policy,
    chainId: CHAIN,
    genesisHash: GENESIS,
    ...extra,
  });
}

function assertRejectCode(envelope, policy, code, extra = {}) {
  assert.throws(
    () => verifyAnchorCheckpoint(envelope, {
      policy,
      chainId: CHAIN,
      genesisHash: GENESIS,
      stateRoot: ROOT_A,
      highest: null,
      ...extra,
    }),
    { code },
  );
}

test("valid majority checkpoint persists, reopens, and advances with hash continuity", { skip: process.platform === "win32" }, () => {
  const { dir, path } = tempLedger();
  const anchors = makeAnchors(4);
  const policy = makePolicy(anchors, 3);
  try {
    let store = openStore(path, policy);
    const first = signCheckpoint(makePayload(), anchors, [0, 1, 2]);
    const acceptedFirst = store.accept(first, { stateRoot: ROOT_A });
    assert.equal(acceptedFirst.payload.counter, 1);
    assert.equal(acceptedFirst.hash, anchorCheckpointHash(first.payload));
    assert.equal(store.size, 1);
    assert.deepEqual(store.readHighest(), acceptedFirst);
    store.close();

    store = openStore(path, policy);
    assert.deepEqual(store.highest, acceptedFirst);
    const secondPayload = makePayload({
      counter: 2,
      height: 101,
      blockHash: BLOCK_B,
      stateRoot: ROOT_B,
      previousCheckpointHash: acceptedFirst.hash,
    });
    const second = signCheckpoint(secondPayload, anchors, [0, 1, 2, 3]);
    const acceptedSecond = store.accept(second, { stateRoot: ROOT_B });
    assert.equal(acceptedSecond.payload.counter, 2);
    assert.equal(acceptedSecond.payload.previousCheckpointHash, acceptedFirst.hash);
    assert.equal(store.size, 2);
    store.close();

    store = openStore(path, policy);
    assert.deepEqual(store.highest, acceptedSecond);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("quorum shortfall is rejected and leaves the store unchanged", { skip: process.platform === "win32" }, () => {
  const { dir, path } = tempLedger();
  const anchors = makeAnchors(4);
  const policy = makePolicy(anchors, 3);
  try {
    const store = openStore(path, policy);
    const short = signCheckpoint(makePayload(), anchors, [0, 1]);
    assertRejectCode(short, policy, "ANCHOR_QUORUM_SHORTFALL");
    assert.throws(() => store.accept(short, { stateRoot: ROOT_A }), { code: "ANCHOR_QUORUM_SHORTFALL" });
    assert.equal(store.highest, null);
    assert.equal(store.size, 0);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("duplicate signer, unknown signer, invalid signatures, and payload tamper fail closed", { skip: process.platform === "win32" }, () => {
  const { dir, path } = tempLedger();
  const anchors = makeAnchors(4);
  const stranger = makeAnchors(1);
  const policy = makePolicy(anchors, 3);
  try {
    const store = openStore(path, policy);
    const payload = makePayload();
    const duplicate = signCheckpoint(payload, anchors, [0, 0, 1, 2]);
    assertRejectCode(duplicate, policy, "ANCHOR_DUPLICATE_SIGNER");

    const unknownEnvelope = signCheckpoint(payload, anchors, [0, 1, 2]);
    unknownEnvelope.signatures[2] = {
      anchorId: "anchor-outsider",
      signature: signEd25519(null, anchorCheckpointSigningBytes(payload), stranger[0].privateKey).toString("hex"),
    };
    assertRejectCode(unknownEnvelope, policy, "ANCHOR_UNKNOWN_SIGNER");

    const invalidSignature = signCheckpoint(payload, anchors, [0, 1, 2]);
    invalidSignature.signatures[1].signature = "00".repeat(64);
    assertRejectCode(invalidSignature, policy, "ANCHOR_SIGNATURE_INVALID");

    const tampered = signCheckpoint(payload, anchors, [0, 1, 2]);
    tampered.payload = { ...payload, stateRoot: ROOT_B };
    assertRejectCode(tampered, policy, "ANCHOR_SIGNATURE_INVALID", { stateRoot: ROOT_B });

    assert.throws(() => store.accept(duplicate, { stateRoot: ROOT_A }), { code: "ANCHOR_DUPLICATE_SIGNER" });
    assert.throws(() => store.accept(unknownEnvelope, { stateRoot: ROOT_A }), { code: "ANCHOR_UNKNOWN_SIGNER" });
    assert.throws(() => store.accept(invalidSignature, { stateRoot: ROOT_A }), { code: "ANCHOR_SIGNATURE_INVALID" });
    assert.throws(() => store.accept(tampered, { stateRoot: ROOT_B }), { code: "ANCHOR_SIGNATURE_INVALID" });
    assert.equal(store.size, 0);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("state root mismatch is rejected", { skip: process.platform === "win32" }, () => {
  const { dir, path } = tempLedger();
  const anchors = makeAnchors(4);
  const policy = makePolicy(anchors, 3);
  try {
    const store = openStore(path, policy);
    const envelope = signCheckpoint(makePayload({ stateRoot: ROOT_A }), anchors, [0, 1, 2]);
    assertRejectCode(envelope, policy, "ANCHOR_STATE_ROOT_MISMATCH", { stateRoot: ROOT_B });
    assert.throws(() => store.accept(envelope, { stateRoot: ROOT_B }), { code: "ANCHOR_STATE_ROOT_MISMATCH" });
    assert.equal(store.highest, null);
    assert.equal(store.size, 0);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("wrong chain ID, genesis hash, or anchor-set version is rejected", { skip: process.platform === "win32" }, () => {
  const { dir, path } = tempLedger();
  const anchors = makeAnchors(4);
  const policy = makePolicy(anchors, 3);
  try {
    const store = openStore(path, policy);
    const wrongChain = signCheckpoint(makePayload({ chainId: "other-chain" }), anchors, [0, 1, 2]);
    assertRejectCode(wrongChain, policy, "ANCHOR_CHAIN_MISMATCH");
    const wrongGenesis = signCheckpoint(makePayload({ genesisHash: "22".repeat(32) }), anchors, [0, 1, 2]);
    assertRejectCode(wrongGenesis, policy, "ANCHOR_CHAIN_MISMATCH");
    const wrongVersion = signCheckpoint(makePayload({ anchorSetVersion: 2 }), anchors, [0, 1, 2]);
    assertRejectCode(wrongVersion, policy, "ANCHOR_POLICY_VERSION_MISMATCH");
    for (const envelope of [wrongChain, wrongGenesis, wrongVersion]) {
      assert.throws(() => store.accept(envelope, { stateRoot: ROOT_A }));
    }
    assert.equal(store.size, 0);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("duplicate and stale checkpoints are rejected without changing highest", { skip: process.platform === "win32" }, () => {
  const { dir, path } = tempLedger();
  const anchors = makeAnchors(4);
  const policy = makePolicy(anchors, 3);
  try {
    const store = openStore(path, policy);
    const firstEnvelope = signCheckpoint(makePayload(), anchors, [0, 1, 2]);
    const first = store.accept(firstEnvelope, { stateRoot: ROOT_A });
    assert.throws(() => store.accept(firstEnvelope, { stateRoot: ROOT_A }), {
      code: "ANCHOR_CHECKPOINT_DUPLICATE",
    });
    const secondEnvelope = signCheckpoint(makePayload({
      counter: 2,
      height: 101,
      blockHash: BLOCK_B,
      stateRoot: ROOT_B,
      previousCheckpointHash: first.hash,
    }), anchors, [0, 1, 2]);
    store.accept(secondEnvelope, { stateRoot: ROOT_B });
    assert.throws(() => store.accept(firstEnvelope, { stateRoot: ROOT_A }), {
      code: "ANCHOR_CHECKPOINT_STALE",
    });
    assert.equal(store.highest.payload.counter, 2);
    assert.equal(store.size, 2);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("equivocation at the same counter is rejected even with a full quorum", { skip: process.platform === "win32" }, () => {
  const { dir, path } = tempLedger();
  const anchors = makeAnchors(4);
  const policy = makePolicy(anchors, 3);
  try {
    const store = openStore(path, policy);
    const first = store.accept(signCheckpoint(makePayload({ stateRoot: ROOT_A, blockHash: BLOCK_A }), anchors, [0, 1, 2]), {
      stateRoot: ROOT_A,
    });
    const conflicting = signCheckpoint(makePayload({ stateRoot: ROOT_B, blockHash: BLOCK_B }), anchors, [0, 1, 2, 3]);
    assertRejectCode(conflicting, policy, "ANCHOR_CHECKPOINT_EQUIVOCATION", {
      stateRoot: ROOT_B,
      highest: store.highest,
    });
    assert.throws(() => store.accept(conflicting, { stateRoot: ROOT_B }), {
      code: "ANCHOR_CHECKPOINT_EQUIVOCATION",
    });
    assert.equal(store.highest.hash, first.hash);
    assert.equal(store.highest.payload.stateRoot, ROOT_A);
    assert.equal(store.size, 1);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bad previous-checkpoint linkage is rejected for first and later checkpoints", { skip: process.platform === "win32" }, () => {
  const { dir, path } = tempLedger();
  const anchors = makeAnchors(4);
  const policy = makePolicy(anchors, 3);
  try {
    const store = openStore(path, policy);
    const badFirst = signCheckpoint(makePayload({ previousCheckpointHash: "99".repeat(32) }), anchors, [0, 1, 2]);
    assertRejectCode(badFirst, policy, "ANCHOR_CHECKPOINT_PREVIOUS_MISMATCH");
    assert.throws(() => store.accept(badFirst, { stateRoot: ROOT_A }), {
      code: "ANCHOR_CHECKPOINT_PREVIOUS_MISMATCH",
    });

    const first = store.accept(signCheckpoint(makePayload(), anchors, [0, 1, 2]), { stateRoot: ROOT_A });
    const wrongLink = signCheckpoint(makePayload({
      counter: 2,
      height: 101,
      blockHash: BLOCK_B,
      stateRoot: ROOT_B,
      previousCheckpointHash: "99".repeat(32),
    }), anchors, [0, 1, 2]);
    assert.throws(() => store.accept(wrongLink, { stateRoot: ROOT_B }), {
      code: "ANCHOR_CHECKPOINT_PREVIOUS_MISMATCH",
    });
    assert.equal(store.highest.hash, first.hash);
    assert.equal(store.size, 1);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("anchor policy rejects weak threshold and non-independent anchors", () => {
  const anchors = makeAnchors(4);
  assert.throws(() => validateAnchorPolicy(makePolicy(anchors, 2)), {
    code: "ANCHOR_POLICY_THRESHOLD_INVALID",
  });
  assert.throws(() => validateAnchorPolicy(makePolicy(anchors.slice(0, 2), 2)), {
    code: "ANCHOR_POLICY_INVALID",
  });
  const duplicateOperator = makePolicy(anchors, 3);
  duplicateOperator.anchors[1].operatorId = duplicateOperator.anchors[0].operatorId;
  assert.throws(() => validateAnchorPolicy(duplicateOperator), {
    code: "ANCHOR_POLICY_INDEPENDENCE_INVALID",
  });
  const duplicateKey = makePolicy(anchors, 3);
  duplicateKey.anchors[1].publicKey = duplicateKey.anchors[0].publicKey;
  assert.throws(() => validateAnchorPolicy(duplicateKey), {
    code: "ANCHOR_POLICY_INDEPENDENCE_INVALID",
  });
  const duplicateId = makePolicy(anchors, 3);
  duplicateId.anchors[1].anchorId = duplicateId.anchors[0].anchorId;
  assert.throws(() => validateAnchorPolicy(duplicateId), {
    code: "ANCHOR_POLICY_INDEPENDENCE_INVALID",
  });
});

test("tampered or partial store files fail closed on reopen", { skip: process.platform === "win32" }, () => {
  const { dir, path } = tempLedger();
  const anchors = makeAnchors(4);
  const policy = makePolicy(anchors, 3);
  try {
    let store = openStore(path, policy);
    store.accept(signCheckpoint(makePayload(), anchors, [0, 1, 2]), { stateRoot: ROOT_A });
    store.close();
    const original = readFileSync(path, "utf8");
    assert.equal(original.endsWith("\n"), true);

    writeFileSync(path, original.slice(0, -1));
    assert.throws(() => openStore(path, policy), { code: "ANCHOR_STORE_CORRUPT" });

    const tampered = original.replace(ROOT_A, ROOT_B);
    assert.notEqual(tampered, original);
    writeFileSync(path, tampered);
    assert.throws(() => openStore(path, policy), { code: "ANCHOR_STORE_CORRUPT" });

    const record = JSON.parse(original);
    record.recordHash = "00".repeat(32);
    writeFileSync(path, JSON.stringify(record) + "\n");
    assert.throws(() => openStore(path, policy), { code: "ANCHOR_STORE_CORRUPT" });

    writeFileSync(path, original);
    store = openStore(path, policy);
    assert.equal(store.highest.payload.counter, 1);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a second writer is locked out and a stale lock fails closed", { skip: process.platform === "win32" }, () => {
  const { dir, path } = tempLedger();
  const anchors = makeAnchors(4);
  const policy = makePolicy(anchors, 3);
  try {
    const first = openStore(path, policy);
    assert.throws(() => openStore(path, policy), { code: "ANCHOR_STORE_LOCKED" });
    first.accept(signCheckpoint(makePayload(), anchors, [0, 1, 2]), { stateRoot: ROOT_A });
    first.close();
    writeFileSync(`${path}.lock`, "stale-lock\n");
    assert.throws(() => openStore(path, policy), { code: "ANCHOR_STORE_LOCKED" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed write leaves no checkpoint and poisons the open store", { skip: process.platform === "win32" }, () => {
  const { dir, path } = tempLedger();
  const anchors = makeAnchors(4);
  const policy = makePolicy(anchors, 3);
  const fs = createRequire(import.meta.url)("node:fs");
  const originalWrite = fs.writeSync;
  try {
    let store = openStore(path, policy);
    const envelope = signCheckpoint(makePayload(), anchors, [0, 1, 2]);
    fs.writeSync = () => { throw new Error("simulated write failure"); };
    syncBuiltinESMExports();
    try {
      assert.throws(() => store.accept(envelope, { stateRoot: ROOT_A }), {
        code: "ANCHOR_STORE_WRITE_FAILED",
      });
    } finally {
      fs.writeSync = originalWrite;
      syncBuiltinESMExports();
    }
    assert.equal(store.highest, null);
    assert.equal(store.size, 0);
    assert.throws(() => store.accept(envelope, { stateRoot: ROOT_A }), {
      code: "ANCHOR_STORE_POISONED",
    });
    store.close();

    store = openStore(path, policy);
    assert.equal(store.highest, null);
    assert.equal(store.size, 0);
    store.accept(envelope, { stateRoot: ROOT_A });
    assert.equal(store.size, 1);
    store.close();
  } finally {
    fs.writeSync = originalWrite;
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeRevocation(anchor, {
  keyEpoch = 1,
  revokedAt = "2026-12-23T00:00:00.000Z",
  reason = "test revocation",
  signature,
} = {}) {
  const unsigned = {
    anchorId: anchor.anchorId,
    keyEpoch,
    publicKey: anchor.publicKey,
    revokedAt,
    reason,
  };
  return {
    ...unsigned,
    selfSignature: signature ??
      signEd25519(null, anchorRevocationSigningBytes(unsigned), anchor.privateKey).toString("hex"),
  };
}

test("revoked anchor signatures do not count and remaining quorum shortfall fails closed", { skip: process.platform === "win32" }, () => {
  const { dir, path } = tempLedger();
  const anchors = makeAnchors(4);
  const policy = makePolicy(anchors, 3);
  const revocations = [makeRevocation(anchors[0])];
  try {
    const envelope = signCheckpoint(makePayload(), anchors, [0, 1, 2]);
    assertRejectCode(envelope, policy, "ANCHOR_QUORUM_SHORTFALL", { revocations });
    const store = openStore(path, policy, { revocations });
    assert.throws(() => store.accept(envelope, { stateRoot: ROOT_A }), {
      code: "ANCHOR_QUORUM_SHORTFALL",
    });
    assert.equal(store.highest, null);
    assert.equal(store.size, 0);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("revocation does not break a checkpoint that still meets quorum", { skip: process.platform === "win32" }, () => {
  const { dir, path } = tempLedger();
  const anchors = makeAnchors(4);
  const policy = makePolicy(anchors, 3);
  const revocations = [makeRevocation(anchors[0])];
  try {
    const envelope = signCheckpoint(makePayload(), anchors, [0, 1, 2, 3]);
    const verified = verifyAnchorCheckpoint(envelope, {
      policy,
      chainId: CHAIN,
      genesisHash: GENESIS,
      stateRoot: ROOT_A,
      highest: null,
      revocations,
    });
    assert.deepEqual(verified.signers, ["anchor-2", "anchor-3", "anchor-4"]);
    assert.deepEqual(verified.revokedSigners, ["anchor-1"]);

    let store = openStore(path, policy, { revocations });
    const accepted = store.accept(envelope, { stateRoot: ROOT_A });
    assert.equal(accepted.payload.counter, 1);
    assert.equal(store.size, 1);
    store.close();

    store = openStore(path, policy, { revocations });
    assert.equal(store.highest.payload.counter, 1);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("malformed, forged, duplicate, unknown, and mismatched revocations fail closed", { skip: process.platform === "win32" }, () => {
  const { dir, path } = tempLedger();
  const anchors = makeAnchors(4);
  const stranger = makeAnchors(1)[0];
  const policy = makePolicy(anchors, 3);
  const envelope = signCheckpoint(makePayload(), anchors, [0, 1, 2]);
  const verify = (revocations) => verifyAnchorCheckpoint(envelope, {
    policy,
    chainId: CHAIN,
    genesisHash: GENESIS,
    stateRoot: ROOT_A,
    highest: null,
    revocations,
  });
  try {
    const forged = makeRevocation(anchors[0]);
    forged.reason = "changed after signing";
    assert.throws(() => verify([forged]), { code: "ANCHOR_REVOCATION_SIGNATURE_INVALID" });
    assert.throws(() => verify([makeRevocation({ ...stranger, anchorId: "anchor-outsider" })]), {
      code: "ANCHOR_REVOCATION_UNKNOWN_ANCHOR",
    });
    assert.throws(() => verify([makeRevocation(anchors[0]), makeRevocation(anchors[0])]), {
      code: "ANCHOR_REVOCATION_DUPLICATE",
    });
    const wrongKey = makeRevocation(anchors[0]);
    wrongKey.publicKey = anchors[1].publicKey;
    assert.throws(() => verify([wrongKey]), { code: "ANCHOR_REVOCATION_KEY_MISMATCH" });
    assert.throws(() => verify("bad"), { code: "ANCHOR_REVOCATION_INVALID" });
    assert.throws(() => verify([{ ...makeRevocation(anchors[0]), extra: true }]), {
      code: "ANCHOR_REVOCATION_INVALID",
    });
    assert.throws(() => verify([makeRevocation(anchors[0], { signature: "00".repeat(64) })]), {
      code: "ANCHOR_REVOCATION_SIGNATURE_INVALID",
    });
    assert.throws(() => openStore(path, policy, { revocations: [forged] }), {
      code: "ANCHOR_REVOCATION_SIGNATURE_INVALID",
    });
    assert.equal(verify([]).payload.counter, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("malformed or accessor-backed checkpoint inputs fail closed without invoking getters", () => {
  const anchors = makeAnchors(4);
  const policy = makePolicy(anchors, 3);
  let getterCalls = 0;
  const envelope = {};
  Object.defineProperty(envelope, "payload", {
    enumerable: true,
    get() {
      getterCalls += 1;
      return makePayload();
    },
  });
  Object.defineProperty(envelope, "signatures", {
    enumerable: true,
    get() {
      getterCalls += 1;
      return [];
    },
  });
  assertRejectCode(envelope, policy, "ANCHOR_CHECKPOINT_INVALID");
  assert.equal(getterCalls, 0);

  assertRejectCode({ payload: makePayload(), signatures: [], extra: true }, policy, "ANCHOR_CHECKPOINT_INVALID");
  assertRejectCode({ payload: { ...makePayload(), counter: 0 }, signatures: [] }, policy, "ANCHOR_CHECKPOINT_INVALID");
  assertRejectCode({ payload: makePayload(), signatures: "bad" }, policy, "ANCHOR_CHECKPOINT_INVALID");
});
