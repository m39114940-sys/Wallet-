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
