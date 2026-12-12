import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { canonicalJson } from "../chain/crypto.js";
import { voteMessage } from "../chain/core.js";
import { reconcileSignerStartup } from "../node/signer-startup-reconciliation.js";

const chainId = "snn-startup-gate-test";
const validator = "a".repeat(64);
const genesis = { chainId, validators: [] };
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const emptyRecordsDigest = sha256("[]");

function digestRecords(records) {
  const normalized = records.map((record) => [
    record.tuple, record.message, record.status, record.signature ?? null,
  ]).sort((a, b) => a[0].localeCompare(b[0]));
  return sha256(JSON.stringify(normalized));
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
    async readTrustedWitnessValidatorSet() {
      return {
        version: 1,
        chainId,
        source: "out-of-band-pinned",
        validFromHeight: 1,
        validatorSetHash: "1".repeat(64),
      };
    },
    async readWitnessProof(expected) {
      return {
        ...expected,
        signerGeneration: 0,
        witnessHeight: 1,
        witnessAppHash: "f".repeat(64),
        witnessValidatorSetHash: "1".repeat(64),
        quorumCertificate: { signatures: ["test-only"] },
      };
    },
    async readSignerAntiRollbackWitness() {
      return {
        chainId,
        validatorPublicKey: validator,
        signerInstanceId: "signer-instance-test",
        status: "enrolled",
        generation: 0,
        journalDigest: "e".repeat(64),
        lastCommittedSequence: 1,
      };
    },
    async verifyWitnessProof(proof, expected, trustedWitnessSet, antiRollbackState) {
      return trustedWitnessSet?.source === "out-of-band-pinned" &&
        trustedWitnessSet?.chainId === expected.chainId &&
        trustedWitnessSet?.validatorSetHash === proof.witnessValidatorSetHash &&
        antiRollbackState?.status === "enrolled" &&
        antiRollbackState?.generation === proof.signerGeneration &&
        antiRollbackState?.journalDigest === proof.signerDigest &&
        proof.challenge === expected.challenge &&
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
  return { provider, journal, chain, nodeSafety, page };
}

test("startup gate accepts matching replay, safety state, signer journal and a verified nonce-bound witness proof", async () => {
  const input = fixture();
  const result = await reconcileSignerStartup({
    ...input, genesis, chainId, validator,
  });
  assert.equal(result.status, "reconciled");
  assert.equal(result.signingAllowed, true);
  assert.equal(result.chainTipHeight, 0);
  assert.equal(result.signerRecordCount, 0);
});

test("startup gate refuses a missing or incomplete provider", async () => {
  const input = fixture();
  await assert.rejects(
    reconcileSignerStartup({ ...input, provider: {}, genesis, chainId, validator }),
    { code: "STARTUP_RECONCILIATION_PROVIDER_INVALID" },
  );
  input.provider.readNodeSafety = async () => ({ ...input.nodeSafety, complete: false });
  await assert.rejects(
    reconcileSignerStartup({ ...input, genesis, chainId, validator }),
    { code: "STARTUP_NODE_SAFETY_INCOMPLETE" },
  );
});

test("startup gate binds replay to the exact supplied Genesis", async () => {
  const input = fixture({ chain: { genesisHash: "9".repeat(64) } });
  await assert.rejects(
    reconcileSignerStartup({ ...input, genesis, chainId, validator }),
    { code: "STARTUP_CHAIN_NODE_TIP_CONFLICT" },
  );
});

test("startup gate rejects chain rollback behind the durable committed marker", async () => {
  const input = fixture({
    chain: { tipHeight: 5, hashAtCommittedHeight: "8".repeat(64) },
    nodeSafety: { height: 6, committedHeight: 4, committedHash: "7".repeat(64) },
  });
  await assert.rejects(
    reconcileSignerStartup({ ...input, genesis, chainId, validator }),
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
    reconcileSignerStartup({ ...input, genesis, chainId, validator }),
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
    reconcileSignerStartup({ ...input, genesis, chainId, validator }),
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
    reconcileSignerStartup({ ...input, genesis, chainId, validator }),
    { code: "STARTUP_SIGNER_HISTORY_SIGNATURE_INVALID" },
  );
});

test("startup gate rejects malformed and incomplete signer history", async () => {
  const input = fixture({ page: { complete: false, nextCursor: "cursor" } });
  await assert.rejects(
    reconcileSignerStartup({ ...input, genesis, chainId, validator }),
    { code: "STARTUP_SIGNER_HISTORY_CURSOR_INVALID" },
  );
  const incomplete = fixture({ page: { complete: false, nextCursor: null } });
  await assert.rejects(
    reconcileSignerStartup({ ...incomplete, genesis, chainId, validator }),
    { code: "STARTUP_SIGNER_HISTORY_CURSOR_INVALID" },
  );
});

test("startup gate rejects stale, mismatched, or unverifiable witness quorum proofs", async () => {
  const stale = fixture({
    provider: {
      async readWitnessProof(expected) {
        return {
          ...expected,
          challenge: "0".repeat(64),
          signerGeneration: 0,
          witnessHeight: 1,
          witnessAppHash: "f".repeat(64),
          witnessValidatorSetHash: "1".repeat(64),
          quorumCertificate: { signatures: ["test-only"] },
        };
      },
    },
  });
  await assert.rejects(
    reconcileSignerStartup({ ...stale, genesis, chainId, validator }),
    { code: "STARTUP_WITNESS_PROOF_INVALID" },
  );
  const invalid = fixture({
    provider: { async verifyWitnessProof() { return false; } },
  });
  await assert.rejects(
    reconcileSignerStartup({ ...invalid, genesis, chainId, validator }),
    { code: "STARTUP_WITNESS_QUORUM_INVALID" },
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
    reconcileSignerStartup({ ...input, genesis, chainId, validator }),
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
    reconcileSignerStartup({ ...input, genesis, chainId, validator }),
    { code: "STARTUP_SIGNER_HISTORY_CHANGED" },
  );
});

test("source records digest is checked before any witness proof can authorize startup", async () => {
  const input = fixture({
    nodeSafety: { recordsDigest: "0".repeat(64) },
  });
  await assert.rejects(
    reconcileSignerStartup({ ...input, genesis, chainId, validator }),
    { code: "STARTUP_NODE_SAFETY_RECORD_DIGEST_MISMATCH" },
  );
});

test("startup gate rejects a committed marker ahead of the node safety height", async () => {
  const committedHash = "8".repeat(64);
  const input = fixture({
    chain: {
      tipHeight: 5,
      tipHash: "b".repeat(64),
      hashAtCommittedHeight: committedHash,
    },
    nodeSafety: {
      height: 3,
      committedHeight: 4,
      committedHash,
    },
  });
  await assert.rejects(
    reconcileSignerStartup({ ...input, genesis, chainId, validator }),
    { code: "STARTUP_CHAIN_NODE_TIP_CONFLICT" },
  );
});

test("startup gate requires an independently pinned Witness validator set", async () => {
  const missing = fixture();
  delete missing.provider.readTrustedWitnessValidatorSet;
  await assert.rejects(
    reconcileSignerStartup({ ...missing, genesis, chainId, validator }),
    { code: "STARTUP_WITNESS_TRUST_ROOT_UNAVAILABLE" },
  );

  const untrusted = fixture({
    provider: {
      async readTrustedWitnessValidatorSet() {
        return {
          version: 1, chainId, source: "proof-supplied",
          validFromHeight: 1, validatorSetHash: "1".repeat(64),
        };
      },
    },
  });
  await assert.rejects(
    reconcileSignerStartup({ ...untrusted, genesis, chainId, validator }),
    { code: "STARTUP_WITNESS_TRUST_ROOT_INVALID" },
  );
});

test("startup gate rejects a quorum proof for a different pinned Witness validator set", async () => {
  const input = fixture({
    provider: {
      async readWitnessProof(expected) {
        return {
          ...expected,
          signerGeneration: 0,
          witnessHeight: 1,
          witnessAppHash: "f".repeat(64),
          witnessValidatorSetHash: "2".repeat(64),
          quorumCertificate: { signatures: ["test-only"] },
        };
      },
    },
  });
  await assert.rejects(
    reconcileSignerStartup({ ...input, genesis, chainId, validator }),
    { code: "STARTUP_WITNESS_PROOF_INVALID" },
  );
});

test("startup gate rejects a proof older than the pinned Witness set activation height", async () => {
  const input = fixture({
    provider: {
      async readTrustedWitnessValidatorSet() {
        return {
          version: 1, chainId, source: "out-of-band-pinned",
          validFromHeight: 2, validatorSetHash: "1".repeat(64),
        };
      },
    },
  });
  await assert.rejects(
    reconcileSignerStartup({ ...input, genesis, chainId, validator }),
    { code: "STARTUP_WITNESS_PROOF_INVALID" },
  );
});

test("startup gate rejects Witness trust-pin rotation during reconciliation", async () => {
  const input = fixture();
  let reads = 0;
  input.provider.readTrustedWitnessValidatorSet = async () => {
    reads += 1;
    return {
      version: 1,
      chainId,
      source: "out-of-band-pinned",
      validFromHeight: 1,
      validatorSetHash: reads === 1 ? "1".repeat(64) : "2".repeat(64),
    };
  };
  await assert.rejects(
    reconcileSignerStartup({ ...input, genesis, chainId, validator }),
    { code: "STARTUP_WITNESS_TRUST_ROOT_CHANGED" },
  );
  assert.equal(reads, 2, "the trust pin must be checked again before startup is authorized");
});


test("startup gate passes the independently pinned validator-set metadata to the cryptographic verifier", async () => {
  let verifierTrustPin = null;
  const input = fixture({
    provider: {
      async verifyWitnessProof(proof, expected, trustedWitnessSet) {
        verifierTrustPin = trustedWitnessSet;
        return trustedWitnessSet?.source === "out-of-band-pinned" &&
          trustedWitnessSet?.chainId === expected.chainId &&
          trustedWitnessSet?.validatorSetHash === proof.witnessValidatorSetHash &&
          proof.challenge === expected.challenge;
      },
    },
  });
  const result = await reconcileSignerStartup({ ...input, genesis, chainId, validator });
  assert.equal(result.signingAllowed, true);
  assert.deepEqual(verifierTrustPin, {
    version: 1,
    chainId,
    source: "out-of-band-pinned",
    validFromHeight: 1,
    validatorSetHash: "1".repeat(64),
  });
});


test("startup gate requires an independently enrolled anti-rollback witness", async () => {
  const missing = fixture();
  delete missing.provider.readSignerAntiRollbackWitness;
  await assert.rejects(
    reconcileSignerStartup({ ...missing, genesis, chainId, validator }),
    { code: "STARTUP_RECONCILIATION_PROVIDER_INVALID" },
  );
  const revoked = fixture({
    provider: {
      async readSignerAntiRollbackWitness() {
        return {
          chainId, validatorPublicKey: validator,
          signerInstanceId: "signer-instance-test",
          status: "revoked", generation: 0,
          journalDigest: "e".repeat(64), lastCommittedSequence: 1,
        };
      },
    },
  });
  await assert.rejects(
    reconcileSignerStartup({ ...revoked, genesis, chainId, validator }),
    { code: "STARTUP_SIGNER_ANTI_ROLLBACK_WITNESS_MISMATCH" },
  );
});

test("startup gate rejects an older external generation or journal digest", async () => {
  for (const state of [
    { generation: 1, journalDigest: "e".repeat(64), lastCommittedSequence: 2 },
    { generation: 0, journalDigest: "9".repeat(64), lastCommittedSequence: 1 },
  ]) {
    const input = fixture({
      provider: {
        async readSignerAntiRollbackWitness() {
          return {
            chainId, validatorPublicKey: validator,
            signerInstanceId: "signer-instance-test",
            status: "enrolled", ...state,
          };
        },
      },
    });
    await assert.rejects(
      reconcileSignerStartup({ ...input, genesis, chainId, validator }),
      { code: "STARTUP_SIGNER_ANTI_ROLLBACK_WITNESS_MISMATCH" },
    );
  }
});

test("startup gate rejects anti-rollback witness changes during reconciliation", async () => {
  const input = fixture();
  let reads = 0;
  input.provider.readSignerAntiRollbackWitness = async () => {
    reads += 1;
    return {
      chainId, validatorPublicKey: validator,
      signerInstanceId: "signer-instance-test",
      status: "enrolled",
      generation: 0,
      journalDigest: "e".repeat(64),
      lastCommittedSequence: reads === 1 ? 1 : 2,
    };
  };
  await assert.rejects(
    reconcileSignerStartup({ ...input, genesis, chainId, validator }),
    { code: "STARTUP_SIGNER_ANTI_ROLLBACK_WITNESS_CHANGED" },
  );
  assert.equal(reads, 2);
});


test("startup gate passes the independently read anti-rollback anchor to the quorum verifier", async () => {
  let verifierAnchor = null;
  let witnessReads = 0;
  const input = fixture({
    provider: {
      async readSignerAntiRollbackWitness() {
        witnessReads += 1;
        return {
          chainId, validatorPublicKey: validator,
          signerInstanceId: "signer-instance-test",
          status: "enrolled", generation: 0,
          journalDigest: "e".repeat(64), lastCommittedSequence: 1,
        };
      },
      async verifyWitnessProof(proof, expected, trustedWitnessSet, antiRollbackState) {
        verifierAnchor = antiRollbackState;
        return trustedWitnessSet?.source === "out-of-band-pinned" &&
          antiRollbackState?.generation === proof.signerGeneration &&
          antiRollbackState?.journalDigest === expected.signerDigest;
      },
    },
  });
  const result = await reconcileSignerStartup({ ...input, genesis, chainId, validator });
  assert.equal(result.signingAllowed, true);
  assert.equal(witnessReads, 2, "anti-rollback state must be re-read before authorization");
  assert.deepEqual(verifierAnchor, {
    chainId, validatorPublicKey: validator,
    signerInstanceId: "signer-instance-test",
    status: "enrolled", generation: 0,
    journalDigest: "e".repeat(64), lastCommittedSequence: 1,
  });
});


test("startup gate refuses a missing signer journal instead of treating it as first enrollment", async () => {
  const input = fixture();
  input.journal.journalWasMissingAtStartup = true;
  let providerCalls = 0;
  for (const name of ["readChainReplay", "readNodeSafety", "readWitnessProof",
    "readSignerAntiRollbackWitness", "readTrustedWitnessValidatorSet"]) {
    const original = input.provider[name];
    input.provider[name] = async (...args) => {
      providerCalls += 1;
      return original(...args);
    };
  }
  await assert.rejects(
    reconcileSignerStartup({ ...input, genesis, chainId, validator }),
    { code: "STARTUP_SIGNER_JOURNAL_MISSING_AFTER_ENROLLMENT" },
  );
  assert.equal(providerCalls, 0,
    "missing local signer history must be rejected before trusting external startup responses");
});
