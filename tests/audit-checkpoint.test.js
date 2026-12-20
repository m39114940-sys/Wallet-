import test from "node:test";
import assert from "node:assert/strict";
import { buildAuditCheckpoint, assertAuditCheckpointContext } from "../node/audit-checkpoint.js";

test("audit checkpoint exposes the existing accepted tip and certificate without adding authority", () => {
  const blocks = [
    { height: 0, hash: "genesis-hash" },
    { height: 1, hash: "block-1", certificate: { signatures: ["sig-a", "sig-b", "sig-c"] } },
  ];
  const checkpoint = buildAuditCheckpoint({ chainId: "snn-testnet", blocks });
  assert.equal(checkpoint.kind, "snn.audit-checkpoint");
  assert.equal(checkpoint.genesisHash, "genesis-hash");
  assert.equal(checkpoint.height, 1);
  assert.equal(checkpoint.blockHash, "block-1");
  assert.equal(checkpoint.previousBlockHash, "genesis-hash");
  assert.deepEqual(checkpoint.block.certificate, blocks[1].certificate);
  assert.equal(checkpoint.source, "locally-accepted-chain");
  assertAuditCheckpointContext(checkpoint, { chainId: "snn-testnet", genesisHash: "genesis-hash" });
});

test("audit checkpoint rejects a different chain or genesis", () => {
  const checkpoint = buildAuditCheckpoint({
    chainId: "snn-testnet",
    blocks: [{ height: 0, hash: "genesis-hash" }],
  });
  assert.throws(
    () => assertAuditCheckpointContext(checkpoint, { chainId: "other-chain", genesisHash: "genesis-hash" }),
    { code: "AUDIT_CHECKPOINT_INVALID" },
  );
  assert.throws(
    () => assertAuditCheckpointContext(checkpoint, { chainId: "snn-testnet", genesisHash: "rolled-back-genesis" }),
    { code: "AUDIT_CHECKPOINT_INVALID" },
  );
});

test("audit checkpoint rejects malformed or non-contiguous local chain tips", () => {
  assert.throws(() => buildAuditCheckpoint({ chainId: "snn-testnet", blocks: [] }), TypeError);
  assert.throws(() => buildAuditCheckpoint({
    chainId: "snn-testnet",
    blocks: [{ height: 0, hash: "g" }, { height: 2, hash: "gap" }],
  }), TypeError);
});
