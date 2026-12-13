-- Cryptographic append-only audit chain for each authority-local validator journal.
-- This migration intentionally fails closed if legacy audit events already exist.
-- Such databases require an operator-reviewed, externally anchored backfill; never
-- fabricate historical hashes or silently reset an audit checkpoint.

BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM witness_local_signing_audit) OR
     EXISTS (SELECT 1 FROM witness_local_journal_head WHERE audit_sequence <> 0) THEN
    RAISE EXCEPTION 'WITNESS_AUDIT_HASH_BACKFILL_REQUIRED';
  END IF;
END;
$$;

ALTER TABLE witness_local_signing_audit
  ADD COLUMN previous_audit_hash bytea NOT NULL
    DEFAULT decode(repeat('00', 32), 'hex')
    CHECK (octet_length(previous_audit_hash) = 32),
  ADD COLUMN audit_hash bytea NOT NULL
    CHECK (octet_length(audit_hash) = 32 AND audit_hash <> previous_audit_hash),
  ADD COLUMN result_code text
    CHECK (result_code IS NULL OR result_code ~ '^[A-Z0-9_:-]{1,128}

ALTER TABLE witness_local_journal_head
  ADD COLUMN audit_hash bytea NOT NULL
    DEFAULT decode(repeat('00', 32), 'hex')
    CHECK (octet_length(audit_hash) = 32);

CREATE OR REPLACE FUNCTION witness_local_guard_audit_insert()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  op witness_local_signing_operations%ROWTYPE;
  h witness_local_journal_head%ROWTYPE;
BEGIN
  SELECT * INTO op FROM witness_local_signing_operations
    WHERE chain_id = NEW.chain_id AND validator_public_key = NEW.validator_public_key
      AND operation_id = NEW.operation_id;
  IF NOT FOUND OR op.request_digest <> NEW.request_digest OR op.fence_epoch <> NEW.fence_epoch THEN
    RAISE EXCEPTION 'WITNESS_LOCAL_AUDIT_OPERATION_MISMATCH';
  END IF;
  SELECT * INTO h FROM witness_local_journal_head
    WHERE chain_id = NEW.chain_id AND validator_public_key = NEW.validator_public_key;
  IF NOT FOUND OR NEW.audit_sequence <> h.audit_sequence + 1 THEN
    RAISE EXCEPTION 'WITNESS_LOCAL_AUDIT_SEQUENCE_INVALID';
  END IF;
  IF NEW.previous_audit_hash IS DISTINCT FROM h.audit_hash OR
     NEW.audit_hash = NEW.previous_audit_hash THEN
    RAISE EXCEPTION 'WITNESS_LOCAL_AUDIT_HASH_LINK_INVALID';
  END IF;
  IF (NEW.event_type = 'RESERVED' AND (op.phase <> 'RESERVED' OR NEW.result_code IS NOT NULL)) OR
     (NEW.event_type = 'INTENT_COMMITTED' AND
       (op.phase <> 'INTENT_COMMITTED' OR NEW.result_code IS DISTINCT FROM op.intent_receipt_payload->>'resultCode')) OR
     (NEW.event_type = 'RESULT_COMMITTED' AND
       (op.phase <> 'RESULT_COMMITTED' OR NEW.result_code IS DISTINCT FROM op.result_receipt_payload->>'resultCode')) OR
     (NEW.event_type = 'REJECTED' AND (op.phase <> 'REJECTED' OR NEW.result_code IS NULL)) THEN
    RAISE EXCEPTION 'WITNESS_LOCAL_AUDIT_PHASE_OR_RESULT_CODE_INVALID';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION witness_local_guard_journal_head()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  a witness_local_signing_audit%ROWTYPE;
BEGIN
  IF ROW(NEW.chain_id, NEW.validator_public_key, NEW.signer_instance_id)
     IS DISTINCT FROM ROW(OLD.chain_id, OLD.validator_public_key, OLD.signer_instance_id) THEN
    RAISE EXCEPTION 'WITNESS_LOCAL_HEAD_IDENTITY_IMMUTABLE';
  END IF;
  IF OLD.enrollment_status = 'REVOKED' AND NEW.enrollment_status <> 'REVOKED' THEN
    RAISE EXCEPTION 'WITNESS_LOCAL_REVOCATION_ROLLBACK';
  END IF;
  IF NEW.fence_epoch < OLD.fence_epoch OR NEW.generation < OLD.generation OR
     NEW.audit_sequence < OLD.audit_sequence THEN
    RAISE EXCEPTION 'WITNESS_LOCAL_HEAD_ROLLBACK';
  END IF;
  IF NEW.audit_sequence <> OLD.audit_sequence + 1 THEN
    RAISE EXCEPTION 'WITNESS_LOCAL_AUDIT_SEQUENCE_MUST_ADVANCE_ONCE';
  END IF;
  IF NEW.generation = OLD.generation THEN
    IF NEW.journal_digest IS DISTINCT FROM OLD.journal_digest THEN
      RAISE EXCEPTION 'WITNESS_LOCAL_DIGEST_WITHOUT_GENERATION';
    END IF;
  ELSIF NEW.generation <> OLD.generation + 1 THEN
    RAISE EXCEPTION 'WITNESS_LOCAL_HEAD_MUST_ADVANCE_ONCE';
  END IF;
  IF NEW.audit_hash = OLD.audit_hash THEN
    RAISE EXCEPTION 'WITNESS_LOCAL_AUDIT_HASH_MUST_ADVANCE';
  END IF;
  SELECT * INTO a FROM witness_local_signing_audit
    WHERE chain_id=NEW.chain_id AND validator_public_key=NEW.validator_public_key
      AND audit_sequence=NEW.audit_sequence;
  IF NOT FOUND OR a.previous_audit_hash IS DISTINCT FROM OLD.audit_hash OR
     a.audit_hash IS DISTINCT FROM NEW.audit_hash THEN
    RAISE EXCEPTION 'WITNESS_LOCAL_HEAD_AUDIT_HASH_MISMATCH';
  END IF;
  RETURN NEW;
END;
$;

-- Dedicated no-login role for the authority-local adapter. Deployment login
-- principals must be granted membership explicitly; this role is not a table
-- owner and cannot mutate identity, delete rows, truncate tables, or alter DDL.
DO $
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'witness_local_adapter_runtime') THEN
    CREATE ROLE witness_local_adapter_runtime NOLOGIN;
  END IF;
END;
$;

GRANT USAGE ON SCHEMA public TO witness_local_adapter_runtime;
GRANT SELECT ON witness_local_authority_identity, witness_local_journal_head,
  witness_local_signing_operations, witness_local_signing_audit
  TO witness_local_adapter_runtime;
GRANT INSERT (
  chain_id, validator_public_key, operation_id, signer_instance_id,
  operation_type, consensus_height, consensus_round, request_digest,
  message_digest, fence_epoch, phase
) ON witness_local_signing_operations TO witness_local_adapter_runtime;
GRANT UPDATE (
  phase, previous_generation, resulting_generation, previous_journal_digest,
  resulting_journal_digest, result_digest, intent_receipt_payload,
  result_receipt_payload, rejection_receipt_payload, rejection_code, completed_at
) ON witness_local_signing_operations TO witness_local_adapter_runtime;
GRANT INSERT (
  audit_sequence, chain_id, validator_public_key, operation_id, event_type,
  request_digest, fence_epoch, previous_generation, resulting_generation,
  previous_journal_digest, resulting_journal_digest, previous_audit_hash, audit_hash, result_code
) ON witness_local_signing_audit TO witness_local_adapter_runtime;
GRANT UPDATE (generation, journal_digest, audit_sequence, audit_hash)
  ON witness_local_journal_head TO witness_local_adapter_runtime;

COMMIT;
);

ALTER TABLE witness_local_journal_head
  ADD COLUMN audit_hash bytea NOT NULL
    DEFAULT decode(repeat('00', 32), 'hex')
    CHECK (octet_length(audit_hash) = 32);

CREATE OR REPLACE FUNCTION witness_local_guard_audit_insert()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  op witness_local_signing_operations%ROWTYPE;
  h witness_local_journal_head%ROWTYPE;
BEGIN
  SELECT * INTO op FROM witness_local_signing_operations
    WHERE chain_id = NEW.chain_id AND validator_public_key = NEW.validator_public_key
      AND operation_id = NEW.operation_id;
  IF NOT FOUND OR op.request_digest <> NEW.request_digest OR op.fence_epoch <> NEW.fence_epoch THEN
    RAISE EXCEPTION 'WITNESS_LOCAL_AUDIT_OPERATION_MISMATCH';
  END IF;
  SELECT * INTO h FROM witness_local_journal_head
    WHERE chain_id = NEW.chain_id AND validator_public_key = NEW.validator_public_key;
  IF NOT FOUND OR NEW.audit_sequence <> h.audit_sequence + 1 THEN
    RAISE EXCEPTION 'WITNESS_LOCAL_AUDIT_SEQUENCE_INVALID';
  END IF;
  IF NEW.previous_audit_hash IS DISTINCT FROM h.audit_hash OR
     NEW.audit_hash = NEW.previous_audit_hash THEN
    RAISE EXCEPTION 'WITNESS_LOCAL_AUDIT_HASH_LINK_INVALID';
  END IF;
  IF (NEW.event_type = 'RESERVED' AND op.phase <> 'RESERVED') OR
     (NEW.event_type = 'INTENT_COMMITTED' AND op.phase <> 'INTENT_COMMITTED') OR
     (NEW.event_type = 'RESULT_COMMITTED' AND op.phase <> 'RESULT_COMMITTED') OR
     (NEW.event_type = 'REJECTED' AND op.phase <> 'REJECTED') THEN
    RAISE EXCEPTION 'WITNESS_LOCAL_AUDIT_PHASE_INVALID';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION witness_local_guard_journal_head()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  a witness_local_signing_audit%ROWTYPE;
BEGIN
  IF ROW(NEW.chain_id, NEW.validator_public_key, NEW.signer_instance_id)
     IS DISTINCT FROM ROW(OLD.chain_id, OLD.validator_public_key, OLD.signer_instance_id) THEN
    RAISE EXCEPTION 'WITNESS_LOCAL_HEAD_IDENTITY_IMMUTABLE';
  END IF;
  IF OLD.enrollment_status = 'REVOKED' AND NEW.enrollment_status <> 'REVOKED' THEN
    RAISE EXCEPTION 'WITNESS_LOCAL_REVOCATION_ROLLBACK';
  END IF;
  IF NEW.fence_epoch < OLD.fence_epoch OR NEW.generation < OLD.generation OR
     NEW.audit_sequence < OLD.audit_sequence THEN
    RAISE EXCEPTION 'WITNESS_LOCAL_HEAD_ROLLBACK';
  END IF;
  IF NEW.audit_sequence <> OLD.audit_sequence + 1 THEN
    RAISE EXCEPTION 'WITNESS_LOCAL_AUDIT_SEQUENCE_MUST_ADVANCE_ONCE';
  END IF;
  IF NEW.generation = OLD.generation THEN
    IF NEW.journal_digest IS DISTINCT FROM OLD.journal_digest THEN
      RAISE EXCEPTION 'WITNESS_LOCAL_DIGEST_WITHOUT_GENERATION';
    END IF;
  ELSIF NEW.generation <> OLD.generation + 1 THEN
    RAISE EXCEPTION 'WITNESS_LOCAL_HEAD_MUST_ADVANCE_ONCE';
  END IF;
  IF NEW.audit_hash = OLD.audit_hash THEN
    RAISE EXCEPTION 'WITNESS_LOCAL_AUDIT_HASH_MUST_ADVANCE';
  END IF;
  SELECT * INTO a FROM witness_local_signing_audit
    WHERE chain_id=NEW.chain_id AND validator_public_key=NEW.validator_public_key
      AND audit_sequence=NEW.audit_sequence;
  IF NOT FOUND OR a.previous_audit_hash IS DISTINCT FROM OLD.audit_hash OR
     a.audit_hash IS DISTINCT FROM NEW.audit_hash THEN
    RAISE EXCEPTION 'WITNESS_LOCAL_HEAD_AUDIT_HASH_MISMATCH';
  END IF;
  RETURN NEW;
END;
$;

-- Dedicated no-login role for the authority-local adapter. Deployment login
-- principals must be granted membership explicitly; this role is not a table
-- owner and cannot mutate identity, delete rows, truncate tables, or alter DDL.
DO $
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'witness_local_adapter_runtime') THEN
    CREATE ROLE witness_local_adapter_runtime NOLOGIN;
  END IF;
END;
$;

GRANT USAGE ON SCHEMA public TO witness_local_adapter_runtime;
GRANT SELECT ON witness_local_authority_identity, witness_local_journal_head,
  witness_local_signing_operations, witness_local_signing_audit
  TO witness_local_adapter_runtime;
GRANT INSERT (
  chain_id, validator_public_key, operation_id, signer_instance_id,
  operation_type, consensus_height, consensus_round, request_digest,
  message_digest, fence_epoch, phase
) ON witness_local_signing_operations TO witness_local_adapter_runtime;
GRANT UPDATE (
  phase, previous_generation, resulting_generation, previous_journal_digest,
  resulting_journal_digest, result_digest, intent_receipt_payload,
  result_receipt_payload, rejection_receipt_payload, rejection_code, completed_at
) ON witness_local_signing_operations TO witness_local_adapter_runtime;
GRANT INSERT (
  audit_sequence, chain_id, validator_public_key, operation_id, event_type,
  request_digest, fence_epoch, previous_generation, resulting_generation,
  previous_journal_digest, resulting_journal_digest, previous_audit_hash, audit_hash
) ON witness_local_signing_audit TO witness_local_adapter_runtime;
GRANT UPDATE (generation, journal_digest, audit_sequence, audit_hash)
  ON witness_local_journal_head TO witness_local_adapter_runtime;

COMMIT;
