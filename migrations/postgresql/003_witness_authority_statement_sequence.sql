-- Authority-local monotonic sequence allocator for signed preflight statements.
-- Each independently operated authority must use its own database.
-- PostgreSQL 15+.

BEGIN;

CREATE TABLE witness_authority_statement_sequence (
  authority_id       text   PRIMARY KEY
    CHECK (authority_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  statement_sequence bigint NOT NULL DEFAULT 0
    CHECK (statement_sequence BETWEEN 0 AND 9007199254740991)
);

CREATE FUNCTION witness_guard_authority_statement_sequence()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'WITNESS_AUTHORITY_SEQUENCE_TOMBSTONE_REQUIRED';
  END IF;
  IF NEW.authority_id IS DISTINCT FROM OLD.authority_id OR
     NEW.statement_sequence <> OLD.statement_sequence + 1 OR
     NEW.statement_sequence > 9007199254740991 THEN
    RAISE EXCEPTION 'WITNESS_AUTHORITY_SEQUENCE_MUST_INCREMENT_BY_ONE';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER witness_authority_statement_sequence_guard
  BEFORE UPDATE OR DELETE ON witness_authority_statement_sequence
  FOR EACH ROW EXECUTE FUNCTION witness_guard_authority_statement_sequence();

CREATE FUNCTION witness_reject_authority_sequence_truncate()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'WITNESS_AUTHORITY_SEQUENCE_TRUNCATE_FORBIDDEN';
END;
$$;

CREATE TRIGGER witness_authority_statement_sequence_no_truncate
  BEFORE TRUNCATE ON witness_authority_statement_sequence
  FOR EACH STATEMENT EXECUTE FUNCTION witness_reject_authority_sequence_truncate();

CREATE FUNCTION witness_allocate_authority_statement_sequence(p_authority_id text)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  allocated bigint;
BEGIN
  IF p_authority_id IS NULL OR p_authority_id !~ '^[A-Za-z0-9._:-]{1,128}$' THEN
    RAISE EXCEPTION 'WITNESS_AUTHORITY_ID_INVALID';
  END IF;

  INSERT INTO public.witness_authority_statement_sequence AS current_sequence
    (authority_id, statement_sequence)
  VALUES (p_authority_id, 1)
  ON CONFLICT (authority_id) DO UPDATE
    SET statement_sequence = current_sequence.statement_sequence + 1
    WHERE current_sequence.statement_sequence < 9007199254740991
  RETURNING statement_sequence INTO allocated;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'WITNESS_AUTHORITY_SEQUENCE_EXHAUSTED';
  END IF;
  RETURN allocated;
END;
$$;

-- Runtime roles must receive EXECUTE on the allocator only. Never grant direct
-- INSERT/UPDATE/DELETE/TRUNCATE or ownership on the sequence table/functions.
REVOKE ALL ON TABLE witness_authority_statement_sequence FROM PUBLIC;
REVOKE ALL ON FUNCTION witness_allocate_authority_statement_sequence(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION witness_guard_authority_statement_sequence() FROM PUBLIC;
REVOKE ALL ON FUNCTION witness_reject_authority_sequence_truncate() FROM PUBLIC;

COMMIT;
