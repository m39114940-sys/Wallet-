import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAccount, toHex } from "../js/signing.js";
import { ValidatorSignerJournal } from "../node/validator-signer-journal.js";

const MAX_BYTES = 16 * 1024 * 1024;
const CHAIN_ID = "signer-journal-size-cap";

async function fixture() {
  const account = await createAccount();
  const dataDir = mkdtempSync(join(tmpdir(), "snn-journal-size-"));
  const journal = new ValidatorSignerJournal({
    dataDir, chainId: CHAIN_ID, publicKey: toHex(account.publicKey),
    privateKeyDer: toHex(account.privateKeyDer), onMissingJournal: "create",
  });
  return { dataDir, journal, path: join(dataDir, "validator-signer-journal.json") };
}

test("signer journal refuses an oversized file before allocating its contents", async () => {
  const f = await fixture();
  try {
    f.journal.ensurePersisted();
    f.journal.close();
    writeFileSync(f.path, JSON.stringify({ padding: "x".repeat(MAX_BYTES) }));
    assert.throws(() => new ValidatorSignerJournal({
      dataDir: f.dataDir, chainId: CHAIN_ID,
      publicKey: JSON.parse(readFileSync(f.path, "utf8")).publicKey ?? "a".repeat(64),
      privateKeyDer: "00", onMissingJournal: "halt",
    }), /SIGNER_JOURNAL_TOO_LARGE/);
  } finally {
    try { f.journal.close(); } catch {}
    rmSync(f.dataDir, { recursive: true, force: true });
  }
});

test("signer journal refuses to persist state above the same byte ceiling", async () => {
  const f = await fixture();
  try {
    assert.throws(
      () => f.journal.persist({ padding: "x".repeat(MAX_BYTES) }),
      { code: "SIGNER_JOURNAL_TOO_LARGE" },
    );
    assert.equal(f.journal.fault?.code, "SIGNER_JOURNAL_TOO_LARGE");
  } finally {
    f.journal.close();
    rmSync(f.dataDir, { recursive: true, force: true });
  }
});
