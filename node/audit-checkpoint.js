// Read-only checkpoint view for already-running SmartNode auditors.
// This is a transport format for existing, locally accepted chain state, not a new
// consensus vote, authority, or cryptographic proof of freshness.
export function buildAuditCheckpoint({ chainId, blocks }) {
  if (typeof chainId !== "string" || chainId.length < 1 || !Array.isArray(blocks) || blocks.length < 1) {
    throw new TypeError("audit checkpoint requires a chain id and a non-empty accepted chain");
  }
  const genesis = blocks[0];
  const tip = blocks[blocks.length - 1];
  if (!genesis || typeof genesis.hash !== "string" || !tip ||
      !Number.isSafeInteger(tip.height) || tip.height < 0 ||
      typeof tip.hash !== "string") {
    throw new TypeError("accepted chain has an invalid genesis or tip");
  }
  if (tip.height !== blocks.length - 1) {
    throw new TypeError("accepted chain heights are not contiguous");
  }
  return Object.freeze({
    version: 1,
    kind: "snn.audit-checkpoint",
    chainId,
    genesisHash: genesis.hash,
    height: tip.height,
    blockHash: tip.hash,
    previousBlockHash: tip.height === 0 ? null : blocks[blocks.length - 2]?.hash ?? null,
    // Include the exact accepted block and its consensus certificate. Consumers must
    // independently verify the certificate and chain context; this endpoint is not an attestation.
    block: structuredClone(tip),
    source: "locally-accepted-chain",
  });
}

export function assertAuditCheckpointContext(checkpoint, { chainId, genesisHash }) {
  if (!checkpoint || typeof checkpoint !== "object" || Array.isArray(checkpoint) ||
      checkpoint.version !== 1 || checkpoint.kind !== "snn.audit-checkpoint" ||
      checkpoint.chainId !== chainId || checkpoint.genesisHash !== genesisHash ||
      !Number.isSafeInteger(checkpoint.height) || checkpoint.height < 0 ||
      typeof checkpoint.blockHash !== "string" ||
      !checkpoint.block || checkpoint.block.height !== checkpoint.height ||
      checkpoint.block.hash !== checkpoint.blockHash ||
      checkpoint.source !== "locally-accepted-chain") {
    const error = new Error("audit checkpoint context or structure is invalid");
    error.code = "AUDIT_CHECKPOINT_INVALID";
    throw error;
  }
  return checkpoint;
}
