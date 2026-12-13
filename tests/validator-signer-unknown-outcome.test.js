import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAccount, toHex } from "../js/signing.js";
import { signText } from "../chain/crypto.js";
import { ValidatorSignerJournal } from "../node/validator-signer-journal.js";

test("unresolved durable intent never re-invokes an external key provider after failure or restart", async () => {
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const privateKeyDer = toHex(account.privateKeyDer);
  const dataDir = mkdtempSync(join(tmpdir(), "snn-signer-unknown-outcome-"));
  const config = { dataDir, chainId: "unknown-outcome-test", publicKey };
  const envelope = {
    version: 1, chainId: config.chainId, validator: publicKey,
    height: 1, round: 0, operation: "prevote", targetHash: "d".repeat(64),
  };
  let providerCalls = 0;
  const failingProvider = async (message) => {
    providerCalls += 1;
    // Simulate a provider that may have performed the operation but whose
    // response was lost. The caller cannot safely infer that no signature exists.
    throw new Error("provider response lost after invocation");
  };
  let signer;
  let restarted;
  try {
    signer = new ValidatorSignerJournal({ ...config, signMessage: failingProvider });
    await assert.rejects(signer.sign(envelope), /provider response lost after invocation/);
    assert.equal(providerCalls, 1);
    const recordKey = [config.chainId, publicKey, envelope.height, envelope.round, envelope.operation].join("|");
    const operationIdBeforeRestart = signer.state.records[recordKey].operationId;
    assert.match(operationIdBeforeRestart, /^[0-9a-f]{64}$/);

    await assert.rejects(
      signer.sign(envelope),
      { code: "SIGNER_KEY_INVOCATION_OUTCOME_UNKNOWN" },
      "same-process retry must not invoke the provider a second time",
    );
    assert.equal(providerCalls, 1);
    await signer.closeAsync();
    signer = null;

    const recoveryProvider = async (message) => {
      providerCalls += 1;
      return signText(privateKeyDer, message);
    };
    restarted = new ValidatorSignerJournal({ ...config, signMessage: recoveryProvider });
    assert.equal(restarted.state.records[recordKey].operationId, operationIdBeforeRestart,
      "the exact same Witness operation ID must survive restart");
    await assert.rejects(
      restarted.sign(envelope),
      { code: "SIGNER_KEY_INVOCATION_OUTCOME_UNKNOWN" },
      "restart must treat an unresolved intent as ambiguous and fail closed",
    );
    assert.equal(providerCalls, 1, "recovery must not blindly call the key provider again");
  } finally {
    await restarted?.closeAsync();
    await signer?.closeAsync();
    rmSync(dataDir, { recursive: true, force: true });
  }
});


test("successful key invocation followed by journal persistence failure stays unresolved across restart", async () => {
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const privateKeyDer = toHex(account.privateKeyDer);
  const dataDir = mkdtempSync(join(tmpdir(), "snn-signer-persist-unknown-"));
  const config = { dataDir, chainId: "persist-unknown-test", publicKey };
  const envelope = {
    version: 1, chainId: config.chainId, validator: publicKey,
    height: 2, round: 0, operation: "precommit", targetHash: "e".repeat(64),
  };
  let providerCalls = 0;
  let signer;
  let restarted;
  try {
    signer = new ValidatorSignerJournal({
      ...config,
      signMessage: async (message) => {
        providerCalls += 1;
        return signText(privateKeyDer, message);
      },
    });
    const durablePersist = signer.persist.bind(signer);
    let persistCalls = 0;
    signer.persist = (nextState) => {
      persistCalls += 1;
      if (persistCalls === 2) throw new Error("simulated result journal persistence failure");
      return durablePersist(nextState);
    };

    await assert.rejects(signer.sign(envelope), /simulated result journal persistence failure/);
    assert.equal(providerCalls, 1);
    assert.equal(signer.state.records[
      [config.chainId, publicKey, envelope.height, envelope.round, envelope.operation].join("|")
    ].status, "intent");

    await signer.closeAsync();
    signer = null;

    restarted = new ValidatorSignerJournal({
      ...config,
      signMessage: async (message) => {
        providerCalls += 1;
        return signText(privateKeyDer, message);
      },
    });
    await assert.rejects(
      restarted.sign(envelope),
      { code: "SIGNER_KEY_INVOCATION_OUTCOME_UNKNOWN" },
    );
    assert.equal(providerCalls, 1, "a valid first signature must not be blindly requested again");
  } finally {
    await restarted?.closeAsync();
    await signer?.closeAsync();
    rmSync(dataDir, { recursive: true, force: true });
  }
});


test("signer journal persists a stable random Witness operation ID and upgrades legacy records once", async () => {
  const { readFileSync, writeFileSync } = await import("node:fs");
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const privateKeyDer = toHex(account.privateKeyDer);
  const dataDir = mkdtempSync(join(tmpdir(), "snn-signer-operation-id-"));
  const config = { dataDir, chainId: "operation-id-test", publicKey, privateKeyDer };
  const envelope = {
    version: 1, chainId: config.chainId, validator: publicKey,
    height: 3, round: 0, operation: "prevote", targetHash: "f".repeat(64),
  };
  let signer;
  let restarted;
  try {
    signer = new ValidatorSignerJournal(config);
    await signer.sign(envelope);
    const key = [config.chainId, publicKey, envelope.height, envelope.round, envelope.operation].join("|");
    const firstId = signer.state.records[key].operationId;
    assert.match(firstId, /^[0-9a-f]{64}$/);
    await signer.closeAsync();
    signer = null;

    // Simulate a pre-operation-ID journal format and require a one-time,
    // durable migration before the signer can use the recovered state.
    const journalPath = join(dataDir, "validator-signer-journal.json");
    const legacy = JSON.parse(readFileSync(journalPath, "utf8"));
    delete legacy.records[key].operationId;
    writeFileSync(journalPath, JSON.stringify(legacy));

    restarted = new ValidatorSignerJournal(config);
    const migratedId = restarted.state.records[key].operationId;
    assert.match(migratedId, /^[0-9a-f]{64}$/);
    assert.notEqual(migratedId, firstId, "legacy migration allocates a fresh random identity");
    const persisted = JSON.parse(readFileSync(journalPath, "utf8"));
    assert.equal(persisted.records[key].operationId, migratedId, "migration must be durable");
    await restarted.closeAsync();
    restarted = null;

    const finalRestart = new ValidatorSignerJournal(config);
    assert.equal(finalRestart.state.records[key].operationId, migratedId,
      "repeated restarts must preserve the exact operation identity");
    await finalRestart.closeAsync();
  } finally {
    await restarted?.closeAsync();
    await signer?.closeAsync();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("durable signed result is replayed exactly after restart without invoking the key provider", async () => {
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const privateKeyDer = toHex(account.privateKeyDer);
  const dataDir = mkdtempSync(join(tmpdir(), "snn-signer-signed-replay-"));
  const config = { dataDir, chainId: "signed-replay-test", publicKey };
  const envelope = {
    version: 1, chainId: config.chainId, validator: publicKey,
    height: 4, round: 1, operation: "prevote", targetHash: "a".repeat(64),
  };
  let providerCalls = 0;
  let signer;
  let restarted;
  try {
    signer = new ValidatorSignerJournal({
      ...config,
      signMessage: async (message) => {
        providerCalls += 1;
        return signText(privateKeyDer, message);
      },
    });
    const signature = await signer.sign(envelope);
    assert.equal(providerCalls, 1);
    const recordKey = [config.chainId, publicKey, envelope.height, envelope.round, envelope.operation].join("|");
    const operationId = signer.state.records[recordKey].operationId;
    await signer.closeAsync();
    signer = null;

    restarted = new ValidatorSignerJournal({
      ...config,
      signMessage: async () => {
        providerCalls += 1;
        throw new Error("signed replay must not call key provider");
      },
    });
    assert.equal(restarted.state.records[recordKey].operationId, operationId);
    assert.equal(await restarted.sign(envelope), signature);
    assert.equal(providerCalls, 1, "durable signed replay returns the exact signature without another key call");
  } finally {
    await restarted?.closeAsync();
    await signer?.closeAsync();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
