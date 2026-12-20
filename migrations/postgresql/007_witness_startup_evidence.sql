-- Durable startup-evidence log for the signer startup gate (node/signer-startup-evidence-gate.js).
-- Append-only: rows are never updated or deleted. Apply independently to EACH witness
-- authority database after migrations 001-006. Does not change any existing table.

BEGIN;

CREATE TABLE witness_startup_evidence (
  scope_key text NOT NULL,
  chain_id text NOT NULL CHECK (chain_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  validator_hex text NOT NULL CHECK (validator_hex ~ '^[0-9a-f]{64}$'),
  signer_instance_id text NOT NULL CHECK (signer_instance_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  signer_generation bigint NOT NULL CHECK (signer_generation >= 0),
  signer_record_count bigint NOT NULL,
  witness_height bigint NOT NULL CHECK (witness_height >= 1),
  reconciliation_digest text NOT NULL CHECK (reconciliation_digest ~ '^[0-9a-f]{64}$'),
  signer_digest text NOT NULL CHECK (signer_digest ~ '^[0-9a-f]{64}$'),
  evidence_digest text NOT NULL CHECK (evidence_digest ~ '^[0-9a-f]{64}$'),
  record jsonb NOT NULL CHECK (jsonb_typeof(record) = 'object'),
  appended_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope_key, signer_generation),
  CHECK (signer_record_count = signer_generation),
  CHECK (scope_key = chain_id || '|' || validator_hex || '|' || signer_instance_id)
);

CREATE FUNCTION witness_startup_evidence_reject_mutation()
RETURNS trigger LANGUAGE plpgsql AS $function$
BEGIN
  RAISE EXCEPTION 'WITNESS_STARTUP_EVIDENCE_APPEND_ONLY';
END;
$function$;

CREATE TRIGGER witness_startup_evidence_no_update
  BEFORE UPDATE OR DELETE ON witness_startup_evidence
  FOR EACH ROW EXECUTE FUNCTION witness_startup_evidence_reject_mutation();

CREATE TRIGGER witness_startup_evidence_no_truncate
  BEFORE TRUNCATE ON witness_startup_evidence
  FOR EACH STATEMENT EXECUTE FUNCTION witness_startup_evidence_reject_mutation();

COMMIT;
