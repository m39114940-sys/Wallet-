import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { Consensus } from "../chain/consensus.js";
import { buildBlock, createGenesisConfig, genesisBlock, genesisState } from "../chain/core.js";
import { verifyText } from "../chain/crypto.js";
import { ConsensusSafetyStore } from "../node/consensus-safety.js";
import { ValidatorSignerJournal } from "../node/validator-signer-journal.js";
import { createTlsIdentity } from "../node/tls.js";
import { RemoteValidatorSignerService } from "../node/remote-validator-signer-service.js";
import { createRemoteValidatorSignerHttpsServer } from "../node/remote-validator-signer-https.js";
import { createRemoteValidatorSignerClient } from "../node/remote-validator-signer-client.js";

function consensusIdentity() {
  const pair = generateKeyPairSync("ed25519");
  return {
    publicKey: pair.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex"),
    privateKeyDer: pair.privateKey.export({ type: "pkcs8", format: "der" }).toString("hex"),
  };
}

async function startRemoteSigner({ signer, signerDataDir, clientIdentity, serverIdentity, chainId }) {
  const journal = new ValidatorSignerJournal({
    dataDir: signerDataDir,
    chainId,
    publicKey: signer.publicKey,
    privateKeyDer: signer.privateKeyDer,
  });
  const service = new RemoteValidatorSignerService({
    authorizations: [{
      clientFingerprint: clientIdentity.fingerprint,
      chainId,
      validator: signer.publicKey,
      journal,
    }],
  });
  const server = createRemoteValidatorSignerHttpsServer({
    service,
    key: serverIdentity.key,
    cert: serverIdentity.cert,
    clientCa: clientIdentity.cert,
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "localhost", resolve);
  });
  const client = createRemoteValidatorSignerClient({
    endpoint: `https://localhost:${server.address().port}`,
    chainId,
    validator: signer.publicKey,
    identity: clientIdentity,
    ca: serverIdentity.cert,
    serverFingerprint: serverIdentity.fingerprint,
  });
  return {
    client,
    async close() {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      await service.close();
    },
  };
}

test("remote mTLS signer replays the exact durable V2 proposal after node and signer restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "snn-remote-consensus-v2-"));
  const safetyDir = join(root, "node-safety");
  const signerDir = join(root, "signer-journal");
  mkdirSync(safetyDir, { recursive: true, mode: 0o700 });
  const signer = consensusIdentity();
  const chainId = "remote-consensus-v2-restart-test";
  const clientIdentity = createTlsIdentity("snn-consensus-client");
  const serverIdentity = createTlsIdentity("localhost");
  let remote;

  try {
    const genesis = createGenesisConfig({
      chainId,
      timestamp: Date.now() - 1000,
      allocations: [],
      validators: [{ publicKey: signer.publicKey, stake: "1000000" }],
    });
    const parent = genesisBlock(genesis);
    const candidateBlock = buildBlock({
      height: 1,
      timestamp: Date.now(),
      prevHash: parent.hash,
      txs: [],
    });

    const firstStore = new ConsensusSafetyStore({
      dataDir: safetyDir,
      chainId,
      validator: signer.publicKey,
    });
    firstStore.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    firstStore.beginHeight(1);

    remote = await startRemoteSigner({
      signer,
      signerDataDir: signerDir,
      clientIdentity,
      serverIdentity,
      chainId,
    });

    const firstMessages = [];
    const makeConsensus = (store, client, assemble) => {
      const node = {
        genesis,
        tip: parent,
        blocks: [parent],
        state: genesisState(genesis),
        storageLock: {},
        consensusSafety: store,
        pendingEvidence: async () => [],
        assemble,
        gossip: (_route, message) => firstMessages.push(message),
      };
      const consensus = new Consensus({ node, keys: client, roundMs: 1000 });
      consensus.height = 1;
      consensus.round = 0;
      consensus.valid = null;
      consensus.proposed = new Set();
      consensus.onProposal = async () => "new";
      return consensus;
    };

    const first = makeConsensus(firstStore, remote.client, async () => candidateBlock);
    await first.propose();
    const firstProposal = firstMessages.find((message) => message.kind === "proposal")?.payload;
    assert.ok(firstProposal, "first validator proposal must be published");
    assert.deepEqual(firstStore.getProposal(1, 0).block, candidateBlock);
    assert.equal(await verifyText(signer.publicKey,
      (await import("../chain/core.js")).proposalMessage(chainId, 1, 0, -1, candidateBlock.hash),
      firstProposal.signature), true);

    await remote.close();
    remote = null;

    const reopenedStore = new ConsensusSafetyStore({
      dataDir: safetyDir,
      chainId,
      validator: signer.publicKey,
    });
    reopenedStore.load({ chainHeight: 0, blocks: [] });
    reopenedStore.beginHeight(1);

    remote = await startRemoteSigner({
      signer,
      signerDataDir: signerDir,
      clientIdentity,
      serverIdentity,
      chainId,
    });

    let assemblyAttempts = 0;
    const resumedMessages = [];
    const resumedNode = {
      genesis,
      tip: parent,
      blocks: [parent],
      state: genesisState(genesis),
      storageLock: {},
      consensusSafety: reopenedStore,
      pendingEvidence: async () => [],
      assemble: async () => {
        assemblyAttempts++;
        throw new Error("must recover the exact durable proposal instead of assembling a new block");
      },
      gossip: (_route, message) => resumedMessages.push(message),
    };
    const resumed = new Consensus({ node: resumedNode, keys: remote.client, roundMs: 1000 });
    resumed.height = 1;
    resumed.round = 0;
    resumed.valid = null;
    resumed.proposed = new Set();
    resumed.onProposal = async () => "new";

    await resumed.propose();
    const replayed = resumedMessages.find((message) => message.kind === "proposal")?.payload;
    assert.ok(replayed, "recovered proposal must be published after restart");
    assert.equal(assemblyAttempts, 0, "recovery must not assemble a replacement block");
    assert.deepEqual(replayed.block, candidateBlock);
    assert.equal(replayed.signature, firstProposal.signature,
      "the signer journal must replay the exact prior signature for the exact proposal message");
  } finally {
    if (remote) await remote.close();
    rmSync(root, { recursive: true, force: true });
  }
});
