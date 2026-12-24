// The key provider is wired into validator signing. These tests fix the wire format:
// a provider must produce the same Ed25519-over-message signature that verifyText()
// accepts, so a provider-backed signer stays compatible with every other validator
// and client on the network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { voteMessage } from "../chain/core.js";
import { verifyText } from "../chain/crypto.js";
import {
  ExternalKeyProvider,
  InMemoryKeyProvider,
  LocalFileKeyProvider,
  KeyProviderError,
  signMessageWithKeyProvider,
} from "../node/key-provider.js";
import { ValidatorSignerJournal } from "../node/validator-signer-journal.js";

const CHAIN_ID = "snn-key-provider-test";
const SEED = "11".repeat(32);
const BLOCK = "a".repeat(64);

function setup() {
  const root = mkdtempSync(join(tmpdir(), "snn-kp-wiring-"));
  chmodSync(root, 0o700);
  const dataDir = join(root, "signer");
  mkdirSync(dataDir, { mode: 0o700 });
  return { root, dataDir, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function envelope(publicKey, height, round, operation = "prevote") {
  return {
    version: 1,
    chainId: CHAIN_ID,
    validator: publicKey,
    height,
    round,
    operation,
    targetHash: BLOCK,
  };
}

// A stand-in for a PKCS#11/HSM agent: `pubkey`, `sign <hex of message bytes>`, `health`.
function writeAgent(dir) {
  const path = join(dir, "signer-agent.mjs");
  const source = `
import { createPrivateKey, createPublicKey, sign } from "node:crypto";
const seed = "${SEED}";
const der = Buffer.from("302e020100300506032b657004220420" + seed, "hex");
const key = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
const command = process.argv[2];
if (command === "pubkey") {
  const spki = createPublicKey(key).export({ format: "der", type: "spki" });
  process.stdout.write(spki.subarray(spki.length - 32).toString("hex"));
} else if (command === "health") {
  process.stdout.write("ok");
} else if (command === "sign") {
  process.stdout.write(sign(null, Buffer.from(process.argv[3], "hex"), key).toString("hex"));
} else {
  process.exit(2);
}
`;
  writeFileSync(path, source, { mode: 0o600 });
  return path;
}

test("a provider-backed signature is the same Ed25519-over-message signature verifyText accepts", async () => {
  const provider = new InMemoryKeyProvider(SEED);
  const signMessage = signMessageWithKeyProvider(provider);
  const message = voteMessage(CHAIN_ID, "prevote", 1, 0, BLOCK);
  const signature = await signMessage(message);
  assert.equal(signature.length, 128);
  assert.equal(await verifyText(provider.publicKey, message, signature), true);
  assert.equal(await verifyText(provider.publicKey, message + "x", signature), false);
});

test("the journal signs through a key provider with signatures every verifier accepts", async () => {
  const ctx = setup();
  try {
    const provider = new InMemoryKeyProvider(SEED);
    const journal = new ValidatorSignerJournal({
      dataDir: ctx.dataDir,
      chainId: CHAIN_ID,
      publicKey: provider.publicKey,
      keyProvider: provider,
    });
    assert.equal(journal.keyProvider, provider);
    const first = await journal.sign(envelope(provider.publicKey, 1, 0));
    assert.equal(await verifyText(provider.publicKey, voteMessage(CHAIN_ID, "prevote", 1, 0, BLOCK), first), true);
    const replay = await journal.sign(envelope(provider.publicKey, 1, 0));
    assert.equal(replay, first);
    const nextRound = await journal.sign(envelope(provider.publicKey, 1, 1));
    assert.notEqual(nextRound, first);
    assert.equal(await verifyText(provider.publicKey, voteMessage(CHAIN_ID, "prevote", 1, 1, BLOCK), nextRound), true);
    await journal.closeAsync();
  } finally {
    ctx.cleanup();
  }
});

test("a journal rejects a key provider whose public key is not the journal public key", () => {
  const ctx = setup();
  try {
    const provider = new InMemoryKeyProvider(SEED);
    const other = new InMemoryKeyProvider("22".repeat(32));
    assert.throws(() => new ValidatorSignerJournal({
      dataDir: ctx.dataDir,
      chainId: CHAIN_ID,
      publicKey: other.publicKey,
      keyProvider: provider,
    }), TypeError);
    assert.throws(() => new ValidatorSignerJournal({
      dataDir: ctx.dataDir,
      chainId: CHAIN_ID,
      publicKey: provider.publicKey,
      keyProvider: provider,
      signMessage: async () => "00",
    }), TypeError);
  } finally {
    ctx.cleanup();
  }
});

test("a working external agent signs, and a missing agent refuses to start the signer", async () => {
  const ctx = setup();
  try {
    const agent = writeAgent(ctx.root);
    const provider = new ExternalKeyProvider(process.execPath, [agent]);
    const dataDir = join(ctx.dataDir, "external");
    mkdirSync(dataDir, { mode: 0o700 });
    const journal = new ValidatorSignerJournal({
      dataDir,
      chainId: CHAIN_ID,
      publicKey: provider.publicKey,
      keyProvider: provider,
    });
    const signature = await journal.sign(envelope(provider.publicKey, 1, 0));
    assert.equal(await verifyText(provider.publicKey, voteMessage(CHAIN_ID, "prevote", 1, 0, BLOCK), signature), true);
    await journal.closeAsync();

    const broken = new ExternalKeyProvider("/nonexistent/snn-signer-agent");
    assert.throws(() => broken.publicKey, (err) => err instanceof KeyProviderError && err.code === "UNAVAILABLE");
    assert.throws(() => new ValidatorSignerJournal({
      dataDir: join(ctx.dataDir, "broken"),
      chainId: CHAIN_ID,
      publicKey: provider.publicKey,
      keyProvider: broken,
    }), (err) => err instanceof KeyProviderError && err.code === "UNAVAILABLE");
  } finally {
    ctx.cleanup();
  }
});

test("provider-backed journal fails closed when the provider cannot sign, and does not advance", async () => {
  const ctx = setup();
  try {
    const provider = new InMemoryKeyProvider(SEED);
    const journal = new ValidatorSignerJournal({
      dataDir: ctx.dataDir,
      chainId: CHAIN_ID,
      publicKey: provider.publicKey,
      keyProvider: provider,
    });
    const originalSign = provider.sign.bind(provider);
    provider.sign = async () => { throw new KeyProviderError("SIGN_FAILED", "agent offline"); };
    await assert.rejects(journal.sign(envelope(provider.publicKey, 1, 0)), (err) => err.code === "SIGN_FAILED");
    const records = Object.values(journal.state.records);
    assert.equal(records.some((record) => record.status === "signed"), false);
    // A durable intent whose outcome is unknown is never signed twice: the journal
    // refuses to invoke the provider again for that tuple.
    provider.sign = originalSign;
    await assert.rejects(journal.sign(envelope(provider.publicKey, 1, 0)),
      (err) => err.code === "SIGNER_KEY_INVOCATION_OUTCOME_UNKNOWN");
    await journal.closeAsync();
  } finally {
    ctx.cleanup();
  }
});

test("a provider that returns a signature for another key is rejected before use", async () => {
  const provider = new InMemoryKeyProvider(SEED);
  const other = new InMemoryKeyProvider("22".repeat(32));
  const message = "some message";
  provider.sign = async () => other.sign(new Uint8Array(Buffer.from(message, "utf8")));
  await assert.rejects(signMessageWithKeyProvider(provider)(message),
    (err) => err instanceof KeyProviderError && err.code === "SIGNATURE_INVALID");
});

test("a local file provider with loose permissions is refused", { skip: process.platform === "win32" }, () => {
  const ctx = setup();
  try {
    const path = join(ctx.root, "seed.hex");
    writeFileSync(path, SEED, { mode: 0o644 });
    assert.throws(() => new LocalFileKeyProvider(path), (err) => err.code === "BAD_PERMISSIONS");
  } finally {
    ctx.cleanup();
  }
});
