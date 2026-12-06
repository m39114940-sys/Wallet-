import { test } from "node:test";
import assert from "node:assert/strict";
import { createAccount, toHex } from "../js/signing.js";
import { signText, signValidatorMessage, verifyText } from "../chain/crypto.js";

test("external signer signs without exposing private key material", async () => {
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const privateKeyDer = toHex(account.privateKeyDer);
  const signer = {
    publicKey,
    async sign(message) {
      return signText(privateKeyDer, message);
    },
  };
  assert.equal(Object.hasOwn(signer, "privateKeyDer"), false);
  const message = "snn-signer-interface-test";
  const signature = await signValidatorMessage(signer, message);
  assert.equal(await verifyText(publicKey, message, signature), true);
});

test("legacy DER signer shape remains compatible", async () => {
  const account = await createAccount();
  const signer = {
    publicKey: toHex(account.publicKey),
    privateKeyDer: toHex(account.privateKeyDer),
  };
  const signature = await signValidatorMessage(signer, "legacy-signer-test");
  assert.equal(await verifyText(signer.publicKey, "legacy-signer-test", signature), true);
});

test("unavailable and malformed external signers fail closed", async () => {
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  await assert.rejects(signValidatorMessage({ publicKey }, "message"), /unavailable/);
  await assert.rejects(signValidatorMessage({
    publicKey,
    async sign() { throw new Error("remote signer offline"); },
  }, "message"), /remote signer offline/);
  await assert.rejects(signValidatorMessage({
    publicKey,
    async sign() { return "00"; },
  }, "message"), /invalid signature/);
});

test("a signer returning a valid signature for a different public key is rejected", async () => {
  const [expected, other] = await Promise.all([createAccount(), createAccount()]);
  const signer = {
    publicKey: toHex(expected.publicKey),
    async sign(message) {
      return signText(toHex(other.privateKeyDer), message);
    },
  };
  await assert.rejects(signValidatorMessage(signer, "identity-binding-test"), /invalid signature or wrong key/);
});

test("external signer signature is bound to the exact message", async () => {
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const privateKeyDer = toHex(account.privateKeyDer);
  const signer = { publicKey, sign: (message) => signText(privateKeyDer, message) };
  const signature = await signValidatorMessage(signer, "proposal-A");
  assert.equal(await verifyText(publicKey, "proposal-A", signature), true);
  assert.equal(await verifyText(publicKey, "proposal-B", signature), false);
});


test("Consensus proposal and vote paths use the external signer", async () => {
  const account = await createAccount();
  const publicKey = toHex(account.publicKey);
  const privateKeyDer = toHex(account.privateKeyDer);
  const signer = {
    publicKey,
    async sign(message) {
      return signText(privateKeyDer, message);
    },
  };
  const messages = [];
  const node = {
    genesis: { chainId: "external-signer-consensus-test" },
    pendingEvidence: async () => [],
    assemble: async () => ({ hash: "a".repeat(64) }),
    gossip: (_route, message) => messages.push(message),
  };
  const consensus = new (await import("../chain/consensus.js")).Consensus({ node, keys: signer, roundMs: 1000 });
  consensus.height = 1;
  consensus.round = 0;
  consensus.valid = null;
  consensus.proposed = new Set();
  consensus.onProposal = async () => "new";
  await consensus.propose();

  const proposal = messages.find((m) => m.kind === "proposal")?.payload;
  assert.ok(proposal, "proposal was gossiped");
  assert.equal(await verifyText(
    publicKey,
    (await import("../chain/core.js")).proposalMessage(node.genesis.chainId, 1, 0, -1, proposal.block.hash),
    proposal.signature,
  ), true);

  consensus.sent = new Set();
  consensus.votes = new Map();
  consensus.outbox = new Map();
  await consensus.vote("prevote", 0, "b".repeat(64));
  const vote = messages.find((m) => m.kind === "vote")?.payload;
  assert.ok(vote, "vote was gossiped");
  assert.equal(await verifyText(
    publicKey,
    (await import("../chain/core.js")).voteMessage(node.genesis.chainId, "prevote", 1, 0, "b".repeat(64)),
    vote.signature,
  ), true);
});
