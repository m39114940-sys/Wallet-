import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createPrivateKey, sign as signEd25519 } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  anchorCheckpointSigningBytes,
  verifyAnchorCheckpoint,
} from "../node/anchor-quorum-store.js";

const CLI = join(process.cwd(), "scripts", "anchor-key-tool.js");
const CREATED_AT = "2026-12-23T00:00:00.000Z";
const REVOKED_AT = "2026-12-24T00:00:00.000Z";

function runTool(args) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
}

function ok(args) {
  const result = runTool(args);
  assert.equal(result.status, 0, `command failed: ${args.join(" ")}\n${result.stderr}`);
  return JSON.parse(result.stdout);
}

function fails(args, code) {
  const result = runTool(args);
  assert.notEqual(result.status, 0, `command unexpectedly succeeded: ${args.join(" ")}`);
  assert.match(result.stderr, new RegExp(`"code":"${code}"`));
  return result;
}

function tempDir() {
  return mkdtempSync(join(tmpdir(), "snn-anchor-key-tool-"));
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function writeJson(path, value, mode = 0o644) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode });
  chmodSync(path, mode);
}

function generate(dir, name, {
  anchorId,
  operatorId = anchorId.replace("anchor", "operator"),
  operatorName = `Operator ${anchorId}`,
  epoch = 1,
  createdAt = CREATED_AT,
} = {}) {
  const keyFile = join(dir, `${name}.key.json`);
  const output = ok([
    "generate",
    "--key-file", keyFile,
    "--anchor-id", anchorId,
    "--operator-id", operatorId,
    "--operator-name", operatorName,
    "--epoch", String(epoch),
    "--created-at", createdAt,
  ]);
  return { keyFile, output };
}

function makeEntry(dir, name, keyFile, createdAt) {
  const entryFile = join(dir, `${name}.entry.json`);
  const args = ["entry", "--key-file", keyFile, "--out", entryFile];
  if (createdAt !== undefined) args.push("--created-at", createdAt);
  ok(args);
  return entryFile;
}

function initManifest(dir, name, entryFiles) {
  const manifestFile = join(dir, `${name}.manifest.json`);
  ok(["init", "--out", manifestFile, ...entryFiles.flatMap((path) => ["--entry", path])]);
  return manifestFile;
}

function setupAnchors(dir, count = 3) {
  const keys = [];
  const entries = [];
  for (let index = 1; index <= count; index += 1) {
    const key = generate(dir, `key${index}`, { anchorId: `anchor-${index}` });
    keys.push(key);
    entries.push(makeEntry(dir, `entry${index}`, key.keyFile));
  }
  return { keys, entries, manifestFile: initManifest(dir, "manifest", entries) };
}

test("generate writes a 0600 Ed25519 key file and never prints secret material", () => {
  const dir = tempDir();
  try {
    const { keyFile, output } = generate(dir, "key1", { anchorId: "anchor-1" });
    if (process.platform !== "win32") assert.equal(statSync(keyFile).mode & 0o777, 0o600); // Windows has no POSIX mode bits
    const keyRecord = readJson(keyFile);
    assert.equal(keyRecord.protocol, "SNN-ANCHOR-KEY-V1");
    assert.equal(keyRecord.anchorId, "anchor-1");
    assert.equal(keyRecord.keyEpoch, 1);
    assert.match(keyRecord.publicKey, /^[0-9a-f]{64}$/);
    assert.match(keyRecord.privateKeyPem, /BEGIN PRIVATE KEY/);
    assert.equal(output.publicKey, keyRecord.publicKey);
    const stdout = JSON.stringify(output);
    assert.doesNotMatch(stdout, /PRIVATE KEY|privateKey|privateKeyPem/);
    assert.equal(stdout.includes(keyRecord.privateKeyPem.split("\n")[1]), false);

    fails([
      "generate",
      "--key-file", keyFile,
      "--anchor-id", "anchor-1",
      "--operator-id", "operator-1",
      "--operator-name", "Operator anchor-1",
    ], "ANCHOR_OUTPUT_EXISTS");

    if (process.platform !== "win32") {
      chmodSync(keyFile, 0o644);
      fails(["entry", "--key-file", keyFile], "ANCHOR_KEY_FILE_INVALID");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("entry produces a public self-signed provisioning entry without secret material", () => {
  const dir = tempDir();
  try {
    const { keyFile } = generate(dir, "key1", {
      anchorId: "anchor-1",
      operatorId: "operator-1",
      operatorName: "Operator One",
    });
    const output = ok(["entry", "--key-file", keyFile]);
    assert.equal(output.protocol, "SNN-ANCHOR-MANIFEST-ENTRY-V1");
    assert.equal(output.anchorId, "anchor-1");
    assert.equal(output.operatorId, "operator-1");
    assert.equal(output.operatorName, "Operator One");
    assert.equal(output.createdAt, CREATED_AT);
    assert.equal(output.keyEpoch, 1);
    assert.match(output.selfSignature, /^[0-9a-f]{128}$/);
    const stdout = JSON.stringify(output);
    assert.equal(stdout.includes("PRIVATE KEY"), false);
    assert.equal(Object.hasOwn(output, "privateKeyPem"), false);

    // Any change to signed entry fields must fail the self-signature check.
    const tampered = { ...output, operatorName: "Someone Else" };
    const tamperedFile = join(dir, "tampered.entry.json");
    writeJson(tamperedFile, tampered);
    fails(["init", "--out", join(dir, "bad.manifest.json"), "--entry", tamperedFile], "ANCHOR_MANIFEST_SIGNATURE_INVALID");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("init and verify accept a valid manifest and report anchors", () => {
  const dir = tempDir();
  try {
    const { manifestFile } = setupAnchors(dir, 3);
    const manifest = readJson(manifestFile);
    assert.equal(manifest.protocol, "SNN-ANCHOR-MANIFEST-V1");
    assert.equal(manifest.revision, 1);
    assert.equal(manifest.entries.length, 3);
    assert.deepEqual(manifest.revocations, []);
    const summary = ok(["verify", "--manifest", manifestFile]);
    assert.equal(summary.valid, true);
    assert.equal(summary.revision, 1);
    assert.equal(summary.anchors.length, 3);
    assert.deepEqual(summary.anchors.map((anchor) => anchor.anchorId), ["anchor-1", "anchor-2", "anchor-3"]);
    assert.equal(summary.anchors.every((anchor) => anchor.currentEpoch === 1 && !anchor.revoked), true);
    assert.equal(JSON.stringify(manifest).includes("PRIVATE KEY"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("manifest verification rejects duplicate anchor ids and replayed epochs", () => {
  const dir = tempDir();
  try {
    const first = generate(dir, "key1", { anchorId: "anchor-1" });
    const firstEntry = makeEntry(dir, "entry1", first.keyFile);
    const second = generate(dir, "key1-dup", {
      anchorId: "anchor-1",
      operatorId: "operator-1",
      operatorName: "Operator anchor-1",
    });
    const secondEntry = makeEntry(dir, "entry1-dup", second.keyFile);
    fails([
      "init", "--out", join(dir, "dup.manifest.json"),
      "--entry", firstEntry, "--entry", secondEntry,
    ], "ANCHOR_MANIFEST_EPOCH_REPLAY");

    const manifestFile = initManifest(dir, "manifest", [firstEntry]);
    const manifest = readJson(manifestFile);
    const replayed = { ...manifest, entries: [manifest.entries[0], readJson(secondEntry)] };
    writeJson(join(dir, "replayed.manifest.json"), replayed);
    fails(["verify", "--manifest", join(dir, "replayed.manifest.json")], "ANCHOR_MANIFEST_EPOCH_REPLAY");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("manifest verification rejects a duplicated public key across anchor ids", () => {
  const dir = tempDir();
  try {
    const { keyFile } = generate(dir, "key1", { anchorId: "anchor-1" });
    const firstEntry = makeEntry(dir, "entry1", keyFile);
    const copiedKeyFile = join(dir, "copy.key.json");
    const copied = readJson(keyFile);
    copied.anchorId = "anchor-1-copy";
    copied.operatorId = "operator-copy";
    copied.operatorName = "Operator Copy";
    writeJson(copiedKeyFile, copied, 0o600);
    const copiedEntry = makeEntry(dir, "entry-copy", copiedKeyFile);
    fails([
      "init", "--out", join(dir, "dup-key.manifest.json"),
      "--entry", firstEntry, "--entry", copiedEntry,
    ], "ANCHOR_MANIFEST_DUPLICATE_KEY");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("manifest verification rejects malformed entries and bad self-signatures", () => {
  const dir = tempDir();
  try {
    const { manifestFile } = setupAnchors(dir, 2);
    const manifest = readJson(manifestFile);

    const extraField = structuredClone(manifest);
    extraField.entries[0].extra = true;
    writeJson(join(dir, "extra.manifest.json"), extraField);
    fails(["verify", "--manifest", join(dir, "extra.manifest.json")], "ANCHOR_MANIFEST_ENTRY_INVALID");

    const missingField = structuredClone(manifest);
    delete missingField.entries[0].operatorName;
    writeJson(join(dir, "missing.manifest.json"), missingField);
    fails(["verify", "--manifest", join(dir, "missing.manifest.json")], "ANCHOR_MANIFEST_ENTRY_INVALID");

    const zeroSignature = structuredClone(manifest);
    zeroSignature.entries[0].selfSignature = "00".repeat(64);
    writeJson(join(dir, "bad-sig.manifest.json"), zeroSignature);
    fails(["verify", "--manifest", join(dir, "bad-sig.manifest.json")], "ANCHOR_MANIFEST_SIGNATURE_INVALID");

    const swappedKey = structuredClone(manifest);
    swappedKey.entries[0].publicKey = swappedKey.entries[1].publicKey;
    writeJson(join(dir, "swapped-key.manifest.json"), swappedKey);
    fails(["verify", "--manifest", join(dir, "swapped-key.manifest.json")], "ANCHOR_MANIFEST_SIGNATURE_INVALID");

    const badTimestamp = structuredClone(manifest);
    badTimestamp.entries[0].createdAt = "not-a-time";
    writeJson(join(dir, "bad-time.manifest.json"), badTimestamp);
    fails(["verify", "--manifest", join(dir, "bad-time.manifest.json")], "ANCHOR_MANIFEST_ENTRY_INVALID");

    const duplicateJsonKey = readFileSync(manifestFile, "utf8").replace(
      "\"revision\": 1",
      "\"revision\": 1, \"revision\": 2",
    );
    writeFileSync(join(dir, "duplicate-json.manifest.json"), duplicateJsonKey);
    fails(["verify", "--manifest", join(dir, "duplicate-json.manifest.json")], "ANCHOR_MANIFEST_INVALID");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("manifest verification rejects epoch gaps and operator changes across epochs", () => {
  const dir = tempDir();
  try {
    const first = generate(dir, "key1", { anchorId: "anchor-1" });
    const firstEntry = makeEntry(dir, "entry1", first.keyFile);
    const gapKey = generate(dir, "key2", { anchorId: "anchor-1", epoch: 3 });
    const gapEntry = makeEntry(dir, "entry-gap", gapKey.keyFile);
    fails([
      "init", "--out", join(dir, "gap.manifest.json"),
      "--entry", firstEntry, "--entry", gapEntry,
    ], "ANCHOR_MANIFEST_EPOCH_GAP");

    const manifestFile = initManifest(dir, "manifest", [firstEntry]);
    const rotatedKey = generate(dir, "key1b", {
      anchorId: "anchor-1",
      operatorId: "operator-1",
      operatorName: "Different Operator",
      epoch: 2,
    });
    const rotatedEntryFile = makeEntry(dir, "entry1b", rotatedKey.keyFile);
    const manifest = readJson(manifestFile);
    manifest.revision = 2;
    manifest.entries.push(readJson(rotatedEntryFile));
    writeJson(join(dir, "changed-operator.manifest.json"), manifest);
    fails(["verify", "--manifest", join(dir, "changed-operator.manifest.json")], "ANCHOR_MANIFEST_OPERATOR_MISMATCH");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rotate retires the current epoch, publishes the next epoch, and keeps history", () => {
  const dir = tempDir();
  try {
    const { keys, manifestFile } = setupAnchors(dir, 2);
    const oldManifest = readJson(manifestFile);
    const next = generate(dir, "key1-epoch2", {
      anchorId: "anchor-1",
      operatorId: "operator-1",
      operatorName: "Operator anchor-1",
      epoch: 2,
      createdAt: "2026-12-23T01:00:00.000Z",
    });
    const rotatedFile = join(dir, "rotated.manifest.json");
    const summary = ok([
      "rotate",
      "--manifest", manifestFile,
      "--key-file", next.keyFile,
      "--out", rotatedFile,
    ]);
    assert.equal(summary.revision, 2);
    assert.equal(summary.entries, 3);
    assert.equal(summary.anchors.find((anchor) => anchor.anchorId === "anchor-1").currentEpoch, 2);
    const rotated = readJson(rotatedFile);
    const history = rotated.entries.filter((entry) => entry.anchorId === "anchor-1");
    assert.deepEqual(history.map((entry) => entry.keyEpoch), [1, 2]);
    assert.deepEqual(history[0], oldManifest.entries.find((entry) => entry.anchorId === "anchor-1"));
    assert.equal(history[1].publicKey, next.output.publicKey);
    assert.notEqual(history[0].publicKey, history[1].publicKey);
    assert.equal(ok(["verify", "--manifest", rotatedFile, "--previous", manifestFile]).valid, true);

    const wrongEpoch = generate(dir, "key1-epoch4", {
      anchorId: "anchor-1",
      epoch: 4,
    });
    fails([
      "rotate", "--manifest", rotatedFile, "--key-file", wrongEpoch.keyFile,
      "--out", join(dir, "wrong-epoch.manifest.json"),
    ], "ANCHOR_MANIFEST_EPOCH_GAP");

    const reusedKeyFile = join(dir, "reused.key.json");
    const reused = readJson(keys[0].keyFile);
    reused.keyEpoch = 2;
    writeJson(reusedKeyFile, reused, 0o600);
    fails([
      "rotate", "--manifest", manifestFile, "--key-file", reusedKeyFile,
      "--out", join(dir, "reused.manifest.json"),
    ], "ANCHOR_MANIFEST_DUPLICATE_KEY");

    const wrongOperator = generate(dir, "key1-wrong-op", {
      anchorId: "anchor-1",
      operatorId: "operator-1",
      operatorName: "Other Operator",
      epoch: 2,
    });
    fails([
      "rotate", "--manifest", manifestFile, "--key-file", wrongOperator.keyFile,
      "--out", join(dir, "wrong-op.manifest.json"),
    ], "ANCHOR_MANIFEST_OPERATOR_MISMATCH");

    const unknownAnchor = generate(dir, "key9", { anchorId: "anchor-9" });
    fails([
      "rotate", "--manifest", manifestFile, "--key-file", unknownAnchor.keyFile,
      "--out", join(dir, "unknown.manifest.json"),
    ], "ANCHOR_ROTATE_UNKNOWN_ANCHOR");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verify rejects manifest rollback, replayed revisions, and dropped epoch history", () => {
  const dir = tempDir();
  try {
    const { manifestFile } = setupAnchors(dir, 2);
    const next = generate(dir, "key1-epoch2", { anchorId: "anchor-1", epoch: 2 });
    const rotatedFile = join(dir, "rotated.manifest.json");
    ok(["rotate", "--manifest", manifestFile, "--key-file", next.keyFile, "--out", rotatedFile]);

    fails([
      "verify", "--manifest", manifestFile, "--previous", rotatedFile,
    ], "ANCHOR_MANIFEST_REVISION_ROLLBACK");
    fails([
      "verify", "--manifest", rotatedFile, "--previous", rotatedFile,
    ], "ANCHOR_MANIFEST_REVISION_ROLLBACK");

    const dropped = readJson(manifestFile);
    dropped.revision = 3;
    writeJson(join(dir, "dropped.manifest.json"), dropped);
    fails([
      "verify", "--manifest", join(dir, "dropped.manifest.json"), "--previous", rotatedFile,
    ], "ANCHOR_MANIFEST_EPOCH_ROLLBACK");

    const alternateKey = generate(dir, "key1-alt-epoch2", { anchorId: "anchor-1", epoch: 2 });
    const alternateFile = join(dir, "alternate.manifest.json");
    ok(["rotate", "--manifest", manifestFile, "--key-file", alternateKey.keyFile, "--out", alternateFile]);
    const rewritten = readJson(alternateFile);
    rewritten.revision = 3;
    writeJson(join(dir, "rewritten.manifest.json"), rewritten);
    fails([
      "verify", "--manifest", join(dir, "rewritten.manifest.json"), "--previous", rotatedFile,
    ], "ANCHOR_MANIFEST_HISTORY_REWRITTEN");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("revoke marks an anchor with reason and timestamp and blocks later rotation", () => {
  const dir = tempDir();
  try {
    const { keys, manifestFile } = setupAnchors(dir, 3);
    const revokedFile = join(dir, "revoked.manifest.json");
    const summary = ok([
      "revoke",
      "--manifest", manifestFile,
      "--key-file", keys[0].keyFile,
      "--reason", "key compromise",
      "--revoked-at", REVOKED_AT,
      "--out", revokedFile,
    ]);
    assert.equal(summary.revision, 2);
    assert.deepEqual(summary.revokedAnchors, ["anchor-1"]);
    const revokedAnchor = summary.anchors.find((item) => item.anchorId === "anchor-1");
    assert.equal(revokedAnchor.revoked, true);
    const manifest = readJson(revokedFile);
    assert.equal(manifest.revocations.length, 1);
    assert.equal(manifest.revocations[0].anchorId, "anchor-1");
    assert.equal(manifest.revocations[0].reason, "key compromise");
    assert.equal(manifest.revocations[0].revokedAt, REVOKED_AT);
    assert.match(manifest.revocations[0].selfSignature, /^[0-9a-f]{128}$/);
    assert.equal(ok(["verify", "--manifest", revokedFile, "--previous", manifestFile]).valid, true);

    fails([
      "revoke",
      "--manifest", revokedFile,
      "--key-file", keys[0].keyFile,
      "--reason", "again",
      "--out", join(dir, "revoked-again.manifest.json"),
    ], "ANCHOR_ALREADY_REVOKED");

    const next = generate(dir, "key1-epoch2", { anchorId: "anchor-1", epoch: 2 });
    fails([
      "rotate", "--manifest", revokedFile, "--key-file", next.keyFile,
      "--out", join(dir, "rotated-revoked.manifest.json"),
    ], "ANCHOR_ROTATE_REVOKED");

    const unknown = generate(dir, "key9", { anchorId: "anchor-9" });
    fails([
      "revoke", "--manifest", manifestFile, "--key-file", unknown.keyFile,
      "--reason", "unknown", "--out", join(dir, "unknown.manifest.json"),
    ], "ANCHOR_REVOKE_UNKNOWN_ANCHOR");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("revoke rejects stale keys, and tampered or dropped revocations fail verification", () => {
  const dir = tempDir();
  try {
    const { keys, manifestFile } = setupAnchors(dir, 2);
    const next = generate(dir, "key1-epoch2", {
      anchorId: "anchor-1",
      operatorId: "operator-1",
      operatorName: "Operator anchor-1",
      epoch: 2,
    });
    const rotatedFile = join(dir, "rotated.manifest.json");
    ok(["rotate", "--manifest", manifestFile, "--key-file", next.keyFile, "--out", rotatedFile]);
    fails([
      "revoke", "--manifest", rotatedFile, "--key-file", keys[0].keyFile,
      "--reason", "stale key", "--out", join(dir, "stale-revoke.manifest.json"),
    ], "ANCHOR_REVOKE_KEY_MISMATCH");

    const revokedFile = join(dir, "revoked.manifest.json");
    ok([
      "revoke", "--manifest", rotatedFile, "--key-file", next.keyFile,
      "--reason", "lost key", "--revoked-at", REVOKED_AT, "--out", revokedFile,
    ]);
    const revoked = readJson(revokedFile);

    const forged = structuredClone(revoked);
    forged.revocations[0].reason = "changed after signing";
    writeJson(join(dir, "forged.manifest.json"), forged);
    fails(["verify", "--manifest", join(dir, "forged.manifest.json")], "ANCHOR_MANIFEST_REVOCATION_SIGNATURE_INVALID");

    const badShape = structuredClone(revoked);
    badShape.revocations[0].extra = true;
    writeJson(join(dir, "bad-revocation.manifest.json"), badShape);
    fails(["verify", "--manifest", join(dir, "bad-revocation.manifest.json")], "ANCHOR_MANIFEST_REVOCATION_INVALID");

    const dropped = structuredClone(revoked);
    dropped.revision = revoked.revision + 1;
    dropped.revocations = [];
    writeJson(join(dir, "dropped-revocation.manifest.json"), dropped);
    fails([
      "verify", "--manifest", join(dir, "dropped-revocation.manifest.json"), "--previous", revokedFile,
    ], "ANCHOR_MANIFEST_HISTORY_REWRITTEN");

    const wrongEpoch = structuredClone(revoked);
    wrongEpoch.revision = revoked.revision + 1;
    wrongEpoch.revocations[0].keyEpoch = 1;
    writeJson(join(dir, "wrong-epoch-revocation.manifest.json"), wrongEpoch);
    fails(["verify", "--manifest", join(dir, "wrong-epoch-revocation.manifest.json")], "ANCHOR_MANIFEST_REVOCATION_SIGNATURE_INVALID");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI manifest revocations work with the quorum store and drop quorum correctly", () => {
  const dir = tempDir();
  try {
    const { keys, manifestFile } = setupAnchors(dir, 4);
    const revokedFile = join(dir, "revoked.manifest.json");
    ok([
      "revoke", "--manifest", manifestFile, "--key-file", keys[0].keyFile,
      "--reason", "key compromise", "--revoked-at", REVOKED_AT, "--out", revokedFile,
    ]);
    const manifest = readJson(revokedFile);
    const anchorKeys = keys.map((key) => readJson(key.keyFile));
    const policy = {
      version: 1,
      threshold: 3,
      anchors: anchorKeys.map((key, index) => ({
        anchorId: key.anchorId,
        operatorId: manifest.entries.find((entry) => entry.anchorId === `anchor-${index + 1}`).operatorId,
        publicKey: key.publicKey,
      })),
    };
    const payload = {
      protocol: "SNN-ANCHOR-CHECKPOINT-V1",
      anchorSetVersion: 1,
      chainId: "snn-anchor-key-tool-test",
      genesisHash: "11".repeat(32),
      counter: 1,
      height: 100,
      blockHash: "cc".repeat(32),
      stateRoot: "aa".repeat(32),
      previousCheckpointHash: null,
    };
    const bytes = anchorCheckpointSigningBytes(payload);
    const sign = (index) => ({
      anchorId: anchorKeys[index].anchorId,
      signature: signEd25519(null, bytes, createPrivateKey(anchorKeys[index].privateKeyPem)).toString("hex"),
    });
    const options = {
      policy,
      chainId: payload.chainId,
      genesisHash: payload.genesisHash,
      stateRoot: payload.stateRoot,
      highest: null,
      revocations: manifest.revocations,
    };
    const shortEnvelope = { payload, signatures: [sign(0), sign(1), sign(2)] };
    assert.throws(() => verifyAnchorCheckpoint(shortEnvelope, options), {
      code: "ANCHOR_QUORUM_SHORTFALL",
    });
    const quorumEnvelope = { payload, signatures: [sign(0), sign(1), sign(2), sign(3)] };
    const verified = verifyAnchorCheckpoint(quorumEnvelope, options);
    assert.deepEqual(verified.signers, ["anchor-2", "anchor-3", "anchor-4"]);
    assert.deepEqual(verified.revokedSigners, ["anchor-1"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
