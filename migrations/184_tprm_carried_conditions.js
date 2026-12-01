'use strict';

const SCHEMA = `
ALTER TABLE tp_conditions ADD COLUMN IF NOT EXISTS carried_from_condition_id bigint;
ALTER TABLE tp_conditions DROP CONSTRAINT IF EXISTS tp_conditions_carried_from_fk;
ALTER TABLE tp_conditions ADD CONSTRAINT tp_conditions_carried_from_fk FOREIGN KEY (workspace_id, carried_from_condition_id)
  REFERENCES tp_conditions (workspace_id, id);

CREATE OR REPLACE FUNCTION tp_condition_carried_ok(p_workspace_id bigint, p_recommendation_id bigint, p_carried bigint, p_status text,
  p_verified_by bigint, p_verified_at timestamptz, p_waived_by bigint) RETURNS boolean
LANGUAGE sql STABLE
AS $fn$
  SELECT p_carried IS NOT NULL AND p_status = 'verified' AND p_waived_by IS NULL AND EXISTS (
    SELECT 1 FROM tp_conditions s
    JOIN tp_recommendations sr ON sr.workspace_id = s.workspace_id AND sr.id = s.recommendation_id
    JOIN tp_recommendations nr ON nr.workspace_id = s.workspace_id AND nr.id = p_recommendation_id
    WHERE s.workspace_id = p_workspace_id AND s.id = p_carried AND s.status = 'verified'
      AND s.verified_by = p_verified_by AND s.verified_at = p_verified_at
      AND sr.assessment_id = nr.assessment_id AND sr.version < nr.version AND nr.status = 'draft')
$fn$;

CREATE OR REPLACE FUNCTION tp_conditions_carried_fn() RETURNS trigger
LANGUAGE plpgsql
AS $fn$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.carried_from_condition_id IS DISTINCT FROM OLD.carried_from_condition_id THEN
    RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
      MESSAGE = 'tp_conditions: the condition a met condition was carried over from never changes';
  END IF;
  IF TG_OP = 'INSERT' AND NEW.carried_from_condition_id IS NOT NULL AND NOT tp_condition_carried_ok(NEW.workspace_id, NEW.recommendation_id,
     NEW.carried_from_condition_id, NEW.status, NEW.verified_by, NEW.verified_at, NEW.waived_by) THEN
    RAISE EXCEPTION USING ERRCODE = 'integrity_constraint_violation',
      MESSAGE = 'tp_conditions: a condition is carried over only as met, from a met condition of an earlier version, onto a draft';
  END IF;
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS tp_conditions_carried ON tp_conditions;
CREATE TRIGGER tp_conditions_carried BEFORE INSERT OR UPDATE ON tp_conditions FOR EACH ROW EXECUTE FUNCTION tp_conditions_carried_fn();
`;

const START_OPEN = "IF TG_OP = 'INSERT' AND (NEW.status <> 'open' OR NEW.verified_by IS NOT NULL OR NEW.waived_by IS NOT NULL) THEN";
const CARRIED = "IF TG_OP = 'INSERT' AND (NEW.status <> 'open' OR NEW.verified_by IS NOT NULL OR NEW.waived_by IS NOT NULL)\n"
  + '    AND NOT tp_condition_carried_ok(NEW.workspace_id, NEW.recommendation_id, NEW.carried_from_condition_id, NEW.status, NEW.verified_by, NEW.verified_at, NEW.waived_by) THEN';

async function up(db) {
  await db.exec(SCHEMA);
  const row = await db.prepare(`SELECT pg_get_functiondef(p.oid) AS def FROM pg_proc p
    WHERE p.proname = 'tp_conditions_guard_fn' AND p.pronamespace = 'public'::regnamespace`).get();
  if (!row) throw new Error('tp_conditions_guard_fn is missing');
  const found = row.def.split(START_OPEN).length - 1;
  if (found !== 1) throw new Error(`tp_conditions_guard_fn has ${found} start-open checks, expected 1`);
  await db.exec(row.def.replace(START_OPEN, CARRIED));
}

module.exports = { up };
