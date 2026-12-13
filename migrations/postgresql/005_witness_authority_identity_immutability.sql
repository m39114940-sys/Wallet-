-- Forward-only hardening for the authority identity anchor created by migration 004.
-- Apply independently to each authority database after 004.
-- Provision the single identity row before granting runtime access. Key rotation
-- requires a separately reviewed migration/ceremony; it is never an UPDATE.
-- PostgreSQL 15+.

BEGIN;

CREATE FUNCTION witness_local_reject_identity_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'WITNESS_LOCAL_AUTHORITY_IDENTITY_IMMUTABLE';
END;
$$;

CREATE TRIGGER witness_local_authority_identity_no_update_delete
  BEFORE UPDATE OR DELETE ON witness_local_authority_identity
  FOR EACH ROW
  EXECUTE FUNCTION witness_local_reject_identity_mutation();

CREATE TRIGGER witness_local_authority_identity_no_truncate
  BEFORE TRUNCATE ON witness_local_authority_identity
  FOR EACH STATEMENT
  EXECUTE FUNCTION witness_local_reject_identity_mutation();

-- Keep the table inaccessible to PUBLIC. Deployment must additionally grant
-- only the provisioning principal INSERT/SELECT and runtime principal SELECT;
-- runtime receives no table ownership, DDL, or direct write privileges.
REVOKE ALL ON witness_local_authority_identity FROM PUBLIC;
REVOKE ALL ON FUNCTION witness_local_reject_identity_mutation() FROM PUBLIC;

COMMIT;
