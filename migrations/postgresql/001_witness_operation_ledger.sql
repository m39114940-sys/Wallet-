-- Witness PostgreSQL schema foundation.
-- Storage constraints only: no transaction adapter, HTTP operation API, or signer guard.
-- Apply once via a reviewed migration runner to a dedicated Witness database.
-- PostgreSQL 15+; no extensions required.

BEGIN;

CREATE TABLE witness_validator_state (
  chain_id                  text        NOT NULL,
  validator_public_key      char(64)    NOT NULL,
  signer_instance_id        text        NOT NULL,
  enrollment_status         text        NOT NULL
    CHECK (enrollment_status IN ('ENROLLED', 'REVOKED')),
  generation                bigint      NOT NULL CHECK (generation >= 0),
  journal_digest            bytea       NOT NULL CHECK (octet_length(journal_digest) = 32),
  last_committed_sequence   bigint      NOT NULL CHECK (last_committed_sequence >= 1),
  fence_epoch               bigint      NOT NULL CHECK (fence_epoch >= 1),
  updated_at                timestamptz NOT NULL DEFAULT clock_timestamp(),

  PRIMARY KEY (chain_id, validator_public_key),
  CHECK (chain_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CHECK (validator_public_key ~ '^[0-9a-f]{64}$'),
  CHECK (signer_instance_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CHECK (last_committed_sequence = generation + 1)
);

CREATE TABLE witness_operations (
  chain_id                  text        NOT NULL,
  validator_public_key      char(64)    NOT NULL,
  operation_type            text        NOT NULL
    CHECK (operation_type IN ('ENROLL', 'ADVANCE')),
  operation_id              char(64)    NOT NULL CHECK (operation_id ~ '^[0-9a-f]{64}
  signer_instance_id        text        NOT NULL,
  request_digest            bytea       NOT NULL CHECK (octet_length(request_digest) = 32),
  status                    text        NOT NULL
    CHECK (status IN ('PENDING', 'COMMITTED', 'REJECTED')),
  expected_generation       bigint      CHECK (expected_generation IS NULL OR expected_generation >= 0),
  result_generation         bigint      CHECK (result_generation IS NULL OR result_generation >= 0),
  fence_epoch               bigint      NOT NULL CHECK (fence_epoch >= 1),
  receipt                   jsonb,
  rejection_code            text,
  created_at                timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at                timestamptz NOT NULL DEFAULT clock_timestamp(),
  completed_at              timestamptz,

  PRIMARY KEY (chain_id, validator_public_key, operation_type, operation_id),
  CHECK (chain_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CHECK (validator_public_key ~ '^[0-9a-f]{64}$'),
  CHECK (signer_instance_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CHECK (
    (operation_type = 'ENROLL' AND expected_generation IS NULL)
    OR
    (operation_type = 'ADVANCE' AND expected_generation IS NOT NULL)
  ),
  CHECK (
    (status = 'PENDING' AND receipt IS NULL AND rejection_code IS NULL AND
      result_generation IS NULL AND completed_at IS NULL)
    OR
    (status = 'COMMITTED' AND receipt IS NOT NULL AND rejection_code IS NULL AND
      result_generation IS NOT NULL AND completed_at IS NOT NULL)
    OR
    (status = 'REJECTED' AND receipt IS NULL AND rejection_code IS NOT NULL AND
      completed_at IS NOT NULL)
  )
);

-- A pending enrollment can exist before the validator state row exists.
-- The adapter must create the state row only in the atomic COMMIT transaction.
-- One accepted mutation at a time per validator; also lock the state row and
-- compare the stored fencing epoch in every transition.
CREATE UNIQUE INDEX witness_one_pending_operation_per_validator
  ON witness_operations (chain_id, validator_public_key)
  WHERE status = 'PENDING';

-- An operation ID is globally unique per validator across operation types.
-- 64 lowercase hex characters provide 256 random bits; UUIDv4 has only 122 random bits.
CREATE UNIQUE INDEX witness_operation_id_unique_per_validator
  ON witness_operations (chain_id, validator_public_key, operation_id);

CREATE INDEX witness_operations_status_lookup
  ON witness_operations (
    chain_id, validator_public_key, operation_type, operation_id
  );

CREATE TABLE witness_audit (
  audit_id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  validator_sequence        bigint      NOT NULL CHECK (validator_sequence >= 1),
  chain_id                  text        NOT NULL,
  validator_public_key      char(64)    NOT NULL,
  operation_type            text        NOT NULL
    CHECK (operation_type IN ('ENROLL', 'ADVANCE')),
  operation_id              uuid        NOT NULL,
  signer_instance_id        text        NOT NULL,
  request_digest            bytea       NOT NULL CHECK (octet_length(request_digest) = 32),
  previous_generation       bigint,
  resulting_generation      bigint      NOT NULL CHECK (resulting_generation >= 0),
  previous_journal_digest   bytea CHECK (
    previous_journal_digest IS NULL OR octet_length(previous_journal_digest) = 32
  ),
  resulting_journal_digest  bytea       NOT NULL CHECK (octet_length(resulting_journal_digest) = 32),
  fence_epoch               bigint      NOT NULL CHECK (fence_epoch >= 1),
  recorded_at               timestamptz NOT NULL DEFAULT clock_timestamp(),

  UNIQUE (chain_id, validator_public_key, validator_sequence),
  UNIQUE (chain_id, validator_public_key, operation_type, operation_id),
  FOREIGN KEY (chain_id, validator_public_key, operation_type, operation_id)
    REFERENCES witness_operations (
      chain_id, validator_public_key, operation_type, operation_id
    )
    DEFERRABLE INITIALLY DEFERRED,
  CHECK (chain_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CHECK (validator_public_key ~ '^[0-9a-f]{64}$'),
  CHECK (signer_instance_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CHECK (
    (operation_type = 'ENROLL' AND previous_generation IS NULL AND
      previous_journal_digest IS NULL AND resulting_generation = 0 AND validator_sequence = 1)
    OR
    (operation_type = 'ADVANCE' AND previous_generation IS NOT NULL AND
      previous_generation >= 0 AND resulting_generation = previous_generation + 1 AND
      validator_sequence = resulting_generation + 1 AND previous_journal_digest IS NOT NULL)
  )
);

CREATE FUNCTION witness_guard_validator_state()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF ROW(NEW.chain_id, NEW.validator_public_key, NEW.signer_instance_id)
     IS DISTINCT FROM
     ROW(OLD.chain_id, OLD.validator_public_key, OLD.signer_instance_id) THEN
    RAISE EXCEPTION 'WITNESS_VALIDATOR_IDENTITY_IMMUTABLE';
  END IF;

  IF OLD.enrollment_status = 'REVOKED' AND NEW.enrollment_status <> 'REVOKED' THEN
    RAISE EXCEPTION 'WITNESS_VALIDATOR_REVOCATION_ROLLBACK';
  END IF;

  IF NEW.generation < OLD.generation OR
     NEW.last_committed_sequence < OLD.last_committed_sequence OR
     NEW.fence_epoch < OLD.fence_epoch THEN
    RAISE EXCEPTION 'WITNESS_VALIDATOR_STATE_ROLLBACK';
  END IF;

  IF NEW.generation = OLD.generation AND
     (NEW.journal_digest IS DISTINCT FROM OLD.journal_digest OR
      NEW.last_committed_sequence <> OLD.last_committed_sequence) THEN
    RAISE EXCEPTION 'WITNESS_VALIDATOR_DIGEST_WITHOUT_ADVANCE';
  END IF;

  IF NEW.generation > OLD.generation + 1 OR
     (NEW.generation = OLD.generation + 1 AND
      NEW.last_committed_sequence <> OLD.last_committed_sequence + 1) THEN
    RAISE EXCEPTION 'WITNESS_VALIDATOR_SEQUENCE_INVALID';
  END IF;

  RETURN NEW;
END;
$$;

CREATE FUNCTION witness_reject_validator_state_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'WITNESS_VALIDATOR_STATE_TOMBSTONE_REQUIRED';
END;
$$;

DROP TRIGGER IF EXISTS witness_validator_state_guard ON witness_validator_state;
CREATE TRIGGER witness_validator_state_guard
  BEFORE UPDATE ON witness_validator_state
  FOR EACH ROW EXECUTE FUNCTION witness_guard_validator_state();

DROP TRIGGER IF EXISTS witness_validator_state_no_delete ON witness_validator_state;
CREATE TRIGGER witness_validator_state_no_delete
  BEFORE DELETE ON witness_validator_state
  FOR EACH ROW EXECUTE FUNCTION witness_reject_validator_state_delete();

CREATE FUNCTION witness_reject_audit_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'WITNESS_AUDIT_APPEND_ONLY';
END;
$$;

DROP TRIGGER IF EXISTS witness_audit_no_update ON witness_audit;
CREATE TRIGGER witness_audit_no_update
  BEFORE UPDATE OR DELETE ON witness_audit
  FOR EACH ROW EXECUTE FUNCTION witness_reject_audit_mutation();

CREATE FUNCTION witness_guard_operation_transition()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF ROW(
    NEW.chain_id, NEW.validator_public_key, NEW.operation_type, NEW.operation_id,
    NEW.signer_instance_id, NEW.request_digest, NEW.expected_generation,
    NEW.fence_epoch, NEW.created_at
  ) IS DISTINCT FROM ROW(
    OLD.chain_id, OLD.validator_public_key, OLD.operation_type, OLD.operation_id,
    OLD.signer_instance_id, OLD.request_digest, OLD.expected_generation,
    OLD.fence_epoch, OLD.created_at
  ) THEN
    RAISE EXCEPTION 'WITNESS_OPERATION_IDENTITY_IMMUTABLE';
  END IF;

  IF OLD.status <> 'PENDING' OR NEW.status NOT IN ('COMMITTED', 'REJECTED') THEN
    RAISE EXCEPTION 'WITNESS_OPERATION_TERMINAL_IMMUTABLE';
  END IF;

  RETURN NEW;
END;
$$;

CREATE FUNCTION witness_reject_operation_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'WITNESS_OPERATION_TOMBSTONE_REQUIRED';
END;
$$;

DROP TRIGGER IF EXISTS witness_operation_transition_guard ON witness_operations;
CREATE TRIGGER witness_operation_transition_guard
  BEFORE UPDATE ON witness_operations
  FOR EACH ROW EXECUTE FUNCTION witness_guard_operation_transition();

DROP TRIGGER IF EXISTS witness_operation_no_delete ON witness_operations;
CREATE TRIGGER witness_operation_no_delete
  BEFORE DELETE ON witness_operations
  FOR EACH ROW EXECUTE FUNCTION witness_reject_operation_delete();

COMMIT;

-- DEPLOYMENT AND ADAPTER REQUIREMENTS:
-- 1. Reserve and Apply/Reject must use explicit transactions, row locks, and
--    fence_epoch predicates. Never trust a caller-supplied fence value alone.
-- 2. The validator state, audit row, operation terminal result, and exact
--    receipt must commit atomically. This DDL does not prove that invariant.
-- 3. For ENROLL, reserve PENDING without a state row; create the state row,
--    audit row, and COMMITTED operation in one transaction. Reads must not
--    expose enrollment before that transaction commits.
-- 4. ADVANCE must lock the state row, verify owner/generation/digest/fence,
--    then atomically append audit, update state and commit the operation.
-- 5. validator_sequence is per-validator and maps to last_committed_sequence;
--    audit_id is only a global storage identifier and must not enter receipts.
-- 6. Resolve status only from the authoritative writable consistency domain,
--    never an asynchronously replicated read replica.
-- 7. Runtime roles must not own tables, disable triggers, alter schema, or
--    delete operation/audit rows. Use separate migration and runtime roles.
-- 8. Synchronous durability/failover must preserve every acknowledged commit.
--    Never promote a stale replica that can lose acknowledged data.
-- 9. Keep terminal operations as non-reusable tombstones. No cleanup job is
--    authorized by this migration.
-- 10. This schema is a review candidate. Require SQL linting, migration and
--     constraint tests, crash/failover tests, and independent database review.
),
  signer_instance_id        text        NOT NULL,
  request_digest            bytea       NOT NULL CHECK (octet_length(request_digest) = 32),
  status                    text        NOT NULL
    CHECK (status IN ('PENDING', 'COMMITTED', 'REJECTED')),
  expected_generation       bigint      CHECK (expected_generation IS NULL OR expected_generation >= 0),
  result_generation         bigint      CHECK (result_generation IS NULL OR result_generation >= 0),
  fence_epoch               bigint      NOT NULL CHECK (fence_epoch >= 1),
  receipt                   jsonb,
  rejection_code            text,
  created_at                timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at                timestamptz NOT NULL DEFAULT clock_timestamp(),
  completed_at              timestamptz,

  PRIMARY KEY (chain_id, validator_public_key, operation_type, operation_id),
  CHECK (chain_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CHECK (validator_public_key ~ '^[0-9a-f]{64}$'),
  CHECK (signer_instance_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CHECK (
    (operation_type = 'ENROLL' AND expected_generation IS NULL)
    OR
    (operation_type = 'ADVANCE' AND expected_generation IS NOT NULL)
  ),
  CHECK (
    (status = 'PENDING' AND receipt IS NULL AND rejection_code IS NULL AND
      result_generation IS NULL AND completed_at IS NULL)
    OR
    (status = 'COMMITTED' AND receipt IS NOT NULL AND rejection_code IS NULL AND
      result_generation IS NOT NULL AND completed_at IS NOT NULL)
    OR
    (status = 'REJECTED' AND receipt IS NULL AND rejection_code IS NOT NULL AND
      completed_at IS NOT NULL)
  )
);

-- A pending enrollment can exist before the validator state row exists.
-- The adapter must create the state row only in the atomic COMMIT transaction.
-- One accepted mutation at a time per validator; also lock the state row and
-- compare the stored fencing epoch in every transition.
CREATE UNIQUE INDEX witness_one_pending_operation_per_validator
  ON witness_operations (chain_id, validator_public_key)
  WHERE status = 'PENDING';

CREATE INDEX witness_operations_status_lookup
  ON witness_operations (
    chain_id, validator_public_key, operation_type, operation_id
  );

CREATE TABLE witness_audit (
  audit_id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  validator_sequence        bigint      NOT NULL CHECK (validator_sequence >= 1),
  chain_id                  text        NOT NULL,
  validator_public_key      char(64)    NOT NULL,
  operation_type            text        NOT NULL
    CHECK (operation_type IN ('ENROLL', 'ADVANCE')),
  operation_id              char(64)    NOT NULL CHECK (operation_id ~ '^[0-9a-f]{64}
  signer_instance_id        text        NOT NULL,
  request_digest            bytea       NOT NULL CHECK (octet_length(request_digest) = 32),
  previous_generation       bigint,
  resulting_generation      bigint      NOT NULL CHECK (resulting_generation >= 0),
  previous_journal_digest   bytea CHECK (
    previous_journal_digest IS NULL OR octet_length(previous_journal_digest) = 32
  ),
  resulting_journal_digest  bytea       NOT NULL CHECK (octet_length(resulting_journal_digest) = 32),
  fence_epoch               bigint      NOT NULL CHECK (fence_epoch >= 1),
  recorded_at               timestamptz NOT NULL DEFAULT clock_timestamp(),

  UNIQUE (chain_id, validator_public_key, validator_sequence),
  UNIQUE (chain_id, validator_public_key, operation_type, operation_id),
  FOREIGN KEY (chain_id, validator_public_key, operation_type, operation_id)
    REFERENCES witness_operations (
      chain_id, validator_public_key, operation_type, operation_id
    )
    DEFERRABLE INITIALLY DEFERRED,
  CHECK (chain_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CHECK (validator_public_key ~ '^[0-9a-f]{64}$'),
  CHECK (signer_instance_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CHECK (
    (operation_type = 'ENROLL' AND previous_generation IS NULL AND
      previous_journal_digest IS NULL AND resulting_generation = 0 AND validator_sequence = 1)
    OR
    (operation_type = 'ADVANCE' AND previous_generation IS NOT NULL AND
      previous_generation >= 0 AND resulting_generation = previous_generation + 1 AND
      validator_sequence = resulting_generation + 1 AND previous_journal_digest IS NOT NULL)
  )
);

CREATE FUNCTION witness_guard_validator_state()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF ROW(NEW.chain_id, NEW.validator_public_key, NEW.signer_instance_id)
     IS DISTINCT FROM
     ROW(OLD.chain_id, OLD.validator_public_key, OLD.signer_instance_id) THEN
    RAISE EXCEPTION 'WITNESS_VALIDATOR_IDENTITY_IMMUTABLE';
  END IF;

  IF OLD.enrollment_status = 'REVOKED' AND NEW.enrollment_status <> 'REVOKED' THEN
    RAISE EXCEPTION 'WITNESS_VALIDATOR_REVOCATION_ROLLBACK';
  END IF;

  IF NEW.generation < OLD.generation OR
     NEW.last_committed_sequence < OLD.last_committed_sequence OR
     NEW.fence_epoch < OLD.fence_epoch THEN
    RAISE EXCEPTION 'WITNESS_VALIDATOR_STATE_ROLLBACK';
  END IF;

  IF NEW.generation = OLD.generation AND
     (NEW.journal_digest IS DISTINCT FROM OLD.journal_digest OR
      NEW.last_committed_sequence <> OLD.last_committed_sequence) THEN
    RAISE EXCEPTION 'WITNESS_VALIDATOR_DIGEST_WITHOUT_ADVANCE';
  END IF;

  IF NEW.generation > OLD.generation + 1 OR
     (NEW.generation = OLD.generation + 1 AND
      NEW.last_committed_sequence <> OLD.last_committed_sequence + 1) THEN
    RAISE EXCEPTION 'WITNESS_VALIDATOR_SEQUENCE_INVALID';
  END IF;

  RETURN NEW;
END;
$$;

CREATE FUNCTION witness_reject_validator_state_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'WITNESS_VALIDATOR_STATE_TOMBSTONE_REQUIRED';
END;
$$;

DROP TRIGGER IF EXISTS witness_validator_state_guard ON witness_validator_state;
CREATE TRIGGER witness_validator_state_guard
  BEFORE UPDATE ON witness_validator_state
  FOR EACH ROW EXECUTE FUNCTION witness_guard_validator_state();

DROP TRIGGER IF EXISTS witness_validator_state_no_delete ON witness_validator_state;
CREATE TRIGGER witness_validator_state_no_delete
  BEFORE DELETE ON witness_validator_state
  FOR EACH ROW EXECUTE FUNCTION witness_reject_validator_state_delete();

CREATE FUNCTION witness_reject_audit_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'WITNESS_AUDIT_APPEND_ONLY';
END;
$$;

DROP TRIGGER IF EXISTS witness_audit_no_update ON witness_audit;
CREATE TRIGGER witness_audit_no_update
  BEFORE UPDATE OR DELETE ON witness_audit
  FOR EACH ROW EXECUTE FUNCTION witness_reject_audit_mutation();

CREATE FUNCTION witness_guard_operation_transition()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF ROW(
    NEW.chain_id, NEW.validator_public_key, NEW.operation_type, NEW.operation_id,
    NEW.signer_instance_id, NEW.request_digest, NEW.expected_generation,
    NEW.fence_epoch, NEW.created_at
  ) IS DISTINCT FROM ROW(
    OLD.chain_id, OLD.validator_public_key, OLD.operation_type, OLD.operation_id,
    OLD.signer_instance_id, OLD.request_digest, OLD.expected_generation,
    OLD.fence_epoch, OLD.created_at
  ) THEN
    RAISE EXCEPTION 'WITNESS_OPERATION_IDENTITY_IMMUTABLE';
  END IF;

  IF OLD.status <> 'PENDING' OR NEW.status NOT IN ('COMMITTED', 'REJECTED') THEN
    RAISE EXCEPTION 'WITNESS_OPERATION_TERMINAL_IMMUTABLE';
  END IF;

  RETURN NEW;
END;
$$;

CREATE FUNCTION witness_reject_operation_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'WITNESS_OPERATION_TOMBSTONE_REQUIRED';
END;
$$;

DROP TRIGGER IF EXISTS witness_operation_transition_guard ON witness_operations;
CREATE TRIGGER witness_operation_transition_guard
  BEFORE UPDATE ON witness_operations
  FOR EACH ROW EXECUTE FUNCTION witness_guard_operation_transition();

DROP TRIGGER IF EXISTS witness_operation_no_delete ON witness_operations;
CREATE TRIGGER witness_operation_no_delete
  BEFORE DELETE ON witness_operations
  FOR EACH ROW EXECUTE FUNCTION witness_reject_operation_delete();

COMMIT;

-- DEPLOYMENT AND ADAPTER REQUIREMENTS:
-- 1. Reserve and Apply/Reject must use explicit transactions, row locks, and
--    fence_epoch predicates. Never trust a caller-supplied fence value alone.
-- 2. The validator state, audit row, operation terminal result, and exact
--    receipt must commit atomically. This DDL does not prove that invariant.
-- 3. For ENROLL, reserve PENDING without a state row; create the state row,
--    audit row, and COMMITTED operation in one transaction. Reads must not
--    expose enrollment before that transaction commits.
-- 4. ADVANCE must lock the state row, verify owner/generation/digest/fence,
--    then atomically append audit, update state and commit the operation.
-- 5. validator_sequence is per-validator and maps to last_committed_sequence;
--    audit_id is only a global storage identifier and must not enter receipts.
-- 6. Resolve status only from the authoritative writable consistency domain,
--    never an asynchronously replicated read replica.
-- 7. Runtime roles must not own tables, disable triggers, alter schema, or
--    delete operation/audit rows. Use separate migration and runtime roles.
-- 8. Synchronous durability/failover must preserve every acknowledged commit.
--    Never promote a stale replica that can lose acknowledged data.
-- 9. Keep terminal operations as non-reusable tombstones. No cleanup job is
--    authorized by this migration.
-- 10. This schema is a review candidate. Require SQL linting, migration and
--     constraint tests, crash/failover tests, and independent database review.
),
  signer_instance_id        text        NOT NULL,
  request_digest            bytea       NOT NULL CHECK (octet_length(request_digest) = 32),
  previous_generation       bigint,
  resulting_generation      bigint      NOT NULL CHECK (resulting_generation >= 0),
  previous_journal_digest   bytea CHECK (
    previous_journal_digest IS NULL OR octet_length(previous_journal_digest) = 32
  ),
  resulting_journal_digest  bytea       NOT NULL CHECK (octet_length(resulting_journal_digest) = 32),
  fence_epoch               bigint      NOT NULL CHECK (fence_epoch >= 1),
  recorded_at               timestamptz NOT NULL DEFAULT clock_timestamp(),

  UNIQUE (chain_id, validator_public_key, validator_sequence),
  UNIQUE (chain_id, validator_public_key, operation_type, operation_id),
  FOREIGN KEY (chain_id, validator_public_key, operation_type, operation_id)
    REFERENCES witness_operations (
      chain_id, validator_public_key, operation_type, operation_id
    )
    DEFERRABLE INITIALLY DEFERRED,
  CHECK (chain_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CHECK (validator_public_key ~ '^[0-9a-f]{64}$'),
  CHECK (signer_instance_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CHECK (
    (operation_type = 'ENROLL' AND previous_generation IS NULL AND
      previous_journal_digest IS NULL AND resulting_generation = 0 AND validator_sequence = 1)
    OR
    (operation_type = 'ADVANCE' AND previous_generation IS NOT NULL AND
      previous_generation >= 0 AND resulting_generation = previous_generation + 1 AND
      validator_sequence = resulting_generation + 1 AND previous_journal_digest IS NOT NULL)
  )
);

CREATE FUNCTION witness_guard_validator_state()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF ROW(NEW.chain_id, NEW.validator_public_key, NEW.signer_instance_id)
     IS DISTINCT FROM
     ROW(OLD.chain_id, OLD.validator_public_key, OLD.signer_instance_id) THEN
    RAISE EXCEPTION 'WITNESS_VALIDATOR_IDENTITY_IMMUTABLE';
  END IF;

  IF OLD.enrollment_status = 'REVOKED' AND NEW.enrollment_status <> 'REVOKED' THEN
    RAISE EXCEPTION 'WITNESS_VALIDATOR_REVOCATION_ROLLBACK';
  END IF;

  IF NEW.generation < OLD.generation OR
     NEW.last_committed_sequence < OLD.last_committed_sequence OR
     NEW.fence_epoch < OLD.fence_epoch THEN
    RAISE EXCEPTION 'WITNESS_VALIDATOR_STATE_ROLLBACK';
  END IF;

  IF NEW.generation = OLD.generation AND
     (NEW.journal_digest IS DISTINCT FROM OLD.journal_digest OR
      NEW.last_committed_sequence <> OLD.last_committed_sequence) THEN
    RAISE EXCEPTION 'WITNESS_VALIDATOR_DIGEST_WITHOUT_ADVANCE';
  END IF;

  IF NEW.generation > OLD.generation + 1 OR
     (NEW.generation = OLD.generation + 1 AND
      NEW.last_committed_sequence <> OLD.last_committed_sequence + 1) THEN
    RAISE EXCEPTION 'WITNESS_VALIDATOR_SEQUENCE_INVALID';
  END IF;

  RETURN NEW;
END;
$$;

CREATE FUNCTION witness_reject_validator_state_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'WITNESS_VALIDATOR_STATE_TOMBSTONE_REQUIRED';
END;
$$;

DROP TRIGGER IF EXISTS witness_validator_state_guard ON witness_validator_state;
CREATE TRIGGER witness_validator_state_guard
  BEFORE UPDATE ON witness_validator_state
  FOR EACH ROW EXECUTE FUNCTION witness_guard_validator_state();

DROP TRIGGER IF EXISTS witness_validator_state_no_delete ON witness_validator_state;
CREATE TRIGGER witness_validator_state_no_delete
  BEFORE DELETE ON witness_validator_state
  FOR EACH ROW EXECUTE FUNCTION witness_reject_validator_state_delete();

CREATE FUNCTION witness_reject_audit_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'WITNESS_AUDIT_APPEND_ONLY';
END;
$$;

DROP TRIGGER IF EXISTS witness_audit_no_update ON witness_audit;
CREATE TRIGGER witness_audit_no_update
  BEFORE UPDATE OR DELETE ON witness_audit
  FOR EACH ROW EXECUTE FUNCTION witness_reject_audit_mutation();

CREATE FUNCTION witness_guard_operation_transition()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF ROW(
    NEW.chain_id, NEW.validator_public_key, NEW.operation_type, NEW.operation_id,
    NEW.signer_instance_id, NEW.request_digest, NEW.expected_generation,
    NEW.fence_epoch, NEW.created_at
  ) IS DISTINCT FROM ROW(
    OLD.chain_id, OLD.validator_public_key, OLD.operation_type, OLD.operation_id,
    OLD.signer_instance_id, OLD.request_digest, OLD.expected_generation,
    OLD.fence_epoch, OLD.created_at
  ) THEN
    RAISE EXCEPTION 'WITNESS_OPERATION_IDENTITY_IMMUTABLE';
  END IF;

  IF OLD.status <> 'PENDING' OR NEW.status NOT IN ('COMMITTED', 'REJECTED') THEN
    RAISE EXCEPTION 'WITNESS_OPERATION_TERMINAL_IMMUTABLE';
  END IF;

  RETURN NEW;
END;
$$;

CREATE FUNCTION witness_reject_operation_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'WITNESS_OPERATION_TOMBSTONE_REQUIRED';
END;
$$;

DROP TRIGGER IF EXISTS witness_operation_transition_guard ON witness_operations;
CREATE TRIGGER witness_operation_transition_guard
  BEFORE UPDATE ON witness_operations
  FOR EACH ROW EXECUTE FUNCTION witness_guard_operation_transition();

DROP TRIGGER IF EXISTS witness_operation_no_delete ON witness_operations;
CREATE TRIGGER witness_operation_no_delete
  BEFORE DELETE ON witness_operations
  FOR EACH ROW EXECUTE FUNCTION witness_reject_operation_delete();

COMMIT;

-- DEPLOYMENT AND ADAPTER REQUIREMENTS:
-- 1. Reserve and Apply/Reject must use explicit transactions, row locks, and
--    fence_epoch predicates. Never trust a caller-supplied fence value alone.
-- 2. The validator state, audit row, operation terminal result, and exact
--    receipt must commit atomically. This DDL does not prove that invariant.
-- 3. For ENROLL, reserve PENDING without a state row; create the state row,
--    audit row, and COMMITTED operation in one transaction. Reads must not
--    expose enrollment before that transaction commits.
-- 4. ADVANCE must lock the state row, verify owner/generation/digest/fence,
--    then atomically append audit, update state and commit the operation.
-- 5. validator_sequence is per-validator and maps to last_committed_sequence;
--    audit_id is only a global storage identifier and must not enter receipts.
-- 6. Resolve status only from the authoritative writable consistency domain,
--    never an asynchronously replicated read replica.
-- 7. Runtime roles must not own tables, disable triggers, alter schema, or
--    delete operation/audit rows. Use separate migration and runtime roles.
-- 8. Synchronous durability/failover must preserve every acknowledged commit.
--    Never promote a stale replica that can lose acknowledged data.
-- 9. Keep terminal operations as non-reusable tombstones. No cleanup job is
--    authorized by this migration.
-- 10. This schema is a review candidate. Require SQL linting, migration and
--     constraint tests, crash/failover tests, and independent database review.
