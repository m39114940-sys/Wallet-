// Signer journal <-> anti-rollback witness integration (contract section 5/6/8).
// Uses the real provider-neutral client against the in-process reference service.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAccount, toHex } from "../js/signing.js";
import { signText } from "../chain/crypto.js";
import { ValidatorSignerJournal, computeSignerJournalDigest } from "../node/validator-signer-journal.js";
import { createRemoteSignerWitnessClient } from "../node/signer-anti-rollback-witness.js";
import { createSignerWitnessService } from "../node/signer-witness-service.js";

const CHAIN_ID = "snn-signer-witness-test";
const FINGERPRINT = "b".repeat(64);
const clientKey = (value) => createHash("sha256").update(JSON.stringify([
  value.chainId, value.validatorPublicKey, value.signerInstanceId,
])).digest("hex");

function memoryBackend() {
  const records = new Map();
  let tail = Promise.resolve();
  return {
    records,
    async read(id) { await tail; return records.get(id) ?? null; },
    async transact(id, callback) {
      const run = tail.then(async () => {
        const current = records.get(id) ?? null;
        const { nextState, result } = await callback(current);
        if (nextState !== current) records.set(id, nextState);
        return result;
      });
      tail = run.catch(() => {});
      return run;
    },
  };
}

async function setup() {
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const privateKeyDer = toHex(account.privateKeyDer);
  const identity = { chainId: CHAIN_ID, validatorPublicKey: publicKey, signerInstanceId: "signer-01" };
  const backend = memoryBackend();
  const service = createSignerWitnessService({
    backend,
    clients: { [FINGERPRINT]: [clientKey(identity)] },
    authorizeEnrollment: async () => true,
  });
  const routes = {
    "/v1/witness/read": service.read,
    "/v1/witness/enroll": service.enroll,
    "/v1/witness/advance": service.advance,
    "/v1/witness/update-digest": service.updateDigest,
  };
  const transport = { failOn: null, calls: [] };
  const client = createRemoteSignerWitnessClient({
    endpoint: "https://witness.example",
    identity,
    clientIdentity: { key: "test-key", cert: "test-cert" },
    serverFingerprint: "c".repeat(64),
    request: async ({ path, body }) => {
      transport.calls.push(path);
      if (transport.failOn === path) throw new Error("simulated network loss");
      try {
        return { status: 200, body: await routes[path]({ clientFingerprint: FINGERPRINT, request: body }) };
      } catch (error) {
        return { status: 409, body: { error: error.code ?? "WITNESS_REQUEST_REJECTED" } };
      }
    },
  });
  const root = mkdtempSync(join(tmpdir(), "snn-signer-witness-"));
  chmodSync(root, 0o700);
  const dataDir = join(root, "signer");
  mkdirSync(dataDir, { mode: 0o700 });
  const keyCalls = [];
  const signMessage = async (message) => { keyCalls.push(message); return signText(privateKeyDer, message); };
  const open = (options = {}) => new ValidatorSignerJournal({
    dataDir, chainId: CHAIN_ID, publicKey, signMessage, witness: client,
    onMissingJournal: "halt", ...options,
  });
  const emptyDigest = computeSignerJournalDigest({ version: 1, chainId: CHAIN_ID, publicKey, records: {} });
  await client.enroll({ initialJournalDigest: emptyDigest, approval: "operator-approval-token-0001" });
  // First enrollment ceremony: create the journal only after the witness anchors it.
  const first = open({ onMissingJournal: "create" });
  await first.attachWitness();
  first.ensurePersisted();
  await first.closeAsync();
  const envelope = (height, round, operation = "prevote") => ({
    version: 1, chainId: CHAIN_ID, validator: publicKey, height, round, operation,
    targetHash: "a".repeat(64),
  });
  return { root, dataDir, client, transport, keyCalls, open, envelope, publicKey, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("every signature is witnessed by advance then digest-only update and survives restart", async () => {
  const ctx = await setup();
  try {
    const journal = ctx.open();
    await journal.attachWitness();
    const s1 = await journal.sign(ctx.envelope(1, 0));
    await journal.sign(ctx.envelope(1, 0, "precommit"));
    const witnessed = await ctx.client.read();
    assert.equal(witnessed.generation, 2);
    assert.equal(witnessed.lastCommittedSequence, 5); // advance 2g, update-digest 2g+1
    assert.equal(witnessed.journalDigest, computeSignerJournalDigest(journal.state));
    assert.equal(witnessed.journalDigest, journal.historySnapshot({ challenge: "e".repeat(64) }).stateDigest);
    await journal.closeAsync();

    const restarted = ctx.open();
    assert.deepEqual(await restarted.attachWitness(), { generation: 2, journalDigest: witnessed.journalDigest });
    const before = ctx.transport.calls.length;
    assert.equal(await restarted.sign(ctx.envelope(1, 0)), s1, "exact replay returns the stored signature");
    assert.equal(ctx.transport.calls.length, before, "replay of a settled record needs no witness transition");
    await restarted.closeAsync();
  } finally { ctx.cleanup(); }
});

test("signing is refused before the witness is attached and nothing is written", async () => {
  const ctx = await setup();
  try {
    const journal = ctx.open();
    await assert.rejects(journal.sign(ctx.envelope(1, 0)), /SIGNER_WITNESS_NOT_ATTACHED/);
    assert.equal(Object.keys(journal.state.records).length, 0);
    assert.equal(ctx.keyCalls.length, 0);
    await journal.closeAsync();
  } finally { ctx.cleanup(); }
});

test("a failed or ambiguous witness advance never reaches the key provider and faults persistently", async () => {
  const ctx = await setup();
  try {
    const journal = ctx.open();
    await journal.attachWitness();
    ctx.transport.failOn = "/v1/witness/advance";
    await assert.rejects(journal.sign(ctx.envelope(1, 0)), /SIGNER_WITNESS_ADVANCE_FAILED/);
    assert.equal(ctx.keyCalls.length, 0);
    ctx.transport.failOn = null;
    await assert.rejects(journal.sign(ctx.envelope(2, 0)), /SIGNER_JOURNAL_STORAGE_FAULT/);
    assert.equal(ctx.keyCalls.length, 0);
    await journal.closeAsync();

    // Local intent is durable but unwitnessed: restart must halt, not reset.
    const restarted = ctx.open();
    await assert.rejects(restarted.attachWitness(), /SIGNER_WITNESS_JOURNAL_MISMATCH/);
    await restarted.closeAsync();
  } finally { ctx.cleanup(); }
});

test("a failed digest-only update withholds the signature and halts on restart", async () => {
  const ctx = await setup();
  try {
    const journal = ctx.open();
    await journal.attachWitness();
    ctx.transport.failOn = "/v1/witness/update-digest";
    await assert.rejects(journal.sign(ctx.envelope(1, 0)), /SIGNER_WITNESS_DIGEST_UPDATE_FAILED/);
    assert.equal(ctx.keyCalls.length, 1);
    ctx.transport.failOn = null;
    await assert.rejects(journal.sign(ctx.envelope(1, 0)), /SIGNER_JOURNAL_STORAGE_FAULT/,
      "the withheld signature is not released by a retry in the faulted process");
    await journal.closeAsync();

    const restarted = ctx.open();
    await assert.rejects(restarted.attachWitness(), /SIGNER_WITNESS_JOURNAL_MISMATCH/);
    await restarted.closeAsync();
  } finally { ctx.cleanup(); }
});

test("a crash after the witnessed intent but before signing halts with a pending digest update", async () => {
  const ctx = await setup();
  try {
    const journal = ctx.open({ signMessage: async () => { throw new Error("provider crashed"); } });
    await journal.attachWitness();
    await assert.rejects(journal.sign(ctx.envelope(1, 0)), /provider crashed/);
    await assert.rejects(journal.sign(ctx.envelope(2, 0)), /SIGNER_JOURNAL_STORAGE_FAULT/);
    await journal.closeAsync();

    const restarted = ctx.open();
    await assert.rejects(restarted.attachWitness(), /SIGNER_WITNESS_DIGEST_UPDATE_PENDING/);
    await restarted.closeAsync();
  } finally { ctx.cleanup(); }
});

test("restoring an older journal snapshot is detected by the witness", async () => {
  const ctx = await setup();
  try {
    const journal = ctx.open();
    await journal.attachWitness();
    await journal.sign(ctx.envelope(1, 0));
    const backup = join(ctx.root, "journal-backup.json");
    copyFileSync(journal.path, backup);
    await journal.sign(ctx.envelope(2, 0));
    await journal.closeAsync();

    copyFileSync(backup, join(ctx.dataDir, "validator-signer-journal.json"));
    const restored = ctx.open();
    await assert.rejects(restored.attachWitness(), /SIGNER_WITNESS_JOURNAL_MISMATCH/);
    await assert.rejects(restored.sign(ctx.envelope(2, 0)), /SIGNER_WITNESS_NOT_ATTACHED/);
    await restored.closeAsync();
  } finally { ctx.cleanup(); }
});

test("an unenrolled or unreachable witness halts attachment", async () => {
  const ctx = await setup();
  try {
    ctx.transport.failOn = "/v1/witness/read";
    const journal = ctx.open();
    await assert.rejects(journal.attachWitness(), /SIGNER_WITNESS_UNAVAILABLE/);
    await journal.closeAsync();
  } finally { ctx.cleanup(); }

  const other = await setup();
  try {
    // A second validator identity that was never enrolled with the witness.
    const account = await createAccount();
    const publicKey = toHex(account.publicKey);
    const identity = { chainId: CHAIN_ID, validatorPublicKey: publicKey, signerInstanceId: "signer-01" };
    const unenrolled = createRemoteSignerWitnessClient({
      endpoint: "https://witness.example", identity,
      clientIdentity: { key: "k", cert: "c" }, serverFingerprint: "c".repeat(64),
      request: async () => ({ status: 200, body: { state: { ...identity, status: "unenrolled" } } }),
    });
    const dir = join(other.root, "fresh");
    mkdirSync(dir, { mode: 0o700 });
    const journal = new ValidatorSignerJournal({
      dataDir: dir, chainId: CHAIN_ID, publicKey,
      privateKeyDer: toHex(account.privateKeyDer), witness: unenrolled,
    });
    await assert.rejects(journal.attachWitness(), /SIGNER_WITNESS_UNENROLLED/);
    assert.equal(existsSync(join(dir, "validator-signer-journal.json")), false);
    await journal.closeAsync();
  } finally { other.cleanup(); }
});

test("journal configuration rejects an incomplete witness client", async () => {
  const account = await createAccount();
  const root = mkdtempSync(join(tmpdir(), "snn-signer-witness-cfg-"));
  chmodSync(root, 0o700);
  try {
    assert.throws(() => new ValidatorSignerJournal({
      dataDir: join(root, "d"), chainId: CHAIN_ID, publicKey: toHex(account.publicKey),
      privateKeyDer: toHex(account.privateKeyDer), witness: { read() {} },
    }), /configuration is invalid/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
