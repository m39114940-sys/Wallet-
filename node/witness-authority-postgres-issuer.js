// Safe composition of the authority state issuer with its PostgreSQL sequence store.
import { createWitnessAuthorityStateIssuer } from "./witness-authority-state-issuer.js";
import { createPostgresWitnessAuthoritySequenceAllocator } from "./witness-authority-postgres-sequence.js";

export function createPostgresWitnessAuthorityStateIssuer({
  pool,
  authorityId,
  keyId,
  authoritySetVersion,
  privateKey,
  readAuthoritativeState,
}) {
  const allocateStatementSequence = createPostgresWitnessAuthoritySequenceAllocator({
    pool,
    authorityId,
  });
  return createWitnessAuthorityStateIssuer({
    authorityId,
    keyId,
    authoritySetVersion,
    privateKey,
    readAuthoritativeState,
    allocateStatementSequence,
  });
}
