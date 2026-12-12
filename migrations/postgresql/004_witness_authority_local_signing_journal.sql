-- Authority-local signing journal for one independently operated Witness deployment.
-- Depends on migrations 001-003. Apply separately to EACH authority database.
-- This migration creates local durable state only; it does not activate signing.
-- PostgreSQL 15+.

BEGIN;

-- Exactly one authority identity is configured for this database. The runtime
-- role must not be allowed to change it or choose an authority ID per request.
CREATE TABLE witness_local_authority_identity (
  singleton_id smallint PRIMARY KEY DEFAULT 1 CHECK (singleton_id = 1),
  authority_id text NOT NULL UNIQUE
    CHECK (authority_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  authority_key_id text NOT NULL
    CHECK (authority_key_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  authority_set_version bigint NOT NULL CHECK (authority_set_version >= 1),
  configured_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE witness_local_journal_head (
  chain_id text NOT NULL,
  validator_public_key char(64) NOT NULL,
  signer_instance_id text NOT NULL,
  generation bigint NOT NULL CHECK (generation >= 0),
  journal_digest bytea NOT NULL CHECK (octet_length(journal_digest) = 32),
  fence_epoch bigint NOT NULL CHECK (fence_epoch >= 1),
  enrollment_status text NOT NULL CHECK (enrollment_status IN ('ENROLLED', 'REVOKED')),
  audit_sequence bigint NOT NULL DEFAULT 0 CHECK (audit_sequence >= 0),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (chain_id, validator_public_key),
  FOREIGN KEY (chain_id, validator_public_key)
    REFERENCES witness_validator_state(chain_id, validator_public_key),
  CHECK (chain_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CHECK (validator_public_key ~ '^[0-9a-f]{64}$'),
  CHECK (signer_instance_id ~ '^[A-Za-z0-9._:-]{1,128}$')
);

CREATE TABLE witness_local_signing_operations (
  chain_id text NOT NULL,
  validator_public_key char(64) NOT NULL,
  operation_id text NOT NULL CHECK (operation_id ~ '^[0-9a-f]{64}$'),
  signer_instance_id text NOT NULL,
  operation_type text NOT NULL CHECK (operation_type IN ('proposal', 'prevote', 'precommit')),
  consensus_height bigint NOT NULL CHECK (consensus_height >= 1),
  consensus_round bigint NOT NULL CHECK (consensus_round >= 0),
  request_digest bytea NOT NULL CHECK (octet_length(request_digest) = 32),
  message_digest bytea NOT NULL CHECK (octet_length(message_digest) = 32),
  fence_epoch bigint NOT NULL CHECK (fence_epoch >= 1),
  phase text NOT NULL CHECK (phase IN ('RESERVED', 'INTENT_COMMITTED', 'RESULT_COMMITTED', 'REJECTED')),
  previous_generation bigint,
  resulting_generation bigint,
  previous_journal_digest bytea CHECK (previous_journal_digest IS NULL OR octet_length(previous_journal_digest) = 32),
  resulting_journal_digest bytea CHECK (resulting_journal_digest IS NULL OR octet_length(resulting_journal_digest) = 32),
  result_digest bytea CHECK (result_digest IS NULL OR octet_length(result_digest) = 32),
  receipt_payload jsonb,
  rejection_code text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  completed_at timestamptz,
  PRIMARY KEY (chain_id, validator_public_key, operation_id),
  UNIQUE (chain_id, validator_public_key, consensus_height, consensus_round, operation_type),
  FOREIGN KEY (chain_id, validator_public_key)
    REFERENCES witness_local_journal_head(chain_id, validator_public_key),
  CHECK (signer_instance_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CHECK (
    (phase = 'RESERVED' AND previous_generation IS NULL AND resulting_generation IS NULL
      AND previous_journal_digest IS NULL AND resulting_journal_digest IS NULL
      AND result_digest IS NULL AND receipt_payload IS NULL
      AND rejection_code IS NULL AND completed_at IS NULL)
    OR
    (phase = 'INTENT_COMMITTED' AND previous_generation IS NOT NULL
      AND resulting_generation = previous_generation + 1
      AND previous_journal_digest IS NOT NULL AND resulting_journal_digest IS NOT NULL
      AND result_digest IS NULL AND receipt_payload IS NOT NULL
      AND jsonb_typeof(receipt_payload) = 'object'
      AND rejection_code IS NULL AND completed_at IS NULL)
    OR
    (phase = 'RESULT_COMMITTED' AND previous_generation IS NOT NULL
      AND resulting_generation = previous_generation + 1
      AND previous_journal_digest IS NOT NULL AND resulting_journal_digest IS NOT NULL
      AND result_digest IS NOT NULL AND receipt_payload IS NOT NULL
      AND jsonb_typeof(receipt_payload) = 'object'
      AND rejection_code IS NULL AND completed_at IS NOT NULL)
    OR
    (phase = 'REJECTED' AND previous_generation IS NULL AND resulting_generation IS NULL
      AND previous_journal_digest IS NULL AND resulting_journal_digest IS NULL
      AND result_digest IS NULL AND receipt_payload IS NOT NULL
      AND jsonb_typeof(receipt_payload) = 'object'
      AND rejection_code IS NOT NULL AND completed_at IS NOT NULL)
  )
);

CREATE TABLE witness_local_signing_audit (
  audit_sequence bigint NOT NULL CHECK (audit_sequence >= 1),
  chain_id text NOT NULL,
  validator_public_key char(64) NOT NULL,
  operation_id text NOT NULL,
  event_type text NOT NULL CHECK (event_type IN ('RESERVED', 'INTENT_COMMITTED', 'RESULT_COMMITTED', 'REJECTED')),
  request_digest bytea NOT NULL CHECK (octet_length(request_digest) = 32),
  fence_epoch bigint NOT NULL CHECK (fence_epoch >= 1),
  previous_generation bigint,
  resulting_generation bigint,
  previous_journal_digest bytea CHECK (previous_journal_digest IS NULL OR octet_length(previous_journal_digest) = 32),
  resulting_journal_digest bytea CHECK (resulting_journal_digest IS NULL OR octet_length(resulting_journal_digest) = 32),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (chain_id, validator_public_key, audit_sequence),
  UNIQUE (chain_id, validator_public_key, operation_id, event_type),
  FOREIGN KEY (chain_id, validator_public_key, operation_id)
    REFERENCES witness_local_signing_operations(chain_id, validator_public_key, operation_id)
    DEFERRABLE INITIALLY DEFERRED
);

CREATE FUNCTION witness_local_guard_journal_head()
RETURNS trigger LANGUAGE plpgsql AS $$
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
  IF NEW.generation = OLD.generation THEN
    IF NEW.journal_digest IS DISTINCT FROM OLD.journal_digest OR
       NEW.audit_sequence <> OLD.audit_sequence THEN
      RAISE EXCEPTION 'WITNESS_LOCAL_DIGEST_WITHOUT_GENERATION';
    END IF;
  ELSIF NEW.generation <> OLD.generation + 1 OR
        NEW.audit_sequence <> OLD.audit_sequence + 1 THEN
    RAISE EXCEPTION 'WITNESS_LOCAL_HEAD_MUST_ADVANCE_ONCE';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION witness_local_guard_operation()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  h witness_local_journal_head%ROWTYPE;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT * INTO h FROM witness_local_journal_head
      WHERE chain_id = NEW.chain_id AND validator_public_key = NEW.validator_public_key
      FOR UPDATE;
    IF NOT FOUND OR h.enrollment_status <> 'ENROLLED' OR
       h.signer_instance_id <> NEW.signer_instance_id OR h.fence_epoch <> NEW.fence_epoch THEN
      RAISE EXCEPTION 'WITNESS_LOCAL_RESERVATION_FENCE_INVALID';
    END IF;
    IF NEW.phase <> 'RESERVED' THEN
      RAISE EXCEPTION 'WITNESS_LOCAL_OPERATION_MUST_START_RESERVED';
    END IF;
    RETURN NEW;
  END IF;

  IF ROW(NEW.chain_id, NEW.validator_public_key, NEW.operation_id,
         NEW.signer_instance_id, NEW.operation_type, NEW.consensus_height,
         NEW.consensus_round, NEW.request_digest, NEW.message_digest,
         NEW.fence_epoch, NEW.created_at)
     IS DISTINCT FROM
     ROW(OLD.chain_id, OLD.validator_public_key, OLD.operation_id,
         OLD.signer_instance_id, OLD.operation_type, OLD.consensus_height,
         OLD.consensus_round, OLD.request_digest, OLD.message_digest,
         OLD.fence_epoch, OLD.created_at) THEN
    RAISE EXCEPTION 'WITNESS_LOCAL_OPERATION_IDENTITY_IMMUTABLE';
  END IF;

  SELECT * INTO h FROM witness_local_journal_head
    WHERE chain_id = OLD.chain_id AND validator_public_key = OLD.validator_public_key
    FOR UPDATE;
  IF NOT FOUND OR h.enrollment_status <> 'ENROLLED' OR
     h.signer_instance_id <> OLD.signer_instance_id OR h.fence_epoch <> OLD.fence_epoch THEN
    RAISE EXCEPTION 'WITNESS_LOCAL_OPERATION_FENCE_INVALID';
  END IF;

  IF OLD.phase = 'RESERVED' AND NEW.phase = 'INTENT_COMMITTED' THEN
    IF NEW.result_digest IS NOT NULL OR NEW.receipt_payload IS NULL OR
       NEW.resulting_generation <> h.generation + 1 OR
       NEW.previous_generation <> h.generation OR
       NEW.previous_journal_digest IS DISTINCT FROM encode(h.journal_digest, 'hex')::text::bytea THEN
      -- Digest fields are bytea; compare below using exact bytea conversion.
      RAISE EXCEPTION 'WITNESS_LOCAL_INTENT_TRANSITION_INVALID';
    END IF;
  ELSIF OLD.phase = 'RESERVED' AND NEW.phase = 'REJECTED' THEN
    IF NEW.receipt_payload IS NULL OR NEW.rejection_code IS NULL THEN
      RAISE EXCEPTION 'WITNESS_LOCAL_REJECTION_INVALID';
    END IF;
  ELSIF OLD.phase = 'INTENT_COMMITTED' AND NEW.phase = 'RESULT_COMMITTED' THEN
    IF NEW.result_digest IS NULL OR NEW.receipt_payload IS NULL OR
       NEW.previous_generation <> OLD.resulting_generation OR
       NEW.previous_journal_digest IS DISTINCT FROM OLD.resulting_journal_digest OR
       NEW.resulting_generation <> NEW.previous_generation + 1 THEN
      RAISE EXCEPTION 'WITNESS_LOCAL_RESULT_TRANSITION_INVALID';
    END IF;
  ELSE
    RAISE EXCEPTION 'WITNESS_LOCAL_PHASE_TRANSITION_INVALID';
  END IF;
  RETURN NEW;
END;
$$;

-- The digest columns are bytea. This separate trigger function avoids implicit
-- text/bytea casts and binds the operation transition to the locked journal head.
CREATE OR REPLACE FUNCTION witness_local_guard_operation()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  h witness_local_journal_head%ROWTYPE;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT * INTO h FROM witness_local_journal_head
      WHERE chain_id = NEW.chain_id AND validator_public_key = NEW.validator_public_key
      FOR UPDATE;
    IF NOT FOUND OR h.enrollment_status <> 'ENROLLED' OR
       h.signer_instance_id <> NEW.signer_instance_id OR h.fence_epoch <> NEW.fence_epoch OR
       NEW.phase <> 'RESERVED' THEN
      RAISE EXCEPTION 'WITNESS_LOCAL_RESERVATION_FENCE_INVALID';
    END IF;
    RETURN NEW;
  END IF;

  IF ROW(NEW.chain_id, NEW.validator_public_key, NEW.operation_id,
         NEW.signer_instance_id, NEW.operation_type, NEW.consensus_height,
         NEW.consensus_round, NEW.request_digest, NEW.message_digest,
         NEW.fence_epoch, NEW.created_at)
     IS DISTINCT FROM
     ROW(OLD.chain_id, OLD.validator_public_key, OLD.operation_id,
         OLD.signer_instance_id, OLD.operation_type, OLD.consensus_height,
         OLD.consensus_round, OLD.request_digest, OLD.message_digest,
         OLD.fence_epoch, OLD.created_at) THEN
    RAISE EXCEPTION 'WITNESS_LOCAL_OPERATION_IDENTITY_IMMUTABLE';
  END IF;

  SELECT * INTO h FROM witness_local_journal_head
    WHERE chain_id = OLD.chain_id AND validator_public_key = OLD.validator_public_key
    FOR UPDATE;
  IF NOT FOUND OR h.enrollment_status <> 'ENROLLED' OR
     h.signer_instance_id <> OLD.signer_instance_id OR h.fence_epoch <> OLD.fence_epoch THEN
    RAISE EXCEPTION 'WITNESS_LOCAL_OPERATION_FENCE_INVALID';
  END IF;

  IF OLD.phase = 'RESERVED' AND NEW.phase = 'INTENT_COMMITTED' THEN
    IF NEW.result_digest IS NOT NULL OR NEW.receipt_payload IS NULL OR
       NEW.previous_generation <> h.generation OR
       NEW.resulting_generation <> h.generation + 1 OR
       NEW.previous_journal_digest IS DISTINCT FROM h.journal_digest THEN
      RAISE EXCEPTION 'WITNESS_LOCAL_INTENT_TRANSITION_INVALID';
    END IF;
  ELSIF OLD.phase = 'RESERVED' AND NEW.phase = 'REJECTED' THEN
    IF NEW.receipt_payload IS NULL OR NEW.rejection_code IS NULL OR NEW.completed_at IS NULL THEN
      RAISE EXCEPTION 'WITNESS_LOCAL_REJECTION_INVALID';
    END IF;
  ELSIF OLD.phase = 'INTENT_COMMITTED' AND NEW.phase = 'RESULT_COMMITTED' THEN
    IF NEW.result_digest IS NULL OR NEW.receipt_payload IS NULL OR
       NEW.previous_generation <> OLD.resulting_generation OR
       NEW.previous_journal_digest IS DISTINCT FROM OLD.resulting_journal_digest OR
       NEW.resulting_generation <> NEW.previous_generation + 1 OR
       NEW.completed_at IS NULL THEN
      RAISE EXCEPTION 'WITNESS_LOCAL_RESULT_TRANSITION_INVALID';
    END IF;
  ELSE
    RAISE EXCEPTION 'WITNESS_LOCAL_PHASE_TRANSITION_INVALID';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION witness_local_guard_audit_insert()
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
    WHERE chain_id = NEW.chain_id AND validator_public_key = NEW.validator_public_key
    FOR UPDATE;
  IF NOT FOUND OR NEW.audit_sequence <> h.audit_sequence + 1 THEN
    RAISE EXCEPTION 'WITNESS_LOCAL_AUDIT_SEQUENCE_INVALID';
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

CREATE FUNCTION witness_local_check_audit_complete()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.phase = 'RESERVED' AND NOT EXISTS (
    SELECT 1 FROM witness_local_signing_audit WHERE chain_id=NEW.chain_id
      AND validator_public_key=NEW.validator_public_key AND operation_id=NEW.operation_id
      AND event_type='RESERVED' AND request_digest=NEW.request_digest AND fence_epoch=NEW.fence_epoch
  ) THEN RAISE EXCEPTION 'WITNESS_LOCAL_RESERVED_AUDIT_MISSING';
  ELSIF NEW.phase = 'INTENT_COMMITTED' AND NOT EXISTS (
    SELECT 1 FROM witness_local_signing_audit WHERE chain_id=NEW.chain_id
      AND validator_public_key=NEW.validator_public_key AND operation_id=NEW.operation_id
      AND event_type='INTENT_COMMITTED' AND request_digest=NEW.request_digest AND fence_epoch=NEW.fence_epoch
      AND resulting_generation=NEW.resulting_generation
      AND resulting_journal_digest=NEW.resulting_journal_digest
  ) THEN RAISE EXCEPTION 'WITNESS_LOCAL_INTENT_AUDIT_MISSING';
  ELSIF NEW.phase = 'RESULT_COMMITTED' AND NOT EXISTS (
    SELECT 1 FROM witness_local_signing_audit WHERE chain_id=NEW.chain_id
      AND validator_public_key=NEW.validator_public_key AND operation_id=NEW.operation_id
      AND event_type='RESULT_COMMITTED' AND request_digest=NEW.request_digest AND fence_epoch=NEW.fence_epoch
      AND resulting_generation=NEW.resulting_generation
      AND resulting_journal_digest=NEW.resulting_journal_digest
  ) THEN RAISE EXCEPTION 'WITNESS_LOCAL_RESULT_AUDIT_MISSING';
  ELSIF NEW.phase = 'REJECTED' AND NOT EXISTS (
    SELECT 1 FROM witness_local_signing_audit WHERE chain_id=NEW.chain_id
      AND validator_public_key=NEW.validator_public_key AND operation_id=NEW.operation_id
      AND event_type='REJECTED' AND request_digest=NEW.request_digest AND fence_epoch=NEW.fence_epoch
  ) THEN RAISE EXCEPTION 'WITNESS_LOCAL_REJECTION_AUDIT_MISSING';
  END IF;
  RETURN NULL;
END;
$$;

CREATE FUNCTION witness_local_reject_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'WITNESS_LOCAL_AUDIT_APPEND_ONLY';
END;
$$;

CREATE TRIGGER witness_local_head_guard BEFORE UPDATE ON witness_local_journal_head
  FOR EACH ROW EXECUTE FUNCTION witness_local_guard_journal_head();
CREATE TRIGGER witness_local_operation_guard BEFORE INSERT OR UPDATE ON witness_local_signing_operations
  FOR EACH ROW EXECUTE FUNCTION witness_local_guard_operation();
CREATE CONSTRAINT TRIGGER witness_local_operation_audit_complete
  AFTER INSERT OR UPDATE ON witness_local_signing_operations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION witness_local_check_audit_complete();
CREATE TRIGGER witness_local_audit_insert_guard BEFORE INSERT ON witness_local_signing_audit
  FOR EACH ROW EXECUTE FUNCTION witness_local_guard_audit_insert();
CREATE TRIGGER witness_local_audit_no_mutation BEFORE UPDATE OR DELETE ON witness_local_signing_audit
  FOR EACH ROW EXECUTE FUNCTION witness_local_reject_mutation();

CREATE FUNCTION witness_local_reject_delete()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'WITNESS_LOCAL_TOMBSTONE_REQUIRED';
END;
$$;
CREATE TRIGGER witness_local_operation_no_delete BEFORE DELETE ON witness_local_signing_operations
  FOR EACH ROW EXECUTE FUNCTION witness_local_reject_delete();
CREATE TRIGGER witness_local_head_no_delete BEFORE DELETE ON witness_local_journal_head
  FOR EACH ROW EXECUTE FUNCTION witness_local_reject_delete();

CREATE FUNCTION witness_local_reject_truncate()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'WITNESS_LOCAL_TRUNCATE_FORBIDDEN';
END;
$$;
CREATE TRIGGER witness_local_operation_no_truncate BEFORE TRUNCATE ON witness_local_signing_operations
  FOR EACH STATEMENT EXECUTE FUNCTION witness_local_reject_truncate();
CREATE TRIGGER witness_local_audit_no_truncate BEFORE TRUNCATE ON witness_local_signing_audit
  FOR EACH STATEMENT EXECUTE FUNCTION witness_local_reject_truncate();
CREATE TRIGGER witness_local_head_no_truncate BEFORE TRUNCATE ON witness_local_journal_head
  FOR EACH STATEMENT EXECUTE FUNCTION witness_local_reject_truncate();

REVOKE ALL ON witness_local_authority_identity, witness_local_journal_head,
  witness_local_signing_operations, witness_local_signing_audit FROM PUBLIC;
REVOKE ALL ON FUNCTION witness_local_guard_journal_head() FROM PUBLIC;
REVOKE ALL ON FUNCTION witness_local_guard_operation() FROM PUBLIC;
REVOKE ALL ON FUNCTION witness_local_guard_audit_insert() FROM PUBLIC;
REVOKE ALL ON FUNCTION witness_local_check_audit_complete() FROM PUBLIC;
REVOKE ALL ON FUNCTION witness_local_reject_mutation() FROM PUBLIC;
REVOKE ALL ON FUNCTION witness_local_reject_delete() FROM PUBLIC;
REVOKE ALL ON FUNCTION witness_local_reject_truncate() FROM PUBLIC;

COMMIT;

-- IMPORTANT:
-- * This schema is authority-local. Deploy it independently to each of four
--   separately administered databases; do not place four authority IDs in one DB.
-- * Backfill witness_local_journal_head from witness_validator_state only after
--   an operator-reviewed consistency check. Do not silently infer or reset heads.
-- * Adapter transaction order: lock local head; insert/read operation; update
--   operation; append matching audit; update head; commit. The head generation,
--   digest and audit_sequence must move exactly once per INTENT/RESULT transition.
-- * The operation's receipt_payload is persisted in the same transaction as
--   the local state transition. Sign that exact payload only AFTER commit.
--   Ed25519 allows deterministic re-signing of the persisted payload after a
--   crash; do not create a second transition or allocate a new operation ID.
-- * For RESERVED and REJECTED audit rows, resulting generation/digest remain
--   NULL. For INTENT/RESULT rows they must match the operation transition.
-- * This migration is schema groundwork, not a complete adapter or signer gate.
--   A concrete adapter, migration tests, independent four-database integration,
--   role/privilege tests, rollback/failover tests and security review are still
--   mandatory before any authority or production signing is enabled.
