import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAccount, toHex } from "../js/signing.js";
import { ValidatorSignerJournal } from "../node/validator-signer-journal.js";

// Issue #209: an absent signer journal cannot be distinguished from deletion,
// disk loss, or rollback to a snapshot predating enrollment. Production startup
// must halt instead of silently starting from an empty journal.

const CHAIN_ID = "missing-journal-test";

async function fixture() {
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const privateKeyDer = toHex(account.privateKeyDer);
  const dataDir = mkdtempSync(join(tmpdir(), "snn-missing-journal-"));
  const journalPath = join(dataDir, "validator-signer-journal.json");
  const lockPath = join(dataDir, "validator-signer-journal.lock");
  const open = (onMissingJournal) => new ValidatorSignerJournal({
    dataDir, chainId: CHAIN_ID, publicKey, privateKeyDer, onMissingJournal,
  });
  const proposal = (targetHash) => ({
    version: 1, chainId: CHAIN_ID, validator: publicKey,
    height: 9, round: 0, operation: "proposal", polkaRound: -1, targetHash,
  });
  return { publicKey, dataDir, journalPath, lockPath, open, proposal };
}

test("halt mode refuses to start without a journal and leaves no lock or journal behind", async () => {
  const f = await fixture();
  try {
    assert.throws(() => f.open("halt"), /SIGNER_JOURNAL_MISSING/);
    assert.equal(existsSync(f.journalPath), false, "halt mode must not create a journal");
    assert.equal(existsSync(f.lockPath), false, "a refused start must release its lock");
    // Still refused on retry: there is no implicit fallback.
    assert.throws(() => f.open("halt"), /SIGNER_JOURNAL_MISSING/);
  } finally {
    rmSync(f.dataDir, { recursive: true, force: true });
  }
});

test("unknown missing-journal policies are rejected", async () => {
  const f = await fixture();
  try {
    for (const policy of ["", "reset", "Create", null, true]) {
      assert.throws(() => f.open(policy), TypeError);
    }
  } finally {
    rmSync(f.dataDir, { recursive: true, force: true });
  }
});

test("explicit first enrollment writes the canonical empty journal once, then halt mode opens it", async () => {
  const f = await fixture();
  try {
    const enrolling = f.open("create");
    assert.equal(existsSync(f.journalPath), false, "nothing is written before enrollment is authorized");
    assert.equal(enrolling.ensurePersisted(), true);
    assert.equal(enrolling.ensurePersisted(), false, "a second call must not rewrite the journal");
    enrolling.close();
    assert.deepEqual(JSON.parse(readFileSync(f.journalPath, "utf8")), {
      version: 1, chainId: CHAIN_ID, publicKey: f.publicKey, records: {},
    });

    const restarted = f.open("halt");
    assert.deepEqual(restarted.state.records, {});
    assert.equal(restarted.ensurePersisted(), false);
    restarted.close();
  } finally {
    rmSync(f.dataDir, { recursive: true, force: true });
  }
});

test("a deleted journal halts instead of allowing a conflicting re-signature", async () => {
  const f = await fixture();
  try {
    const first = f.open("create");
    await first.sign(f.proposal("a".repeat(64)));
    first.close();
    assert.equal(existsSync(f.journalPath), true);

    // Normal restart keeps anti-equivocation history.
    const restarted = f.open("halt");
    await assert.rejects(restarted.sign(f.proposal("b".repeat(64))), { code: "SIGNER_ANTI_EQUIVOCATION_CONFLICT" });
    restarted.close();

    // Simulate disk loss / deletion. The production policy halts.
    unlinkSync(f.journalPath);
    assert.throws(() => f.open("halt"), /SIGNER_JOURNAL_MISSING/);

    // Contrast: the permissive test-only policy would forget the earlier
    // signature and sign a conflicting proposal for the same height and round.
    // This is exactly the equivocation halt mode prevents.
    const permissive = f.open("create");
    const conflicting = await permissive.sign(f.proposal("b".repeat(64)));
    assert.match(conflicting, /^[0-9a-f]{128}$/);
    permissive.close();
  } finally {
    rmSync(f.dataDir, { recursive: true, force: true });
  }
});

test("ensurePersisted refuses to run on a closed journal", async () => {
  const f = await fixture();
  try {
    const journal = f.open("create");
    journal.close();
    assert.throws(() => journal.ensurePersisted(), /SIGNER_JOURNAL_CLOSED/);
    assert.equal(existsSync(f.journalPath), false);
  } finally {
    rmSync(f.dataDir, { recursive: true, force: true });
  }
});
