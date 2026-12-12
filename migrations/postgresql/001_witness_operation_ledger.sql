-- Witness PostgreSQL schema foundation.
-- This migration defines durable storage constraints only. It does NOT implement
-- the transaction protocol, backend adapter, HTTP operation API, or signer guard.
-- Apply only through a reviewed migration runner against a dedicated Witness DB.
-- PostgreSQL 15+ is the proposed baseline; no extensions are required.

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
  operation_id              uuid        NOT NULL,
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
  FOREIGN KEY (chain_id, validator_public_key)
    REFERENCES witness_validator_state (chain_id, validator_public_key)
    DEFERRABLE INITIALLY DEFERRED,
  CHECK (chain_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CHECK (validator_public_key ~ '^[0-9a-f]{64}$'),
  CHECK (signer_instance_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CHECK (
    (status = 'PENDING' AND receipt IS NULL AND rejection_code IS NULL AND completed_at IS NULL)
    OR
    (status = 'COMMITTED' AND receipt IS NOT NULL AND rejection_code IS NULL AND completed_at IS NOT NULL)
    OR
    (status = 'REJECTED' AND receipt IS NULL AND rejection_code IS NOT NULL AND completed_at IS NOT NULL)
  )
);

-- One accepted mutation at a time per validator. This is a safety backstop;
-- the adapter must still lock the validator row and check the fence epoch.
CREATE UNIQUE INDEX witness_one_pending_operation_per_validator
  ON witness_operations (chain_id, validator_public_key)
  WHERE status = 'PENDING';

CREATE INDEX witness_operations_status_lookup
  ON witness_operations (
    chain_id, validator_public_key, operation_type, operation_id
  );

CREATE TABLE witness_audit (
  audit_sequence            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  chain_id                  text        NOT NULL,
  validator_public_key      char(64)    NOT NULL,
  operation_type            text        NOT NULL,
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

  UNIQUE (chain_id, validator_public_key, operation_type, operation_id),
  FOREIGN KEY (chain_id, validator_public_key, operation_type, operation_id)
    REFERENCES witness_operations (
      chain_id, validator_public_key, operation_type, operation_id
    )
    DEFERRABLE INITIALLY DEFERRED,
  CHECK (operation_type IN ('ENROLL', 'ADVANCE')),
  CHECK (chain_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CHECK (validator_public_key ~ '^[0-9a-f]{64}$'),
  CHECK (signer_instance_id ~ '^[A-Za-z0-9._:-]{1,128}$')
);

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

DROP TRIGGER IF EXISTS witness_operation_transition_guard ON witness_operations;
CREATE TRIGGER witness_operation_transition_guard
  BEFORE UPDATE ON witness_operations
  FOR EACH ROW EXECUTE FUNCTION witness_guard_operation_transition();

COMMIT;

-- IMPORTANT DEPLOYMENT NOTES:
-- 1. The application must execute RESERVE and APPLY/REJECT in explicit
--    transactions with SELECT ... FOR UPDATE and fence_epoch predicates.
-- 2. State row, audit insert, operation terminal result and receipt must commit
--    atomically. This DDL alone does not enforce that cross-table invariant.
-- 3. Route authoritative status reads to the writable primary/linearizable
--    consistency domain, never an asynchronously replicated read replica.
-- 4. Give the runtime role only the minimum required privileges. It must not own
--    these tables or be able to disable triggers; migrations use a separate role.
-- 5. Configure synchronous durability/failover and prove acknowledged-commit
--    preservation. Never promote a stale replica that can lose acknowledged data.
-- 6. Retain terminal operation rows as non-reusable tombstones. No cleanup job
--    is authorized by this migration.
-- 7. This schema is a review candidate. It must pass SQL linting, migration tests,
--    constraint tests, crash/failover tests, and independent database security review
--    before production use.
