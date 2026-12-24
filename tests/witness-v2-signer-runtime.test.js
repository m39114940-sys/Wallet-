import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { signText, verifyText } from "../chain/crypto.js";
import { createSignerRequest } from "../node/validator-signer-protocol.js";
import { createWitnessV2SignerRuntime } from "../node/witness-v2-signer-runtime.js";
import { RemoteValidatorSignerService } from "../node/remote-validator-signer-service.js";

const CLI = fileURLToPath(new URL("../node/signer-cli.js", import.meta.url));
const CHAIN_ID = "snn-witness-v2-runtime-test";

function makeValidator() {
  const pair = generateKeyPairSync("ed25519");
  return {
    publicKey: pair.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex"),
    privateKeyDer: pair.privateKey.export({ type: "pkcs8", format: "der" }).toString("hex"),
  };
}

function reconciliationFor(validator, overrides = {}) {
  return {
    status: "reconciled",
    signingAllowed: true,
    chainId: CHAIN_ID,
    validator,
    signerInstanceId: "signer-v2-01",
    reconciliationDigest: "a".repeat(64),
    signerDigest: "b".repeat(64),
    signerGeneration: 0,
    signerRecordCount: 0,
    witnessHeight: 1,
    ...overrides,
  };
}

function makeGates(validator, events, { intentError = null, keyError = null } = {}) {
  const calls = { intent: 0, key: 0 };
  const createGates = async ({ loadOperationCheckpoint, persistOperationCheckpoint }) => ({
    intentAuthorization: {
      async authorizeIntent({ operation }) {
        calls.intent += 1;
        events.push("intent");
        if (intentError) throw intentError;
        const prior = await loadOperationCheckpoint(operation.operationId);
        if (prior !== null) throw new Error("unexpected duplicate intent");
        if (await persistOperationCheckpoint({
          expected: null,
          next: { phase: "OPERATION_CREATED", operation },
        }) !== true) throw new Error("intent checkpoint not durable");
        if (await persistOperationCheckpoint({
          expected: "OPERATION_CREATED",
          next: { phase: "INTENT_QUORUM_COMMITTED", operation, receipts: [] },
        }) !== true) throw new Error("intent checkpoint not durable");
      },
    },
    keyInvocation: {
      async invoke({ operation, message }) {
        calls.key += 1;
        events.push("key-result");
        if (keyError) throw keyError;
        const prior = await loadOperationCheckpoint(operation.operationId);
        if (prior?.phase !== "INTENT_QUORUM_COMMITTED") {
          throw new Error("key invoked before durable INTENT");
        }
        const signature = await signText(validator.privateKeyDer, message);
        if (await persistOperationCheckpoint({
          expected: "INTENT_QUORUM_COMMITTED",
          next: {
            ...prior,
            phase: "RESULT_QUORUM_COMMITTED",
            signature,
          },
        }) !== true) throw new Error("result checkpoint not durable");
        return { operationId: operation.operationId, signature };
      },
    },
  });
  return { calls, createGates };
}

function requestFor(validator, overrides = {}) {
  return createSignerRequest({
    chainId: CHAIN_ID,
    validator,
    height: 10,
    round: 2,
    operation: "prevote",
    targetHash: "c".repeat(64),
    ...overrides,
  });
}

function tempRoot() {
  return mkdtempSync(join(tmpdir(), "snn-witness-v2-runtime-"));
}

test("runtime composes INTENT, key invocation and RESULT before returning a signature", { skip: process.platform === "win32" }, async () => {
  const validator = makeValidator();
  const root = tempRoot();
  const dataDir = join(root, "data");
  mkdirSync(dataDir, { mode: 0o700 });
  try {
    const events = [];
    const gates = makeGates(validator, events);
    const runtime = createWitnessV2SignerRuntime({
      chainId: CHAIN_ID,
      validatorPublicKey: validator.publicKey,
      signerInstanceId: "signer-v2-01",
      durableDir: dataDir,
      evidenceDir: join(dataDir, "signer-startup-evidence"),
      reconciliation: reconciliationFor(validator.publicKey),
      createGates: gates.createGates,
    });
    const opened = await runtime.restore();
    assert.equal(opened.signingOpen, true);
    const request = requestFor(validator.publicKey);
    const result = await runtime.sign({ request });
    assert.deepEqual(events, ["intent", "key-result"]);
    assert.equal(gates.calls.intent, 1);
    assert.equal(gates.calls.key, 1);
    assert.equal(await verifyText(validator.publicKey, request.message, result.signature), true);
    assert.match(result.operationId, /^[0-9a-f]{64}$/);
    assert.match(result.signatureDigest, /^[0-9a-f]{64}$/);

    const checkpoints = readdirSync(join(dataDir, "witness-v2"))
      .filter((name) => /^[0-9a-f]{64}\.json$/.test(name));
    assert.equal(checkpoints.length, 1);
    runtime.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runtime refuses to sign when INTENT fails or RESULT authorization fails", { skip: process.platform === "win32" }, async () => {
  const validator = makeValidator();
  for (const [label, options, expectedEventCount, expectedKeyCalls] of [
    ["intent", { intentError: Object.assign(new Error("INTENT quorum unavailable"), { code: "INTENT_QUORUM_MISSING" }) }, 1, 0],
    ["result", { keyError: Object.assign(new Error("RESULT quorum unavailable"), { code: "RESULT_QUORUM_MISSING" }) }, 2, 1],
  ]) {
    const root = tempRoot();
    const dataDir = join(root, "data");
    mkdirSync(dataDir, { mode: 0o700 });
    try {
      const events = [];
      const gates = makeGates(validator, events, options);
      const runtime = createWitnessV2SignerRuntime({
        chainId: CHAIN_ID,
        validatorPublicKey: validator.publicKey,
        signerInstanceId: "signer-v2-01",
        durableDir: dataDir,
        evidenceDir: join(dataDir, "signer-startup-evidence"),
        reconciliation: reconciliationFor(validator.publicKey),
        createGates: gates.createGates,
      });
      await runtime.restore();
      await assert.rejects(runtime.sign({ request: requestFor(validator.publicKey) }), /quorum unavailable/, label);
      assert.equal(events.length, expectedEventCount, label);
      assert.equal(gates.calls.key, expectedKeyCalls, label);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("runtime refuses to open signing without durable evidence or when evidence write fails", { skip: process.platform === "win32" }, async () => {
  const validator = makeValidator();
  const root = tempRoot();
  const dataDir = join(root, "data");
  mkdirSync(dataDir, { mode: 0o700 });
  try {
    const events = [];
    let failedStoreWrites = 0;
    const failingStore = {
      async latest() { return null; },
      async appendIfPrior() {
        failedStoreWrites += 1;
        throw new Error("disk full");
      },
    };
    const gates = makeGates(validator, events);
    const runtime = createWitnessV2SignerRuntime({
      chainId: CHAIN_ID,
      validatorPublicKey: validator.publicKey,
      signerInstanceId: "signer-v2-01",
      durableDir: dataDir,
      evidenceStore: failingStore,
      reconciliation: reconciliationFor(validator.publicKey),
      createGates: gates.createGates,
    });
    await assert.rejects(runtime.restore(), { code: "STARTUP_EVIDENCE_WRITE_FAILED" });
    assert.equal(failedStoreWrites, 1);
    await assert.rejects(
      runtime.sign({ request: requestFor(validator.publicKey) }),
      { code: "WITNESS_V2_RUNTIME_NOT_RESTORED" },
    );
    assert.equal(events.length, 0);
    assert.equal(gates.calls.intent, 0);
    assert.equal(gates.calls.key, 0);

    const refused = createWitnessV2SignerRuntime({
      chainId: CHAIN_ID,
      validatorPublicKey: validator.publicKey,
      signerInstanceId: "signer-v2-01",
      durableDir: dataDir,
      evidenceDir: join(dataDir, "signer-startup-evidence-refused"),
      reconciliation: reconciliationFor(validator.publicKey, { signingAllowed: false }),
      createGates: gates.createGates,
    });
    await assert.rejects(refused.restore(), { code: "STARTUP_EVIDENCE_RECONCILIATION_REFUSED" });
    await assert.rejects(
      refused.sign({ request: requestFor(validator.publicKey) }),
      { code: "WITNESS_V2_RUNTIME_NOT_RESTORED" },
    );
    assert.equal(events.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runtime refuses a repeated signature at the same height, round and operation", { skip: process.platform === "win32" }, async () => {
  const validator = makeValidator();
  const root = tempRoot();
  const dataDir = join(root, "data");
  mkdirSync(dataDir, { mode: 0o700 });
  try {
    const events = [];
    const gates = makeGates(validator, events);
    const runtime = createWitnessV2SignerRuntime({
      chainId: CHAIN_ID,
      validatorPublicKey: validator.publicKey,
      signerInstanceId: "signer-v2-01",
      durableDir: dataDir,
      evidenceDir: join(dataDir, "signer-startup-evidence"),
      reconciliation: reconciliationFor(validator.publicKey),
      createGates: gates.createGates,
    });
    await runtime.restore();
    const request = requestFor(validator.publicKey);
    await runtime.sign({ request });
    await assert.rejects(runtime.sign({ request }), { code: "WITNESS_V2_REPLAY_DETECTED" });
    assert.equal(gates.calls.key, 1, "replay must not invoke the key again");

    // A different operation at the same height and round has its own tuple key.
    const precommit = requestFor(validator.publicKey, { operation: "precommit", targetHash: "d".repeat(64) });
    const second = await runtime.sign({ request: precommit });
    assert.equal(gates.calls.key, 2);
    const nextHeight = await runtime.sign({ request: requestFor(validator.publicKey, { height: 11, round: 0 }) });
    assert.notEqual(second.operationId, nextHeight.operationId);
    assert.equal(gates.calls.key, 3);
    runtime.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("restart recovery blocks signing until durable state and evidence are restored", { skip: process.platform === "win32" }, async () => {
  const validator = makeValidator();
  const root = tempRoot();
  const dataDir = join(root, "data");
  mkdirSync(dataDir, { mode: 0o700 });
  try {
    const events = [];
    const gates = makeGates(validator, events);
    const makeRuntime = () => createWitnessV2SignerRuntime({
      chainId: CHAIN_ID,
      validatorPublicKey: validator.publicKey,
      signerInstanceId: "signer-v2-01",
      durableDir: dataDir,
      evidenceDir: join(dataDir, "signer-startup-evidence"),
      reconciliation: reconciliationFor(validator.publicKey),
      createGates: gates.createGates,
    });
    const first = makeRuntime();
    await first.restore();
    const request = requestFor(validator.publicKey);
    await first.sign({ request });
    assert.equal(gates.calls.key, 1);
    first.close();

    const restarted = makeRuntime();
    await assert.rejects(restarted.sign({ request }), { code: "WITNESS_V2_RUNTIME_NOT_RESTORED" });
    assert.equal(gates.calls.key, 1, "no signing before state restoration");
    const opened = await restarted.restore();
    assert.equal(opened.signingOpen, true);
    assert.equal(opened.resumed, true, "the durable startup evidence resumes without a second record");
    await assert.rejects(restarted.sign({ request }), { code: "WITNESS_V2_REPLAY_DETECTED" });
    assert.equal(gates.calls.key, 1, "durable replay registry survives restart");
    const fresh = requestFor(validator.publicKey, { height: 12, round: 0 });
    await restarted.sign({ request: fresh });
    assert.equal(gates.calls.key, 2);
    restarted.close();

    // Corrupt durable replay state keeps the runtime closed.
    const storeDir = join(dataDir, "witness-v2");
    const replayName = readdirSync(storeDir).find((name) => name.startsWith("replay-"));
    writeFileSync(join(storeDir, replayName), "not-json", { mode: 0o600 });
    const corrupted = makeRuntime();
    await assert.rejects(corrupted.restore(), { code: "WITNESS_V2_REPLAY_LEDGER_CORRUPT" });
    await assert.rejects(
      corrupted.sign({ request: requestFor(validator.publicKey, { height: 13, round: 0 }) }),
      { code: "WITNESS_V2_RUNTIME_NOT_RESTORED" },
    );
    assert.equal(gates.calls.key, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("production service routes signing through the Witness v2 runtime and fails closed on refusal", { skip: process.platform === "win32" }, async () => {
  const validator = makeValidator();
  const root = tempRoot();
  const dataDir = join(root, "data");
  mkdirSync(dataDir, { mode: 0o700 });
  const fingerprint = "e".repeat(64);
  let legacyCalls = 0;
  try {
    const events = [];
    const gates = makeGates(validator, events);
    const runtime = createWitnessV2SignerRuntime({
      chainId: CHAIN_ID,
      validatorPublicKey: validator.publicKey,
      signerInstanceId: "signer-v2-01",
      durableDir: dataDir,
      evidenceDir: join(dataDir, "signer-startup-evidence"),
      reconciliation: reconciliationFor(validator.publicKey),
      createGates: gates.createGates,
    });
    const journal = {
      sign() { legacyCalls += 1; throw new Error("legacy journal must not sign in v2 mode"); },
      historySnapshot() { throw new Error("not used"); },
    };
    const service = new RemoteValidatorSignerService({
      authorizations: [{
        clientFingerprint: fingerprint,
        chainId: CHAIN_ID,
        validator: validator.publicKey,
        journal,
        signer: runtime,
      }],
    });
    const request = requestFor(validator.publicKey);
    await assert.rejects(
      service.sign({ clientFingerprint: fingerprint, request }),
      { code: "SIGNER_WITNESS_V2_NOT_OPEN" },
    );
    await runtime.restore();
    const response = await service.sign({ clientFingerprint: fingerprint, request });
    assert.equal(response.outcome, "signed");
    assert.equal(legacyCalls, 0);
    await assert.rejects(
      service.sign({ clientFingerprint: fingerprint, request }),
      { code: "SIGNER_WITNESS_V2_REPLAY_REJECTED" },
    );
    assert.equal(legacyCalls, 0);
    await service.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("signer CLI exposes the Witness v2 mode without the legacy opt-in and rejects mixing modes", () => {
  const required = [
    "--port", "9443",
    "--data", "./signer-data",
    "--genesis", "./genesis.json",
    "--validator-key", "./validator.json",
    "--identity", "./signer-server-identity.json",
    "--client-ca", "./client-ca.pem",
    "--startup-reconciliation-module", "./startup-reconciliation.mjs",
    "--witness-trust-anchor", "./witness-trust-anchor.json",
    "--signer-instance-id", "signer-01",
    "--anti-rollback-witness-endpoint", "https://witness.example",
    "--anti-rollback-witness-fingerprint", "e".repeat(64),
    "--anti-rollback-witness-identity", "./witness-client-identity.json",
    "--client-fingerprint", "a".repeat(64),
  ];
  const v2 = spawnSync(process.execPath, [CLI, ...required, "--witness-v2-module", "./gates.mjs"], {
    encoding: "utf8", timeout: 5000, env: { ...process.env, NODE_ENV: "test" },
  });
  assert.equal(v2.status, 2);
  assert.doesNotMatch(v2.stderr, /SIGNER_WITNESS_V2_RUNTIME_REQUIRED/);
  assert.match(v2.stderr, /Genesis file|ENOENT|no such file/i);

  const mixed = spawnSync(process.execPath, [
    CLI, ...required, "--witness-v2-module", "./gates.mjs", "--allow-legacy-witness-v1",
  ], { encoding: "utf8", timeout: 5000, env: { ...process.env, NODE_ENV: "production" } });
  assert.equal(mixed.status, 2);
  assert.match(mixed.stderr, /SIGNER_WITNESS_V2_AND_LEGACY_EXCLUSIVE/);

  const missingValue = spawnSync(process.execPath, [CLI, ...required, "--witness-v2-module"], {
    encoding: "utf8", timeout: 5000, env: { ...process.env, NODE_ENV: "test" },
  });
  assert.equal(missingValue.status, 2);
  assert.match(missingValue.stderr, /missing value for --witness-v2-module/);
});
