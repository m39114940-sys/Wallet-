-- Per-consensus-signature Witness operation ledger.
-- Depends on migrations/postgresql/001_witness_operation_ledger.sql.
-- This is schema only: no adapter, HTTP route, signer guard, or production activation.
-- PostgreSQL 15+.

BEGIN;

CREATE TABLE witness_signing_operations (
  chain_id                  text        NOT NULL,
  validator_public_key      char(64)    NOT NULL,
  signer_instance_id        text        NOT NULL,
  operation_id              text        NOT NULL
    CHECK (operation_id ~ '^[0-9a-f]{64}$'),
  operation_type            text        NOT NULL
    CHECK (operation_type IN ('proposal', 'prevote', 'precommit')),
  consensus_height          bigint      NOT NULL CHECK (consensus_height >= 1),
  consensus_round           bigint      NOT NULL CHECK (consensus_round >= 0),
  request_digest            bytea       NOT NULL CHECK (octet_length(request_digest) = 32),
  message_digest            bytea       NOT NULL CHECK (octet_length(message_digest) = 32),
  phase                     text        NOT NULL
    CHECK (phase IN ('INTENT_PENDING', 'INTENT_COMMITTED', 'COMMITTED', 'REJECTED')),
  fence_epoch               bigint      NOT NULL CHECK (fence_epoch >= 1),
  intent_receipt            jsonb,
  signature                 bytea,
  result_receipt            jsonb,
  rejection_code            text,
  created_at                timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at                timestamptz NOT NULL DEFAULT clock_timestamp(),
  completed_at              timestamptz,

  PRIMARY KEY (chain_id, validator_public_key, operation_id),
  UNIQUE (chain_id, validator_public_key, consensus_height, consensus_round, operation_type),
  FOREIGN KEY (chain_id, validator_public_key)
    REFERENCES witness_validator_state (chain_id, validator_public_key),
  CHECK (chain_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CHECK (validator_public_key ~ '^[0-9a-f]{64}$'),
  CHECK (signer_instance_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CHECK (
    (phase = 'INTENT_PENDING' AND intent_receipt IS NULL AND signature IS NULL AND
      result_receipt IS NULL AND rejection_code IS NULL AND completed_at IS NULL)
    OR
    (phase = 'INTENT_COMMITTED' AND intent_receipt IS NOT NULL AND jsonb_typeof(intent_receipt) = 'object' AND signature IS NULL AND
      result_receipt IS NULL AND rejection_code IS NULL AND completed_at IS NULL)
    OR
    (phase = 'COMMITTED' AND intent_receipt IS NOT NULL AND
      signature IS NOT NULL AND octet_length(signature) = 64 AND result_receipt IS NOT NULL AND jsonb_typeof(result_receipt) = 'object' AND
      rejection_code IS NULL AND completed_at IS NOT NULL)
    OR
    (phase = 'REJECTED' AND intent_receipt IS NULL AND signature IS NULL AND
      result_receipt IS NULL AND rejection_code IS NOT NULL AND length(rejection_code) BETWEEN 1 AND 128 AND completed_at IS NOT NULL)
  )
);

-- A retry cannot change operation identity, digest, tuple, owner, or fence.
-- The consensus tuple uniqueness prevents equivocation through a fresh operation ID.
CREATE INDEX witness_signing_operation_status_lookup
  ON witness_signing_operations (chain_id, validator_public_key, operation_id, phase);

CREATE TABLE witness_signing_audit (
  audit_id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  chain_id                  text        NOT NULL,
  validator_public_key      char(64)    NOT NULL,
  operation_id              text        NOT NULL,
  event_type                text        NOT NULL
    CHECK (event_type IN ('RESERVED', 'INTENT_COMMITTED', 'RESULT_COMMITTED', 'REJECTED')),
  request_digest            bytea       NOT NULL CHECK (octet_length(request_digest) = 32),
  fence_epoch               bigint      NOT NULL CHECK (fence_epoch >= 1),
  recorded_at               timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (chain_id, validator_public_key, operation_id, event_type),
  FOREIGN KEY (chain_id, validator_public_key, operation_id)
    REFERENCES witness_signing_operations (chain_id, validator_public_key, operation_id)
    DEFERRABLE INITIALLY DEFERRED
);

CREATE FUNCTION witness_guard_signing_operation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  current_fence bigint;
  current_status text;
  current_instance text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT fence_epoch, enrollment_status, signer_instance_id
      INTO current_fence, current_status, current_instance
      FROM witness_validator_state
      WHERE chain_id = NEW.chain_id
        AND validator_public_key = NEW.validator_public_key
      FOR UPDATE;
    IF NOT FOUND OR current_status <> 'ENROLLED' OR current_fence <> NEW.fence_epoch OR
       current_instance <> NEW.signer_instance_id THEN
      RAISE EXCEPTION 'WITNESS_SIGNING_FENCE_OR_ENROLLMENT_INVALID';
    END IF;
    RETURN NEW;
  END IF;

  IF ROW(
    NEW.chain_id, NEW.validator_public_key, NEW.signer_instance_id,
    NEW.operation_id, NEW.operation_type, NEW.consensus_height,
    NEW.consensus_round, NEW.request_digest, NEW.message_digest,
    NEW.fence_epoch, NEW.created_at
  ) IS DISTINCT FROM ROW(
    OLD.chain_id, OLD.validator_public_key, OLD.signer_instance_id,
    OLD.operation_id, OLD.operation_type, OLD.consensus_height,
    OLD.consensus_round, OLD.request_digest, OLD.message_digest,
    OLD.fence_epoch, OLD.created_at
  ) THEN
    RAISE EXCEPTION 'WITNESS_SIGNING_OPERATION_IDENTITY_IMMUTABLE';
  END IF;

  -- UPDATE has already locked the operation row before this BEFORE trigger.
  -- Do not acquire the validator row lock here: doing so would invert the
  -- adapter's validator->operation lock order and can deadlock with revocation.
  -- The adapter MUST use SERIALIZABLE transactions and retry only the same ID.
  SELECT fence_epoch, enrollment_status, signer_instance_id
    INTO current_fence, current_status, current_instance
    FROM witness_validator_state
    WHERE chain_id = OLD.chain_id
      AND validator_public_key = OLD.validator_public_key;
  IF NOT FOUND OR current_status <> 'ENROLLED' OR current_fence <> OLD.fence_epoch OR
     current_instance <> OLD.signer_instance_id THEN
    RAISE EXCEPTION 'WITNESS_SIGNING_FENCE_OR_ENROLLMENT_INVALID';
  END IF;

  IF OLD.phase = 'INTENT_PENDING' AND NEW.phase = 'INTENT_COMMITTED' THEN
    IF NEW.intent_receipt IS NULL OR jsonb_typeof(NEW.intent_receipt) <> 'object' OR NEW.signature IS NOT NULL OR
       NEW.result_receipt IS NOT NULL OR NEW.rejection_code IS NOT NULL THEN
      RAISE EXCEPTION 'WITNESS_SIGNING_INTENT_RESULT_INVALID';
    END IF;
  ELSIF OLD.phase = 'INTENT_PENDING' AND NEW.phase = 'REJECTED' THEN
    IF NEW.intent_receipt IS NOT NULL OR NEW.signature IS NOT NULL OR
       NEW.result_receipt IS NOT NULL OR NEW.rejection_code IS NULL THEN
      RAISE EXCEPTION 'WITNESS_SIGNING_REJECTION_INVALID';
    END IF;
  ELSIF OLD.phase = 'INTENT_COMMITTED' AND NEW.phase = 'COMMITTED' THEN
    IF NEW.intent_receipt IS DISTINCT FROM OLD.intent_receipt OR
       NEW.signature IS NULL OR octet_length(NEW.signature) <> 64 OR NEW.result_receipt IS NULL OR
       jsonb_typeof(NEW.result_receipt) <> 'object' OR
       NEW.rejection_code IS NOT NULL OR NEW.completed_at IS NULL THEN
      RAISE EXCEPTION 'WITNESS_SIGNING_RESULT_INVALID';
    END IF;
  ELSE
    RAISE EXCEPTION 'WITNESS_SIGNING_PHASE_TRANSITION_INVALID';
  END IF;

  RETURN NEW;
END;
$$;

CREATE FUNCTION witness_check_signing_audit_complete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.phase = 'INTENT_PENDING' AND NOT EXISTS (
    SELECT 1 FROM witness_signing_audit
    WHERE chain_id = NEW.chain_id AND validator_public_key = NEW.validator_public_key
      AND operation_id = NEW.operation_id AND event_type = 'RESERVED'
      AND request_digest = NEW.request_digest AND fence_epoch = NEW.fence_epoch
  ) THEN
    RAISE EXCEPTION 'WITNESS_SIGNING_RESERVATION_AUDIT_MISSING';
  ELSIF NEW.phase = 'INTENT_COMMITTED' AND (
    NOT EXISTS (
      SELECT 1 FROM witness_signing_audit
      WHERE chain_id = NEW.chain_id AND validator_public_key = NEW.validator_public_key
        AND operation_id = NEW.operation_id AND event_type = 'RESERVED'
        AND request_digest = NEW.request_digest AND fence_epoch = NEW.fence_epoch
    ) OR NOT EXISTS (
      SELECT 1 FROM witness_signing_audit
      WHERE chain_id = NEW.chain_id AND validator_public_key = NEW.validator_public_key
        AND operation_id = NEW.operation_id AND event_type = 'INTENT_COMMITTED'
        AND request_digest = NEW.request_digest AND fence_epoch = NEW.fence_epoch
    )
  ) THEN
    RAISE EXCEPTION 'WITNESS_SIGNING_INTENT_AUDIT_MISSING';
  ELSIF NEW.phase = 'COMMITTED' AND (
    NOT EXISTS (
      SELECT 1 FROM witness_signing_audit
      WHERE chain_id = NEW.chain_id AND validator_public_key = NEW.validator_public_key
        AND operation_id = NEW.operation_id AND event_type = 'RESERVED'
        AND request_digest = NEW.request_digest AND fence_epoch = NEW.fence_epoch
    ) OR NOT EXISTS (
      SELECT 1 FROM witness_signing_audit
      WHERE chain_id = NEW.chain_id AND validator_public_key = NEW.validator_public_key
        AND operation_id = NEW.operation_id AND event_type = 'INTENT_COMMITTED'
        AND request_digest = NEW.request_digest AND fence_epoch = NEW.fence_epoch
    ) OR NOT EXISTS (
      SELECT 1 FROM witness_signing_audit
      WHERE chain_id = NEW.chain_id AND validator_public_key = NEW.validator_public_key
        AND operation_id = NEW.operation_id AND event_type = 'RESULT_COMMITTED'
        AND request_digest = NEW.request_digest AND fence_epoch = NEW.fence_epoch
    )
  ) THEN
    RAISE EXCEPTION 'WITNESS_SIGNING_RESULT_AUDIT_MISSING';
  ELSIF NEW.phase = 'REJECTED' AND (
    NOT EXISTS (
      SELECT 1 FROM witness_signing_audit
      WHERE chain_id = NEW.chain_id AND validator_public_key = NEW.validator_public_key
        AND operation_id = NEW.operation_id AND event_type = 'RESERVED'
        AND request_digest = NEW.request_digest AND fence_epoch = NEW.fence_epoch
    ) OR NOT EXISTS (
      SELECT 1 FROM witness_signing_audit
      WHERE chain_id = NEW.chain_id AND validator_public_key = NEW.validator_public_key
        AND operation_id = NEW.operation_id AND event_type = 'REJECTED'
        AND request_digest = NEW.request_digest AND fence_epoch = NEW.fence_epoch
    )
  ) THEN
    RAISE EXCEPTION 'WITNESS_SIGNING_REJECTION_AUDIT_MISSING';
  END IF;
  RETURN NULL;
END;
$$;

CREATE FUNCTION witness_guard_signing_audit_insert()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  op_phase text;
  op_digest bytea;
  op_fence bigint;
BEGIN
  SELECT phase, request_digest, fence_epoch
    INTO op_phase, op_digest, op_fence
    FROM witness_signing_operations
    WHERE chain_id = NEW.chain_id
      AND validator_public_key = NEW.validator_public_key
      AND operation_id = NEW.operation_id
    FOR UPDATE;
  IF NOT FOUND OR op_digest <> NEW.request_digest OR op_fence <> NEW.fence_epoch OR
     (NEW.event_type = 'RESERVED' AND op_phase <> 'INTENT_PENDING') OR
     (NEW.event_type = 'INTENT_COMMITTED' AND op_phase <> 'INTENT_COMMITTED') OR
     (NEW.event_type = 'RESULT_COMMITTED' AND op_phase <> 'COMMITTED') OR
     (NEW.event_type = 'REJECTED' AND op_phase <> 'REJECTED') THEN
    RAISE EXCEPTION 'WITNESS_SIGNING_AUDIT_EVENT_INVALID';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION witness_reject_signing_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'WITNESS_SIGNING_AUDIT_APPEND_ONLY';
END;
$$;

CREATE FUNCTION witness_reject_signing_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'WITNESS_SIGNING_TOMBSTONE_REQUIRED';
END;
$$;

CREATE TRIGGER witness_signing_operation_guard
  BEFORE INSERT OR UPDATE ON witness_signing_operations
  FOR EACH ROW EXECUTE FUNCTION witness_guard_signing_operation();

CREATE CONSTRAINT TRIGGER witness_signing_audit_complete
  AFTER INSERT OR UPDATE ON witness_signing_operations
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION witness_check_signing_audit_complete();

CREATE TRIGGER witness_signing_audit_insert_guard
  BEFORE INSERT ON witness_signing_audit
  FOR EACH ROW EXECUTE FUNCTION witness_guard_signing_audit_insert();

CREATE TRIGGER witness_signing_operation_no_delete
  BEFORE DELETE ON witness_signing_operations
  FOR EACH ROW EXECUTE FUNCTION witness_reject_signing_delete();

CREATE TRIGGER witness_signing_audit_no_mutation
  BEFORE UPDATE OR DELETE ON witness_signing_audit
  FOR EACH ROW EXECUTE FUNCTION witness_reject_signing_mutation();

COMMIT;

-- REQUIRED ADAPTER TRANSACTION ORDER (not implemented by this DDL):
-- A. Lock witness_validator_state first (the universal lock order), then
--    INSERT INTENT_PENDING and append a matching RESERVED audit event in the
--    same transaction using a caller-generated 256-bit operation ID.
-- B. In a serializable transaction, lock validator state before the operation row,
--    move to INTENT_COMMITTED and append its
--    audit event plus authority-signed intent receipt. Commit before key use.
-- C. Only after a verified 3-of-4 intent quorum may the signer call its key.
-- D. In one transaction, store the exact 64-byte signature, signed result
--    receipt, COMMITTED phase, and RESULT_COMMITTED audit event.
-- E. Return the signature only after D is durably acknowledged and the signer
--    verifies the matching result quorum. A lost response requires status lookup
--    by the SAME operation ID; never generate a replacement ID.
-- F. A row in INTENT_COMMITTED with unknown key outcome remains unresolved and
--    blocks signing. Never transition it to REJECTED or retry the key blindly.
-- G. The adapter must validate request/receipt binding, authority signatures,
--    3-of-4 distinct authorities, canonical payloads, and current authority set.
-- H. Use the writable linearizable consistency domain for status reads. Never
--    interpret a replica's NOT_FOUND as proof that an operation was not accepted.
-- I. Runtime DB roles must not own these tables or disable triggers. Superusers
--    remain outside this protection boundary; independent authority keys/quorum
--    and external checkpoints are still required.
