ALTER TABLE tp_import_batches ADD COLUMN IF NOT EXISTS options_json jsonb;

ALTER TABLE tp_events DROP CONSTRAINT IF EXISTS tp_events_third_party_fk;
ALTER TABLE tp_events ADD CONSTRAINT tp_events_third_party_fk
  FOREIGN KEY (workspace_id, third_party_id)
  REFERENCES tp_third_parties (workspace_id, id) ON DELETE CASCADE NOT VALID;

DO $do$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM tp_events e
    WHERE e.third_party_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM tp_third_parties t WHERE t.workspace_id = e.workspace_id AND t.id = e.third_party_id)
  ) THEN
    ALTER TABLE tp_events VALIDATE CONSTRAINT tp_events_third_party_fk;
  END IF;
END
$do$;

CREATE OR REPLACE FUNCTION tp_events_append_only_fn() RETURNS trigger
LANGUAGE plpgsql
AS $fn$
BEGIN
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM workspaces WHERE id = OLD.workspace_id) THEN
    RETURN OLD;
  END IF;
  IF TG_OP = 'DELETE' AND OLD.third_party_id IS NOT NULL
     AND COALESCE(current_setting('tprm.allow_third_party_delete', true), '') = '1'
     AND NOT EXISTS (SELECT 1 FROM tp_third_parties WHERE workspace_id = OLD.workspace_id AND id = OLD.third_party_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
    MESSAGE = 'tp_events is append-only (' || lower(TG_OP) || ' rejected)';
END;
$fn$;
