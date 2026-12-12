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
