import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { canonicalJson } from "../chain/crypto.js";
import { voteMessage } from "../chain/core.js";
import { reconcileSignerStartup } from "../node/signer-startup-reconciliation.js";

const chainId = "snn-startup-gate-test";
const validator = "a".repeat(64);
const signerInstanceId = "signer-test";
const genesis = { chainId, validators: [] };
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const emptyRecordsDigest = sha256("[]");

function digestRecords(records) {
  const normalized = records.map((record) => [
    record.tuple, record.message, record.status, record.signature ?? null,
  ]).sort((a, b) => a[0].localeCompare(b[0]));
  return sha256(JSON.stringify(normalized));
}

function hashDomain(domain, ...parts) {
  return createHash("sha256").update(domain).update(Buffer.concat(parts)).digest();
}
function field(value) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(value.length);
  return Buffer.concat([length, value]);
}
function u64(value) {
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(BigInt(value));
  return out;
}
function buildV3RecordProof(expected) {
  const publicKey = Buffer.from(expected.validator, "hex");
  const chain = Buffer.from(expected.chainId, "ascii");
  const owner = Buffer.from(expected.signerInstanceId, "ascii");
  const journalDigest = Buffer.from(expected.signerDigest, "hex");
  const challenge = Buffer.from(expected.challenge, "hex");
  const reconciliationDigest = Buffer.from(expected.reconciliationDigest, "hex");
  const transitionDigest = Buffer.alloc(32, 0x33);
  const operationId = Buffer.alloc(32, 0x44);
  const record = {
    schema_version: 3,
    chain_id: expected.chainId,
    validator_public_key: publicKey.toString("base64"),
    status: 1,
    owner_signer_instance_id: expected.signerInstanceId,
    ownership_epoch: "1",
    journal_generation: String(expected.signerGeneration),
    journal_digest: journalDigest.toString("base64"),
    audit_sequence: "3",
    last_transition_digest: transitionDigest.toString("base64"),
    last_operation_id: operationId.toString("base64"),
    startup_challenge: challenge.toString("base64"),
    startup_challenge_sequence: "3",
    reconciliation_digest: reconciliationDigest.toString("base64"),
  };
  const canonicalRecord = Buffer.concat([
    Buffer.from([0, 3]), field(chain), publicKey, Buffer.from([1]), field(owner),
    u64(1), u64(expected.signerGeneration), journalDigest, u64(3),
    transitionDigest, operationId, challenge, u64(3), reconciliationDigest,
  ]);
  const key = hashDomain("SNN-WITNESS-RECORD-KEY-v1", field(chain), publicKey);
  const commitment = hashDomain("SNN-WITNESS-RECORD-v1", canonicalRecord);
  const leaf = hashDomain("SNN-WITNESS-RECORD-LEAF-v1", key, commitment);
  const operationsRoot = hashDomain("SNN-WITNESS-MERKLE-EMPTY-v1", Buffer.from("OPERATIONS"));
  const conflictsRoot = hashDomain("SNN-WITNESS-MERKLE-EMPTY-v1", Buffer.from("CONFLICTS"));
  const appHash = hashDomain("SNN-WITNESS-APP-v1", field(chain), leaf, operationsRoot, conflictsRoot);
  const recordProof = {
    version: 1, chain_id: expected.chainId, height: "9", record,
    index: "0", total: "1", siblings: [],
    records_root: leaf.toString("base64"),
    operations_root: operationsRoot.toString("base64"),
    conflicts_root: conflictsRoot.toString("base64"),
    app_hash: appHash.toString("base64"),
  };
  return {
    recordProof,
    appHash: appHash.toString("hex"),
    untrustedLightBlock: {
      signed_header: { header: {
        chain_id: expected.chainId, height: "10", app_hash: appHash.toString("hex").toUpperCase(),
      } },
    },
  };
}

function fixture(overrides = {}) {
  const journalDigest = "e".repeat(64);
  const chain = {
    available: true,
    complete: true,
    identity: { chainId, validator },
    generation: 4,
    digest: "c".repeat(64),
    records: [],
    recordsDigest: emptyRecordsDigest,
    genesisHash: sha256(canonicalJson(genesis)),
    tipHeight: 0,
    tipHash: "b".repeat(64),
    hashAtCommittedHeight: null,
  };
  const nodeSafety = {
    available: true,
    complete: true,
    identity: { chainId, validator },
    generation: 8,
    digest: "d".repeat(64),
    records: [],
    recordsDigest: emptyRecordsDigest,
    height: 1,
    committedHeight: 0,
    committedHash: null,
  };
  const page = {
    version: 1,
    chainId,
    validator,
    challenge: null,
    recordCount: 0,
    offset: 0,
    returnedCount: 0,
    complete: true,
    nextCursor: null,
    records: [],
    stateDigest: journalDigest,
    freshness: "unproven-local",
  };
  const provider = {
    async readChainReplay() { return structuredClone(chain); },
    async readNodeSafety() { return structuredClone(nodeSafety); },
    async commitReconciliation(expected) {
      assert.equal(expected.reconciliationDigest.length, 64);
      return { accepted: true }; // test fixture; proof verification remains separate
    },
    async readWitnessProof(expected) {
      const proof = buildV3RecordProof(expected);
      return {
        ...expected,
        witnessHeight: 10,
        witnessAppHash: proof.appHash,
        witnessValidatorSetHash: "1".repeat(64),
        recordProof: proof.recordProof,
        untrustedLightBlock: proof.untrustedLightBlock,
      };
    },
    async verifyWitnessProof(proof, expected) {
      return proof.challenge === expected.challenge &&
        proof.signerDigest === expected.signerDigest &&
        proof.chainDigest === expected.chainDigest &&
        proof.nodeSafetyDigest === expected.nodeSafetyDigest;
    },
    async readCurrent() {
      return {
        chain: { generation: chain.generation, digest: chain.digest, recordsDigest: chain.recordsDigest },
        nodeSafety: {
          generation: nodeSafety.generation,
          digest: nodeSafety.digest,
          recordsDigest: nodeSafety.recordsDigest,
        },
      };
    },
  };
  const journal = {
    historySnapshot({ challenge }) {
      return { ...structuredClone(page), challenge };
    },
  };
  Object.assign(provider, overrides.provider ?? {});
  Object.assign(chain, overrides.chain ?? {});
  Object.assign(nodeSafety, overrides.nodeSafety ?? {});
  Object.assign(page, overrides.page ?? {});
  const trustContext = {
    version: 1,
    chainId,
    // Deliberately incomplete test trust material: it must never authorize signing.
    trustedLightBlock: { signed_header: { header: { chain_id: chainId, height: "1" } } },
    options: { trust_threshold: [1, 3], trusting_period: 1209600, clock_drift: 5 },
  };
  return { provider, journal, chain, nodeSafety, page, trustContext };
}

test("startup gate rejects a provider boolean when no locally trusted CometBFT LightBlock is supplied", async () => {
  const input = fixture();
  let providerBooleanCalled = false;
  input.provider.verifyWitnessProof = async () => {
    providerBooleanCalled = true;
    return true;
  };
  await assert.rejects(
    reconcileSignerStartup({ ...input, genesis, chainId, validator, signerInstanceId }),
    { code: "STARTUP_WITNESS_QUORUM_INVALID" },
  );
  assert.equal(providerBooleanCalled, false);
});

test("startup gate fails closed when v3 reconciliation cannot be committed", async () => {
  const input = fixture();
  input.provider.commitReconciliation = async () => { throw new Error("commit unavailable"); };
  await assert.rejects(
    reconcileSignerStartup({ ...input, genesis, chainId, validator, signerInstanceId }),
    { code: "STARTUP_WITNESS_COMMIT_FAILED" },
  );
});

test("startup gate refuses a missing or incomplete provider", async () => {
  const input = fixture();
  await assert.rejects(
    reconcileSignerStartup({ ...input, provider: {}, genesis, chainId, validator, signerInstanceId }),
    { code: "STARTUP_RECONCILIATION_PROVIDER_INVALID" },
  );
  input.provider.readNodeSafety = async () => ({ ...input.nodeSafety, complete: false });
  await assert.rejects(
    reconcileSignerStartup({ ...input, genesis, chainId, validator, signerInstanceId }),
    { code: "STARTUP_NODE_SAFETY_INCOMPLETE" },
  );
});

test("startup gate binds replay to the exact supplied Genesis", async () => {
  const input = fixture({ chain: { genesisHash: "9".repeat(64) } });
  await assert.rejects(
    reconcileSignerStartup({ ...input, genesis, chainId, validator, signerInstanceId }),
    { code: "STARTUP_CHAIN_NODE_TIP_CONFLICT" },
  );
});

test("startup gate rejects chain rollback behind the durable committed marker", async () => {
  const input = fixture({
    chain: { tipHeight: 5, hashAtCommittedHeight: "8".repeat(64) },
    nodeSafety: { height: 6, committedHeight: 4, committedHash: "7".repeat(64) },
  });
  await assert.rejects(
    reconcileSignerStartup({ ...input, genesis, chainId, validator, signerInstanceId }),
    { code: "STARTUP_CHAIN_NODE_TIP_CONFLICT" },
  );
});

test("startup gate rejects node safety intents absent from signer history", async () => {
  const message = voteMessage(chainId, "prevote", 1, 0, "2".repeat(64));
  const tuple = [chainId, validator, 1, 0, "prevote"].join("|");
  const records = [{ tuple, message, status: "intent", signature: null }];
  const input = fixture({
    nodeSafety: { records, recordsDigest: digestRecords(records) },
  });
  await assert.rejects(
    reconcileSignerStartup({ ...input, genesis, chainId, validator, signerInstanceId }),
    { code: "STARTUP_NODE_SAFETY_SIGNER_HISTORY_CONFLICT" },
  );
});

test("startup gate rejects chain certificates absent from signer history", async () => {
  const tuple = [chainId, validator, 1, 0, "prevote"].join("|");
  const message = voteMessage(chainId, "prevote", 1, 0, "2".repeat(64));
  const records = [{ tuple, message, status: "signed", signature: "3".repeat(128) }];
  const input = fixture({
    chain: { records, recordsDigest: digestRecords(records) },
  });
  await assert.rejects(
    reconcileSignerStartup({ ...input, genesis, chainId, validator, signerInstanceId }),
    { code: "STARTUP_CHAIN_REPLAY_SIGNER_HISTORY_CONFLICT" },
  );
});

test("startup gate cryptographically verifies every signed local history record", async () => {
  const input = fixture();
  const envelope = {
    version: 1, chainId, validator, height: 1, round: 0,
    operation: "prevote", targetHash: "2".repeat(64),
  };
  const message = voteMessage(chainId, "prevote", 1, 0, envelope.targetHash);
  const requestId = sha256(canonicalJson(envelope));
  input.journal.historySnapshot = ({ challenge }) => ({
    ...structuredClone(input.page),
    challenge,
    recordCount: 1,
    returnedCount: 1,
    records: [{
      envelope, message, requestId, status: "signed",
      signature: "3".repeat(128),
    }],
    stateDigest: "9".repeat(64),
  });
  await assert.rejects(
    reconcileSignerStartup({ ...input, genesis, chainId, validator, signerInstanceId }),
    { code: "STARTUP_SIGNER_HISTORY_SIGNATURE_INVALID" },
  );
});

test("startup gate rejects malformed and incomplete signer history", async () => {
  const input = fixture({ page: { complete: false, nextCursor: "cursor" } });
  await assert.rejects(
    reconcileSignerStartup({ ...input, genesis, chainId, validator, signerInstanceId }),
    { code: "STARTUP_SIGNER_HISTORY_CURSOR_INVALID" },
  );
  const incomplete = fixture({ page: { complete: false, nextCursor: null } });
  await assert.rejects(
    reconcileSignerStartup({ ...incomplete, genesis, chainId, validator, signerInstanceId }),
    { code: "STARTUP_SIGNER_HISTORY_CURSOR_INVALID" },
  );
});

test("legacy schema v2 record proofs cannot authorize the v3 startup gate", async () => {
  const legacy = fixture({
    provider: {
      async readWitnessProof(expected) {
        const proof = buildV3RecordProof(expected);
        const recordProof = structuredClone(proof.recordProof);
        recordProof.record.schema_version = 2;
        delete recordProof.record.reconciliation_digest;
        return {
          ...expected,
          witnessHeight: 10,
          witnessAppHash: proof.appHash,
          witnessValidatorSetHash: "1".repeat(64),
          recordProof,
          untrustedLightBlock: proof.untrustedLightBlock,
        };
      },
    },
  });
  await assert.rejects(
    reconcileSignerStartup({ ...legacy, genesis, chainId, validator, signerInstanceId }),
    { code: "STARTUP_WITNESS_RECORD_PROOF_INVALID" },
  );
});

test("startup gate rejects stale, mismatched, or unverifiable witness quorum proofs", async () => {
  const stale = fixture({
    provider: {
      async readWitnessProof(expected) {
        const proof = buildV3RecordProof(expected);
        return {
          ...expected,
          challenge: "0".repeat(64),
          witnessHeight: 10,
          witnessAppHash: proof.appHash,
          witnessValidatorSetHash: "1".repeat(64),
          recordProof: proof.recordProof,
          untrustedLightBlock: proof.untrustedLightBlock,
        };
      },
    },
  });
  await assert.rejects(
    reconcileSignerStartup({ ...stale, genesis, chainId, validator, signerInstanceId }),
    { code: "STARTUP_WITNESS_PROOF_INVALID" },
  );
  const invalid = fixture({
    provider: { async verifyWitnessProof() { return false; } },
  });
  await assert.rejects(
    reconcileSignerStartup({ ...invalid, genesis, chainId, validator, signerInstanceId }),
    { code: "STARTUP_WITNESS_QUORUM_INVALID" },
  );
});

test("startup gate rejects a Witness proof with a changed reconciliation digest or signer generation", async () => {
  const badDigest = fixture({
    provider: {
      async readWitnessProof(expected) {
        const proof = buildV3RecordProof(expected);
        return {
          ...expected,
          reconciliationDigest: "0".repeat(64),
          witnessHeight: 10,
          witnessAppHash: proof.appHash,
          witnessValidatorSetHash: "1".repeat(64),
          recordProof: proof.recordProof,
          untrustedLightBlock: proof.untrustedLightBlock,
        };
      },
    },
  });
  await assert.rejects(
    reconcileSignerStartup({ ...badDigest, genesis, chainId, validator, signerInstanceId }),
    { code: "STARTUP_WITNESS_PROOF_INVALID" },
  );
  const badGeneration = fixture({
    provider: {
      async readWitnessProof(expected) {
        const proof = buildV3RecordProof(expected);
        return {
          ...expected,
          signerGeneration: expected.signerGeneration + 1,
          witnessHeight: 10,
          witnessAppHash: proof.appHash,
          witnessValidatorSetHash: "1".repeat(64),
          recordProof: proof.recordProof,
          untrustedLightBlock: proof.untrustedLightBlock,
        };
      },
    },
  });
  await assert.rejects(
    reconcileSignerStartup({ ...badGeneration, genesis, chainId, validator, signerInstanceId }),
    { code: "STARTUP_WITNESS_PROOF_INVALID" },
  );
});

test("startup gate rejects source changes while reconciliation is in progress", async () => {
  const input = fixture({
    provider: {
      async readCurrent() {
        return {
          chain: { generation: 5, digest: "9".repeat(64), recordsDigest: emptyRecordsDigest },
          nodeSafety: {
            generation: 8, digest: "d".repeat(64), recordsDigest: emptyRecordsDigest,
          },
        };
      },
    },
  });
  await assert.rejects(
    reconcileSignerStartup({ ...input, genesis, chainId, validator, signerInstanceId }),
    { code: "STARTUP_SOURCE_CHANGED_DURING_RECONCILIATION" },
  );
});

test("startup gate rereads signer history and rejects a concurrent journal mutation", async () => {
  const input = fixture();
  let reads = 0;
  input.journal.historySnapshot = ({ challenge }) => {
    reads += 1;
    return {
      ...structuredClone(input.page),
      challenge,
      stateDigest: reads === 1 ? "e".repeat(64) : "9".repeat(64),
    };
  };
  await assert.rejects(
    reconcileSignerStartup({ ...input, genesis, chainId, validator, signerInstanceId }),
    { code: "STARTUP_SIGNER_HISTORY_CHANGED" },
  );
});

test("source records digest is checked before any witness proof can authorize startup", async () => {
  const input = fixture({
    nodeSafety: { recordsDigest: "0".repeat(64) },
  });
  await assert.rejects(
    reconcileSignerStartup({ ...input, genesis, chainId, validator, signerInstanceId }),
    { code: "STARTUP_NODE_SAFETY_RECORD_DIGEST_MISMATCH" },
  );
});
