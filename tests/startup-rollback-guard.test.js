import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as signEd25519 } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AnchorQuorumStore,
  anchorCheckpointHash,
  anchorCheckpointSigningBytes,
  anchorRevocationSigningBytes,
} from "../node/anchor-quorum-store.js";
import { runStartupRollbackGuard } from "../node/startup-rollback-guard.js";

const CHAIN = "snn-startup-rollback-guard-test";
const GENESIS_HASH = "11".repeat(32);
const ROOT = "aa".repeat(32);
const BLOCK = "cc".repeat(32);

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
    genesisHash: GENESIS_HASH,
    counter: 1,
    height: 100,
    blockHash: BLOCK,
    stateRoot: ROOT,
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

function makeRevocation(anchor, {
  keyEpoch = 1,
  revokedAt = "2026-12-23T00:00:00.000Z",
  reason = "test revocation",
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
    selfSignature: signEd25519(null, anchorRevocationSigningBytes(unsigned), anchor.privateKey).toString("hex"),
  };
}

function makeCheckpointChain(anchors, count = 2, options = {}) {
  const chain = [];
  let previousCheckpointHash = null;
  for (let counter = 1; counter <= count; counter += 1) {
    const payload = makePayload({
      counter,
      height: 100 + counter,
      stateRoot: ROOT,
      ...(options.payloadOverrides ?? {}),
      previousCheckpointHash,
    });
    const envelope = signCheckpoint(payload, anchors, options.indices ?? [0, 1, 2], options.signatureOverrides ?? {});
    previousCheckpointHash = anchorCheckpointHash(payload);
    chain.push(envelope);
  }
  return chain;
}

function writeCheckpoint(dir, name, envelope) {
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(envelope));
  return path;
}

function makeWorkspace(anchors, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "snn-startup-guard-"));
  const policy = makePolicy(anchors, 3, 1);
  const chain = makeCheckpointChain(anchors, options.count ?? 2);
  return {
    dir,
    policy,
    chain,
    checkpointPath: writeCheckpoint(dir, "checkpoint.json", chain[options.checkpointIndex ?? chain.length - 1]),
    ledgerPath: join(dir, "anchor-checkpoints.jsonl"),
  };
}

function guardConfig(workspace, extra = {}) {
  return {
    enabled: true,
    checkpointPath: workspace.checkpointPath,
    policy: workspace.policy,
    ledgerPath: workspace.ledgerPath,
    ...extra,
  };
}

function run(workspace, extra = {}) {
  return runStartupRollbackGuard({
    dataDir: workspace.dir,
    chainId: CHAIN,
    genesisHash: GENESIS_HASH,
    guard: guardConfig(workspace, extra),
  });
}

function runCheckpoint(workspace, index, extra = {}) {
  workspace.checkpointPath = writeCheckpoint(workspace.dir, `checkpoint-${index + 1}.json`, workspace.chain[index]);
  return run(workspace, extra);
}

function seedFloor(workspace, index, extra = {}) {
  let result;
  for (let i = 0; i <= index; i += 1) result = runCheckpoint(workspace, i, extra);
  return result;
}

function reopenFloor(path, policy, chainId = CHAIN, genesisHash = GENESIS_HASH) {
  const store = new AnchorQuorumStore(path, {
    policy,
    chainId,
    genesisHash,
  });
  try {
    return store.readHighest();
  } finally {
    store.close();
  }
}

test("rollback detected when the stored floor is below the signed checkpoint", { skip: process.platform === "win32" }, () => {
  const anchors = makeAnchors(4);
  const workspace = makeWorkspace(anchors, { count: 4, checkpointIndex: 3 });
  try {
    // Seed a floor at checkpoint 2, while checkpoint 4 links to checkpoint 3.
    seedFloor(workspace, 1);
    // The current checkpoint is 4; floor 2 cannot continue to 4.
    workspace.checkpointPath = writeCheckpoint(workspace.dir, "checkpoint-4.json", workspace.chain[3]);
    assert.throws(() => run(workspace), (error) => {
      assert.equal(error.code, "STARTUP_ROLLBACK_DETECTED");
      assert.match(error.message, /stored security counter 2 is below checkpoint counter 4/);
      return true;
    });
    // The failed startup must not modify the floor.
    assert.equal(reopenFloor(workspace.ledgerPath, workspace.policy).payload.counter, 2);
  } finally {
    rmSync(workspace.dir, { recursive: true, force: true });
  }
});

test("rollback detected when an explicit node security counter is below the checkpoint counter", { skip: process.platform === "win32" }, () => {
  const anchors = makeAnchors(4);
  const workspace = makeWorkspace(anchors, { count: 1, checkpointIndex: 0 });
  try {
    assert.throws(() => run(workspace, { storedCounter: 0 }), (error) => {
      assert.equal(error.code, "STARTUP_ROLLBACK_DETECTED");
      return true;
    });
    assert.equal(existsSync(workspace.ledgerPath) ? reopenFloor(workspace.ledgerPath, workspace.policy) : null, null, "a rolled-back node must not record the checkpoint");
  } finally {
    rmSync(workspace.dir, { recursive: true, force: true });
  }
});

test("equal counter is accepted and does not append a duplicate floor", { skip: process.platform === "win32" }, () => {
  const anchors = makeAnchors(4);
  const workspace = makeWorkspace(anchors, { count: 2, checkpointIndex: 1 });
  try {
    seedFloor(workspace, 1);
    workspace.checkpointPath = writeCheckpoint(workspace.dir, "checkpoint-2.json", workspace.chain[1]);
    const second = run(workspace);
    assert.equal(second.status, "accepted");
    assert.equal(second.advanced, false);
    assert.equal(second.floorCounter, 2);
    assert.equal(readFileSync(workspace.ledgerPath, "utf8").trim().split("\n").length, 2);
    assert.equal(reopenFloor(workspace.ledgerPath, workspace.policy).payload.counter, 2);
  } finally {
    rmSync(workspace.dir, { recursive: true, force: true });
  }
});

test("a higher recorded floor accepts an older valid checkpoint without lowering the floor", { skip: process.platform === "win32" }, () => {
  const anchors = makeAnchors(4);
  const workspace = makeWorkspace(anchors, { count: 2, checkpointIndex: 1 });
  try {
    seedFloor(workspace, 1);
    workspace.checkpointPath = writeCheckpoint(workspace.dir, "checkpoint-1.json", workspace.chain[0]);
    const result = run(workspace);
    assert.equal(result.status, "accepted");
    assert.equal(result.advanced, false);
    assert.equal(result.staleCheckpoint, true);
    assert.equal(result.checkpointCounter, 1);
    assert.equal(result.floorCounter, 2);
    assert.equal(reopenFloor(workspace.ledgerPath, workspace.policy).payload.counter, 2);
  } finally {
    rmSync(workspace.dir, { recursive: true, force: true });
  }
});

test("a directly linked higher checkpoint advances the appended floor", { skip: process.platform === "win32" }, () => {
  const anchors = makeAnchors(4);
  const workspace = makeWorkspace(anchors, { count: 2, checkpointIndex: 0 });
  try {
    assert.equal(run(workspace).floorCounter, 1);
    workspace.checkpointPath = writeCheckpoint(workspace.dir, "checkpoint-2.json", workspace.chain[1]);
    const result = run(workspace);
    assert.equal(result.status, "accepted");
    assert.equal(result.advanced, true);
    assert.equal(result.floorCounter, 2);
    assert.equal(readFileSync(workspace.ledgerPath, "utf8").trim().split("\n").length, 2);
    assert.equal(reopenFloor(workspace.ledgerPath, workspace.policy).payload.counter, 2);
  } finally {
    rmSync(workspace.dir, { recursive: true, force: true });
  }
});

test("a corrupt checkpoint file fails closed and never touches the floor", () => {
  const anchors = makeAnchors(4);
  const workspace = makeWorkspace(anchors, { count: 1 });
  try {
    writeFileSync(workspace.checkpointPath, "{not valid json");
    assert.throws(() => run(workspace), (error) => {
      assert.equal(error.code, "STARTUP_ROLLBACK_GUARD_CHECKPOINT_CORRUPT");
      return true;
    });
    assert.equal(existsSync(workspace.ledgerPath), false);
  } finally {
    rmSync(workspace.dir, { recursive: true, force: true });
  }
});

test("a bad checkpoint signature fails closed", { skip: process.platform === "win32" }, () => {
  const anchors = makeAnchors(4);
  const workspace = makeWorkspace(anchors, { count: 1 });
  try {
    const bad = structuredClone(workspace.chain[0]);
    bad.signatures[1].signature = "00".repeat(64);
    workspace.checkpointPath = writeCheckpoint(workspace.dir, "bad-signature.json", bad);
    assert.throws(() => run(workspace), { code: "ANCHOR_SIGNATURE_INVALID" });
    assert.equal(reopenFloor(workspace.ledgerPath, workspace.policy), null);
  } finally {
    rmSync(workspace.dir, { recursive: true, force: true });
  }
});

test("revoked anchors are excluded and quorum shortfall fails closed at startup", { skip: process.platform === "win32" }, () => {
  const anchors = makeAnchors(4);
  const workspace = makeWorkspace(anchors, { count: 1 });
  try {
    const revocations = [makeRevocation(anchors[0])];
    // The checkpoint has signatures from anchors 1, 2, 3 (indices 0, 1, 2).
    // Revoking anchor 1 leaves only two non-revoked signatures for a 3-of-4 policy.
    assert.throws(() => run(workspace, { revocations }), (error) => {
      assert.equal(error.code, "ANCHOR_QUORUM_SHORTFALL");
      return true;
    });
    assert.equal(reopenFloor(workspace.ledgerPath, workspace.policy), null);

    // With all four signatures the same revocation is tolerated and still meets quorum.
    workspace.checkpointPath = writeCheckpoint(
      workspace.dir,
      "checkpoint-all-four.json",
      makeCheckpointChain(anchors, 1, { indices: [0, 1, 2, 3] })[0],
    );
    const accepted = run(workspace, { revocations });
    assert.equal(accepted.status, "accepted");
    assert.deepEqual(accepted.revokedSigners, ["anchor-1"]);
    assert.deepEqual(accepted.signers, ["anchor-2", "anchor-3", "anchor-4"]);
  } finally {
    rmSync(workspace.dir, { recursive: true, force: true });
  }
});

test("guard loads policy and manifest revocations from configured files", { skip: process.platform === "win32" }, () => {
  const anchors = makeAnchors(4);
  const workspace = makeWorkspace(anchors, { count: 1 });
  try {
    const policyPath = join(workspace.dir, "policy.json");
    const revocationsPath = join(workspace.dir, "manifest.json");
    writeFileSync(policyPath, JSON.stringify(workspace.policy));
    writeFileSync(revocationsPath, JSON.stringify({ revocations: [makeRevocation(anchors[0])] }));
    workspace.checkpointPath = writeCheckpoint(
      workspace.dir,
      "checkpoint-all-four.json",
      makeCheckpointChain(anchors, 1, { indices: [0, 1, 2, 3] })[0],
    );
    const result = runStartupRollbackGuard({
      dataDir: workspace.dir,
      chainId: CHAIN,
      genesisHash: GENESIS_HASH,
      guard: {
        enabled: true,
        checkpointPath: workspace.checkpointPath,
        policyPath,
        revocationsPath,
        ledgerPath: workspace.ledgerPath,
      },
    });
    assert.equal(result.floorCounter, 1);
    assert.deepEqual(result.revokedSigners, ["anchor-1"]);
  } finally {
    rmSync(workspace.dir, { recursive: true, force: true });
  }
});

test("missing checkpoint file fails closed when the guard is enabled", () => {
  const anchors = makeAnchors(4);
  const workspace = makeWorkspace(anchors, { count: 1 });
  try {
    workspace.checkpointPath = join(workspace.dir, "does-not-exist.json");
    assert.throws(() => run(workspace), (error) => {
      assert.equal(error.code, "STARTUP_ROLLBACK_GUARD_CHECKPOINT_MISSING");
      return true;
    });
    assert.equal(existsSync(workspace.ledgerPath), false);
  } finally {
    rmSync(workspace.dir, { recursive: true, force: true });
  }
});

test("guard off keeps the old behaviour and reads no checkpoint files", () => {
  for (const guard of [undefined, null, { enabled: false, checkpointPath: "/missing/checkpoint.json", policy: {} }]) {
    const result = runStartupRollbackGuard({
      dataDir: "/unused",
      chainId: CHAIN,
      genesisHash: GENESIS_HASH,
      guard,
    });
    assert.deepEqual(result, { enabled: false });
  }
});

test("accepted floor persists across restart and a second restart cannot lower it", { skip: process.platform === "win32" }, () => {
  const anchors = makeAnchors(4);
  const workspace = makeWorkspace(anchors, { count: 2, checkpointIndex: 1 });
  try {
    // First start records checkpoint 1; a later restart advances to checkpoint 2.
    assert.equal(runCheckpoint(workspace, 0).floorCounter, 1);
    assert.equal(reopenFloor(workspace.ledgerPath, workspace.policy).payload.counter, 1);
    assert.equal(runCheckpoint(workspace, 1).floorCounter, 2);
    assert.equal(reopenFloor(workspace.ledgerPath, workspace.policy).payload.counter, 2);
    // Restart with the same checkpoint: equal counter accepted, floor unchanged.
    const equal = runCheckpoint(workspace, 1);
    assert.equal(equal.advanced, false);
    assert.equal(equal.floorCounter, 2);
    // Restart with an older valid checkpoint: accepted only because the floor stays 2.
    const older = runCheckpoint(workspace, 0);
    assert.equal(older.floorCounter, 2);
    assert.equal(older.staleCheckpoint, true);
    assert.equal(reopenFloor(workspace.ledgerPath, workspace.policy).payload.counter, 2);
  } finally {
    rmSync(workspace.dir, { recursive: true, force: true });
  }
});

test("concurrent startup writers do not corrupt the floor", { skip: process.platform === "win32" }, async () => {
  const anchors = makeAnchors(4);
  const workspace = makeWorkspace(anchors, { count: 1 });
  const guardModule = new URL("../node/startup-rollback-guard.js", import.meta.url).href;
  const script = `
    import { runStartupRollbackGuard } from ${JSON.stringify(guardModule)};
    import { readFileSync } from "node:fs";
    const config = JSON.parse(readFileSync(process.argv[1], "utf8"));
    try {
      const result = runStartupRollbackGuard({
        dataDir: config.dir,
        chainId: config.chainId,
        genesisHash: config.genesisHash,
        guard: {
          enabled: true,
          checkpointPath: config.checkpointPath,
          policy: config.policy,
          ledgerPath: config.ledgerPath,
        },
      });
      console.log(JSON.stringify({ ok: true, floor: result.floorCounter }));
    } catch (error) {
      console.log(JSON.stringify({ ok: false, code: error.code ?? "UNKNOWN" }));
      process.exitCode = error.code === "ANCHOR_STORE_LOCKED" ? 0 : 1;
    }
  `;
  try {
    const configPath = join(workspace.dir, "worker-config.json");
    writeFileSync(configPath, JSON.stringify({
      dir: workspace.dir,
      chainId: CHAIN,
      genesisHash: GENESIS_HASH,
      checkpointPath: workspace.checkpointPath,
      policy: workspace.policy,
      ledgerPath: workspace.ledgerPath,
    }));
    const outputs = await Promise.all(Array.from({ length: 4 }, () => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script, configPath], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    })));
    for (const output of outputs) {
      assert.equal(output.code, 0, output.stderr);
      const parsed = JSON.parse(output.stdout.trim());
      if (parsed.ok) assert.equal(parsed.floor, 1);
      else assert.equal(parsed.code, "ANCHOR_STORE_LOCKED");
    }
    const floor = reopenFloor(workspace.ledgerPath, workspace.policy);
    assert.equal(floor.payload.counter, 1);
    const lines = readFileSync(workspace.ledgerPath, "utf8").trim().split("\n");
    assert.equal(lines.length, 1, "concurrent writers must append at most one floor record");
    for (const line of lines) assert.doesNotThrow(() => JSON.parse(line));
  } finally {
    rmSync(workspace.dir, { recursive: true, force: true });
  }
});

test("restoring an old floor backup is detected against a newer externally held checkpoint", { skip: process.platform === "win32" }, () => {
  const anchors = makeAnchors(4);
  const workspace = makeWorkspace(anchors, { count: 4, checkpointIndex: 3 });
  try {
    // Build an old floor at checkpoint 2 and save a copy of that old ledger.
    const oldDir = mkdtempSync(join(tmpdir(), "snn-startup-guard-backup-"));
    try {
      const oldLedger = join(oldDir, "backup.jsonl");
      const oldWorkspace = {
        ...workspace,
        dir: oldDir,
        ledgerPath: oldLedger,
      };
      seedFloor(oldWorkspace, 1);
      // Simulate restoring the whole old node data directory and its old floor.
      copyFileSync(oldLedger, workspace.ledgerPath);
      assert.equal(reopenFloor(workspace.ledgerPath, workspace.policy).payload.counter, 2);
      // The current checkpoint 4 links to 3, not the restored floor 2.
      assert.throws(() => run(workspace), { code: "STARTUP_ROLLBACK_DETECTED" });
    } finally {
      rmSync(oldDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(workspace.dir, { recursive: true, force: true });
  }
});
