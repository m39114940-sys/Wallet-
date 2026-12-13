// Canonical empty V1 validator-signer journal bytes.
// This mirrors ValidatorSignerJournal.load()'s first-enrollment state and JSON.stringify order.
import { createHash } from "node:crypto";

const CHAIN_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const PUBLIC_KEY = /^[0-9a-f]{64}$/;

export function canonicalEmptyValidatorSignerJournalBytes({ chainId, validatorPublicKey }) {
  if (typeof chainId !== "string" || !CHAIN_ID.test(chainId) ||
      typeof validatorPublicKey !== "string" || !PUBLIC_KEY.test(validatorPublicKey)) {
    throw new TypeError("empty signer journal identity is invalid");
  }
  const serialized = JSON.stringify({
    version: 1,
    chainId,
    publicKey: validatorPublicKey,
    records: {},
  });
  return Buffer.from(serialized, "utf8");
}

export function canonicalEmptyValidatorSignerJournalDigest(identity) {
  return createHash("sha256")
    .update(canonicalEmptyValidatorSignerJournalBytes(identity))
    .digest();
}
